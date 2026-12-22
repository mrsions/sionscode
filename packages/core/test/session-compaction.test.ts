import { TestAI } from "@opencode/ai/testing"
import { expect, test } from "bun:test"
import {
  AIError,
  InvalidRequestError,
  StreamEvent,
  LanguageModel,
  Message,
  ToolDefinition,
  type LLMRequest,
} from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { Google } from "@opencode/ai/providers/google"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { EventTable } from "@opencode/core/event/sql"
import { Instructions } from "@opencode/core/instructions/index"
import { Flag } from "@opencode/core/flag"
import { Job } from "@opencode/core/job"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionCompactionBackground } from "@opencode/core/session/compaction-background"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { SessionCompactionSubagents } from "@opencode/core/session/compaction-subagents"
import type { SessionContext } from "@opencode/core/session/context"
import { MessageDecodeError } from "@opencode/core/session/error"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { Hcm } from "@opencode/core/session/hcm"
import { FoldDecision } from "@opencode/core/session/fold-decision"
import { FoldPlan } from "@opencode/core/session/fold-plan"
import { SessionFolds } from "@opencode/core/session/folds"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Token } from "@opencode/core/util/token"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { WarmingState } from "@opencode/core/session/warming-state"
import { SessionStore } from "@opencode/core/session/store"
import { Session } from "@opencode/core/session"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { App } from "@opencode/core/app"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Money } from "@opencode/schema/money"
import { Skill } from "@opencode/schema/skill"
import { Shell } from "@opencode/schema/shell"
import { Clock, DateTime, Deferred, Effect, Fiber, Layer, Option, Schema, Stream, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { asc, eq, inArray, sql } from "drizzle-orm"
import { testEffect } from "./lib/effect"

let requests: LLMRequest[] = []
/** Runs before a request's response streams; tests hold it back to keep a background summary in flight. */
let beforeResponse: Effect.Effect<void> = Effect.void
let draftResponse: string | undefined
let reject: ((request: LLMRequest) => boolean) | undefined
const model = LanguageModel.make({
  id: "summary-model",
  provider: "test",
  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
})
const cost = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: {
      read: Money.USDPerMillionTokens.make(0.1),
      write: Money.USDPerMillionTokens.make(0.5),
    },
  },
]
const client = TestAI.layer({
  stream: (request: LLMRequest) => {
    requests.push(request)
    if (reject?.(request)) {
      return Stream.fail(
        new AIError({
          reason: new InvalidRequestError({ message: "prompt too long", classification: "context-overflow" }),
        }),
      )
    }
    return Stream.fromEffect(beforeResponse).pipe(
      Stream.drain,
      Stream.concat(
        Stream.make(
          StreamEvent.textDelta({ id: "summary", text: draftResponse ?? "## Objective\n- manual summary" }),
          StreamEvent.finish({
            reason: "stop",
            usage: {
              inputTokens: 15,
              outputTokens: 6,
              nonCachedInputTokens: 10,
              cacheReadInputTokens: 3,
              cacheWriteInputTokens: 2,
              reasoningTokens: 2,
            },
          }),
        ),
      ),
    )
  },
  generate: () => Effect.die("unused"),
})
const resolved = SessionRunnerModel.resolved(model, {
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  cost,
  limit: { context: 200_000, output: 32_000 },
})
const alternate = LanguageModel.make({
  id: "compaction-model",
  provider: "test",
  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
})
const compactionResolver = SessionRunnerModel.node.replace(
  Layer.succeed(
    SessionRunnerModel.Service,
    SessionRunnerModel.Service.of({
      select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
      resolve: () =>
        Effect.succeed(
          SessionRunnerModel.resolved(alternate, {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          }),
        ),
    }),
  ),
)
const buildLayer = (config?: ReturnType<typeof Config.testLayer>, separate = false) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      SessionProjector.node,
      SessionStore.node,
      SessionFolds.node,
      WarmingState.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      aiClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      ...(config ? [Config.node.replace(config)] : []),
      ...(separate ? [compactionResolver] : []),
    ],
  )
const layer = buildLayer()
const it = testEffect(layer)
const flagged = testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "compaction_jobs"))))

testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_memory")))).effect(
  "a range preview matches the next model request; reads, warming and compaction never mutate the original tools",
  () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.make("ses_fold_projection"))
      const folds = yield* SessionFolds.Service
      const store = yield* SessionStore.Service
      const old = movementAction()
      const initial = textUser("Why does Move stall?")
      const tail = [1, 2, 3, 4].map((i) => textUser(`Follow-up ${i}`))
      yield* storeMessages(session.id, [initial, old, ...tail])
      const history = yield* store.context(session.id)
      const before = yield* folds.inspect(session.id, history)
      expect(before.protectedFrom).toBe(tail[0]!.id)
      expect(before.folds).toMatchObject([{ status: "candidate", sourceIDs: [old.id] }])
      expect((yield* folds.project(session.id, history, "replay")).messages).toEqual(history)
      const sent = yield* folds.project(session.id, history, "primary")
      const replacement = before.folds[0]!.replacement
      expect(replacement).toContain("PlayerMove.cs")
      expect(JSON.stringify(toLLMMessages(sent.messages, resolved.ref))).toContain("Folded actions")
      expect(sent.messages).toMatchObject([initial, { type: "synthetic", id: old.id, text: replacement }, ...tail])
      expect((yield* folds.inspect(session.id, history)).folds).toMatchObject([{ status: "applied", replacement }])
      expect((yield* folds.project(session.id, history, "replay")).messages).toEqual(sent.messages)
      expect((yield* store.message(old.id))?.message).toEqual(old)
      const revised = history.map((message) => (message.id === old.id ? { ...old, content: [] } : message))
      expect((yield* folds.project(session.id, revised, "replay")).messages).toEqual(revised)
      expect((yield* folds.inspect(session.id, [completedSummary("Later checkpoint")])).folds).toMatchObject([
        { status: "archived", replacement, sourceIDs: [old.id] },
      ])
      const reverted = history.slice(0, 2)
      expect((yield* folds.project(session.id, reverted, "primary")).messages).toEqual(reverted)
    }),
)

function toolAction(name: string, input: Record<string, unknown>, text: string, metadata?: Record<string, unknown>) {
  return Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: resolved.ref,
    content: [
      {
        type: "tool",
        id: "call_move",
        name,
        state: {
          status: "completed",
          input,
          ...(metadata && { metadata }),
          content: [{ type: "text", text }],
        },
        time: { created: 0 },
      },
    ],
    time: { created: 0, completed: 1 },
  })
}

function movementAction(path = "PlayerMove.cs", rows = 2000) {
  return toolAction("read", { path }, "Move\n".repeat(rows) + "exact final line")
}

function todoSnapshot(...todos: [string, "pending" | "in_progress" | "completed" | "cancelled"][]) {
  return toolAction("todowrite", { todos: todos.map(([content, status]) => ({ content, status })) }, "Updated plan")
}

function checkAction(exit: number) {
  return toolAction(
    "shell",
    { command: "bun test movement" },
    (exit ? "Assertion failed\n" : "All checks passed\n") + "log\n".repeat(2000),
    { exit },
  )
}

test("HCM compacts local OpenAI progress without rewriting hosted tools, signatures or original evidence", () => {
  const counter = Array.from({ length: 600 }, (_, i) => `progress: ${i + 1}/600`)
  const original = toolAction("shell", { command: "bun test" }, [...counter, "FAIL move", "PASS camera"].join("\n"), {
    exit: 1,
  })
  const tool = original.content[0]
  if (tool.type !== "tool" || tool.state.status !== "completed") throw new Error("Missing shell result")
  // The shell plugin emits stdout and the nonzero exit status as separate text parts.
  const local = {
    ...tool,
    native: { itemId: "fc_local" },
    executed: false,
    state: { ...tool.state, content: [...tool.state.content, { type: "text", text: "Exit code: 1" }] as const },
  }
  const hosted = { ...local, executed: true }
  const signed = { ...local, native: { ...local.native, signature: "opaque" } }
  const message = {
    ...original,
    model: { ...original.model, providerID: Provider.ID.make("openai") },
    content: [hosted, local, signed],
  }
  const policy = { hcm: true }
  const sent = Hcm.transport("ses_local", [message], policy)[0]
  if (sent.type !== "assistant") throw new Error("Missing projection")
  expect(Hcm.guard({ ...message, content: [hosted] })).toBeUndefined()
  expect(Hcm.guard({ ...message, content: [signed] })).toBeUndefined()
  expect(Hcm.guard({ ...message, content: [local] })?.join("\n")).toContain("FAIL move")
  expect(sent.content[0]).toBe(hosted)
  expect(sent.content[2]).toBe(signed)
  const output = JSON.stringify(sent.content[1])
  expect(output).toContain("fc_local")
  expect(output).toContain("598 progress updates omitted")
  expect(output).toContain("FAIL move")
  expect(output).toContain("Exit code: 1")
  expect(JSON.stringify(local)).toContain("progress: 301/600")
  expect(Hcm.transport("ses_local", [message], {})[0]).toBe(message)
  const read = movementAction("move.js", 1)
  const attempt = { ...message, content: [...read.content, local] }
  const handoff = Hcm.checkpoint("ses_local", { messages: [attempt], roots: [] }, false)
  expect(Hcm.render(handoff, false)).toContain(`"messageID":"${message.id}","range":{"call":2,"aroundError":true`)
})

test("HCM protects concurrent requests, the latest correction, reopened work and the revision at check start", () => {
  const question = textUser("Repair PlayerMove.Move")
  const correction = textUser("정정: normalize 말고 clamp를 써.")
  const separate = textUser("Also check the camera")
  const plan = todoSnapshot(["Movement", "completed"], ["Camera", "completed"])
  const resume = todoSnapshot(["Movement", "in_progress"], ["Camera", "pending"])
  const fail = toolAction("shell", { command: "bun test move" }, "FAIL movement expected=0.25 observed=1", { exit: 0 })
  const pass = toolAction("shell", { command: "bun test move" }, "PASS movement", { exit: 0 })
  const other = toolAction("shell", { command: "bun test camera" }, "PASS camera", { exit: 0 })
  const edit = toolAction("edit", { path: "PlayerMove.ts", newString: "clamp" }, "edited")
  const history = [question, correction, separate, fail, plan, resume, other]
  const capture = (...tail: SessionMessage.Info[]) =>
    Hcm.checkpoint("ses_verification", { messages: [...history, ...tail], roots: [] }, true)
  const pending = capture()
  expect(pending.requests.map((r) => r.source)).toEqual([question.id, correction.id, separate.id])
  expect(pending.corrections).toEqual([{ source: correction.id, text: correction.text }])
  expect(pending.todos.map((r) => r.text)).toEqual(["in_progress: Movement", "pending: Camera"])
  expect(pending.checks.map((c) => c.state)).toEqual(["failed", "passed"])
  const write = edit.content[0]
  const run = pass.content[0]
  if (write?.type !== "tool" || run?.type !== "tool") throw new Error("Missing tools")
  const parallel = (start: number) => ({
    ...pass,
    content: [
      { ...write, id: "write", time: { ...write.time, completed: DateTime.makeUnsafe(10) } },
      { ...run, time: { ...run.time, ran: DateTime.makeUnsafe(start), completed: DateTime.makeUnsafe(20) } },
    ],
  })
  for (const start of [5, 10]) {
    const state = capture(parallel(start))
    expect(state.checks.map((c) => c.state)).toEqual(["failed", "recheck", "recheck"])
    expect(Hcm.render(state, true)).toContain("expected=0.25")
  }
  expect(capture(parallel(11)).checks.map((c) => c.state)).toEqual(["recheck", "passed"])
  expect(capture(pass, edit).checks.every((c) => c.state === "recheck")).toBe(true)
  const duplicate = capture({ ...pass, content: [...fail.content, run] })
  expect(duplicate.checks.some((c) => c.state === "failed")).toBe(true)
  expect(duplicate.checks.find((c) => c.source === pass.id)?.state).not.toBe("passed")
  expect(capture(edit, pass).checks.filter((c) => c.state === "failed")).toEqual([])
})

test("HCM treats a nested failure as evidence, not the successful wrapper, and requires the same full command", () => {
  const command = "bun test controls --seed 97"
  const run = (cmd: string, exit: number, text = "PASS component") =>
    toolAction("execute", { code: "test()" }, text, {
      toolCalls: [{ tool: "shell", status: "completed", input: { command: cmd }, metadata: { exit } }],
    })
  const failed = run(command, 7, "bad fixture")
  const other = run(command + " --filter camera", 0)
  const check = (...messages: SessionMessage.Info[]) => Hcm.checkpoint("ses_nested", { messages, roots: [] }, false)
  const interrupted = check(failed, other)
  expect(interrupted.checks.map((c) => c.state)).toEqual(["failed", "passed"])
  expect(Hcm.render(interrupted, false)).toContain("exit=7")
  expect(check(failed, other, run(command, 0)).checks.map((c) => c.state)).toEqual(["passed", "passed"])
  expect(check(failed, run(command, 0, "0 passed, 0 failed")).checks[0]?.state).toBe("failed")
  expect(check(failed, toolAction("shell", { command }, "PASS component")).checks[0]?.state).toBe("failed")
  const many = run(command, 0, "FAIL a\n".repeat(25) + "trailing detail")
  expect(Hcm.guard(many)).toBeUndefined()
  expect(Hcm.guard(toolAction("recall_action", { messageID: failed.id }, "original"))).toBeUndefined()
})

test("HCM holds a warm tool chain, switches under pressure, and compares only the contiguous prefix", () => {
  const goal = textUser("Fix controls")
  const open = movementAction()
  const same = movementAction("unchanged", 30)
  const end = cachedTurn()
  const last = { ...end, content: movementAction("latest", 2).content }
  const messages = [goal, open, same, last]
  const policy = { hcm: true, protect_messages: 1, min_saved_tokens: 10, reuse_requests: 300 }
  const { ranges } = FoldPlan.plan(messages, [], policy)
  const candidate = FoldPlan.replace(messages, ranges)
  const input = {
    messages,
    ranges,
    policy,
    target: { model: resolved },
    now: 10,
    warming: null,
    preparing: false,
    epoch: { current: messages, candidate },
  }
  expect(FoldDecision.decide(input)).toMatchObject({ apply: false, reason: "collecting" })
  expect(FoldDecision.decide({ ...input, buffer: 190_000 })).toMatchObject({ apply: true, reason: "pressure" })
  const settled = { ...input, messages: [goal, open, same, end] }
  const next = FoldDecision.decide(settled)
  expect(next).toMatchObject({ apply: true, reason: "saving" })
  expect(next!.savedTokens + next!.rewriteTokens!).toBe(24_100 - Token.estimate(goal.text))
  expect(FoldDecision.decide({ ...settled, epoch: { current: messages, candidate: messages } })).toMatchObject({
    apply: false,
    reason: "cost",
    savedTokens: 0,
  })
})

test("HCM keeps explicit lineage only for the current session's local checkpoint", () => {
  const goal = textUser("Retain the exact reproduction")
  const failure = checkAction(1)
  const messages = [goal, failure, textUser("continue")]
  const policy = { hcm: true, min_saved_tokens: 1, protect_messages: 1 }
  const { ranges } = FoldPlan.plan(messages, [], policy)
  const saved = Hcm.checkpoint("ses_owner", { messages, roots: ranges }, false)
  expect(saved.roots).toMatchObject([{ sources: [failure.id] }])
  const first = { ...completedSummary("all done"), metadata: { hcm: saved } }
  const next = Hcm.checkpoint("ses_owner", { messages: [first, textUser("계속해")], roots: [] }, false)
  expect(next.previous).toBe(first.id)
  expect(next.roots).toEqual([])
  expect(Hcm.render(next, false)).toContain("Assertion failed")
  expect(Hcm.prior([first], "ses_other")).toBeUndefined()
  expect(Hcm.prior([{ ...first, native: { messages: [] } }], "ses_owner")).toBeUndefined()
  expect(Hcm.transport("ses_owner", [first], {})[0]).toEqual(first)
  expect(Hcm.transport("ses_owner", [first], policy)[0]).toMatchObject({ summary: expect.stringContaining(failure.id) })
})

function cachedTurn(created = 0) {
  const end = measured("Completed turn", 2500, created)
  if (!end.tokens) throw new Error("Expected usage on the measured turn")
  return { ...end, tokens: { ...end.tokens, cache: { read: 24_000, write: 100 } } }
}

test("a resumed task folds its attempts across requests in order, leaving other tasks and the latest plan intact", () => {
  const start = todoSnapshot(["Movement", "in_progress"], ["Camera", "pending"])
  const first = checkAction(1)
  const swap = todoSnapshot(["Camera", "in_progress"], ["Movement", "completed"])
  const other = movementAction("Camera.cs")
  const resume = todoSnapshot(["Movement", "in_progress"], ["Camera", "cancelled"])
  const last = movementAction()
  const finish = todoSnapshot(["Movement", "completed"], ["Camera", "cancelled"], ["Review", "pending"])
  const recent = textUser("Next request")
  const history = [textUser("Repair"), start, first, swap, other, textUser("Retry"), resume, last]
  const policy = { todo_memory: true, protect_messages: 1 }
  const open = FoldPlan.plan([...history, recent], [], policy)
  expect(open.ranges.map(({ fold }) => fold.sourceIDs)).toEqual([[other.id]])
  expect(open.ranges[0]?.fold.replacement).toContain("plan status: cancelled")
  const messages = [...history, finish, recent]
  const { ranges } = FoldPlan.plan(messages, [], policy)
  expect(ranges.map(({ fold }) => fold.sourceIDs)).toEqual([[first.id, last.id], [other.id]])
  expect(ranges[0]?.fold).toMatchObject({ goalID: start.id, goal: "Movement" })
  const note = ranges[0]?.fold.replacement
  expect(note).toContain("plan status: completed, not evidence of success")
  expect(note).toContain("bun test movement → failed (exit 1): Assertion failed")
  expect(note).toContain("Attempt 2: read PlayerMove.cs")
  expect(note).not.toContain("Camera.cs")
  expect(FoldPlan.replace(messages, ranges)).toMatchObject([
    messages[0],
    start,
    swap,
    { type: "synthetic", id: other.id },
    messages[5],
    resume,
    { type: "synthetic", id: last.id, text: note },
    finish,
    recent,
  ])
})

test("ambiguous work, mixed ownership and the latest plan survive even outside the recent window", () => {
  const parallel = todoSnapshot(["One", "in_progress"], ["Two", "in_progress"])
  const ambiguous = movementAction()
  const start = todoSnapshot(["One", "in_progress"], ["Two", "pending"])
  const finish = todoSnapshot(["One", "completed"], ["Two", "pending"])
  const mixed = { ...start, content: [...movementAction().content, ...start.content, ...movementAction().content] }
  const latest = { ...finish, content: [...movementAction().content, ...finish.content] }
  const messages = [textUser("Both"), parallel, ambiguous, mixed, latest, textUser("Next")]
  expect(FoldPlan.plan(messages, [], { todo_memory: true, protect_messages: 1 }).ranges).toEqual([])
})

test("Code Mode folds group a repeated target from recorded calls and actual file changes", () => {
  const execute = (metadata: Record<string, unknown>) =>
    Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: resolved.ref,
      content: [
        {
          type: "tool",
          id: "code",
          name: "execute",
          time: { created: 0 },
          state: {
            status: "completed",
            input: { code: "/* unused.cs */" },
            content: [{ type: "text", text: "trace\n".repeat(2000) }],
            metadata,
          },
        },
      ],
      time: { created: 0, completed: 1 },
    })
  const first = execute({ toolCalls: [{ tool: "read", input: { path: "PlayerMove.cs" }, status: "completed" }] })
  const other = execute({ toolCalls: [{ tool: "read", input: { path: "Camera.cs" }, status: "completed" }] })
  const last = execute({ files: [{ file: "PlayerMove.cs", status: "modified" }] })
  const { ranges } = FoldPlan.plan([textUser("Fix movement"), first, other, last, textUser("Next request")], [], {
    protect_messages: 1,
  })
  expect(ranges.map(({ fold }) => fold.sourceIDs)).toEqual([[first.id, last.id], [other.id]])
  expect(ranges[0]?.fold.replacement).toContain("modified PlayerMove.cs")
  expect(ranges[0]?.fold.replacement).not.toContain("Camera.cs")
})

testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_memory")))).effect(
  "goal memory links a repeated target without moving the result before a gap or crossing the next user request",
  () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.create())
      const folds = yield* SessionFolds.Service
      const opening = textUser("Fix the stall in PlayerMove.Move")
      const first = movementAction()
      const unrelated = movementAction("Camera.cs", 2)
      const last = movementAction()
      const followup = textUser("Review the movement fix")
      const review = movementAction()
      const recent = [1, 2, 3, 4].map((n) => textUser(`Later request ${n}`))
      const messages = [opening, first, unrelated, last, followup, review, ...recent]
      yield* storeMessages(session.id, messages)

      const plan = yield* folds.inspect(session.id, messages)
      expect(plan.folds).toMatchObject([
        { goalID: opening.id, goal: opening.text, sourceIDs: [first.id, last.id] },
        { goalID: followup.id, sourceIDs: [review.id] },
      ])
      const note = plan.folds[0]!.replacement
      expect(note).not.toContain("Camera.cs")
      expect(note).toContain("Attempt 2")
      expect(FoldPlan.plan(messages, [], { group_by_goal: false }).ranges.map(({ fold }) => fold.sourceIDs)).toEqual([
        [first.id, unrelated.id, last.id],
        [review.id],
      ])

      const sent = yield* folds.project(session.id, messages, "primary", loaded(session, messages))
      expect(sent.messages).toMatchObject([
        opening,
        unrelated,
        { id: last.id, type: "synthetic", text: note },
        followup,
        { id: review.id, type: "synthetic" },
        ...recent,
      ])
      const changedGap = messages.map((m) => (m.id === unrelated.id ? { ...unrelated, content: [] } : m))
      expect((yield* folds.project(session.id, changedGap, "replay")).messages[2]).toMatchObject({ text: note })
      const changedGoal = messages.map((m) => (m.id === opening.id ? { ...opening, text: "Different objective" } : m))
      expect((yield* folds.project(session.id, changedGoal, "replay")).messages.slice(1, 4)).toEqual([
        first,
        unrelated,
        last,
      ])
    }),
)

test("warm memory compares one cache rewrite to forecast reuse, with explicit overrides and a context escape hatch", () => {
  const anchor = measured("Verified", 100)
  const tokens = { ...anchor.tokens!, cache: { read: 20_000, write: 0 } }
  const messages = [
    textUser("Fix PlayerMove"),
    movementAction(),
    movementAction("Camera.cs"),
    textUser("one"),
    textUser("two"),
    textUser("three"),
    { ...anchor, tokens },
  ]
  const { ranges } = FoldPlan.plan(messages, [], {})
  const input = { messages, ranges, target: { model: resolved }, now: 10, warming: null, preparing: false, policy: {} }
  const wait = FoldDecision.decide(input)!
  expect(wait).toMatchObject({ reason: "cost", apply: false, reuseRequests: 3, cacheUntil: 300_000 })
  expect(wait.rewriteTokens! + wait.savedTokens).toBe(20_000)
  expect(wait.rewriteUSD).toBeCloseTo((wait.rewriteTokens! * 0.4) / 1_000_000, 10)
  expect(wait.savingsUSD).toBeCloseTo((wait.savedTokens * 0.1 * 3) / 1_000_000, 10)
  expect(FoldDecision.decide({ ...input, policy: { reuse_requests: 30 } })).toMatchObject({
    reason: "saving",
    apply: true,
    rewriteUSD: wait.rewriteUSD,
  })
  expect(FoldDecision.decide({ ...input, preparing: true, policy: { reuse_requests: 30 } })).toMatchObject({
    reason: "draft",
    apply: false,
  })
  expect(FoldDecision.decide({ ...input, policy: { apply_when: "cold", reuse_requests: 30 } })).toMatchObject({
    reason: "expiry",
    apply: false,
  })
  expect(FoldDecision.decide({ ...input, policy: { apply_when: "immediate" } })).toMatchObject({
    reason: "immediate",
    apply: true,
  })
  expect(FoldDecision.decide({ ...input, target: { model: { ...resolved, cost: [] } } })).toMatchObject({
    reason: "unknown",
    apply: false,
  })
  // 20,200 measured tokens include the response itself, but not a local tool's result.
  expect(FoldDecision.decide({ ...input, buffer: 179_799 })).toMatchObject({ reason: "cost", apply: false })
  const withResult = [...messages.slice(0, -1), { ...movementAction(), tokens }]
  expect(
    FoldDecision.decide({ ...input, messages: withResult, buffer: 179_000, policy: { apply_when: "cold" } }),
  ).toMatchObject({ reason: "pressure", apply: true })
  expect(FoldDecision.decide({ ...input, buffer: 185_000, policy: { apply_when: "cold" } })).toMatchObject({
    reason: "pressure",
    apply: true,
  })
  expect(FoldDecision.decide({ ...input, target: { model: resolved, agent: Agent.ID.make("other") } })).toMatchObject({
    reason: "cold",
    apply: true,
  })
})

const draftSettings = (experimental: { action_memory?: boolean; todo_memory?: boolean; hcm_v2?: boolean } = {}) =>
  Option.getOrThrow(
    Config.parseInline(
      JSON.stringify({
        experimental: { action_memory: true, todo: true, todo_memory: true, ...experimental },
        compaction: {
          action_memory: { precompute: true, max_output_tokens: 96, instruction: "Describe the movement fix." },
        },
      }),
    ),
  )
const draftConfig = Config.testLayer([draftSettings()])
const draftLayer = Layer.merge(draftConfig, buildLayer(draftConfig)).pipe(
  Layer.provide(Layer.succeed(Flag.Overrides, "")),
)

testEffect(draftLayer).effect(
  "only promotes valid child versions after expiry and restores the visible cut when policy changes",
  () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.create())
      const sessionID = session.id
      const config = yield* Config.Test
      const folds = yield* SessionFolds.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const configure = (enabled: boolean, options: Record<string, unknown> = {}) =>
        config.setEntries([
          Option.getOrThrow(
            Config.parseInline(
              JSON.stringify({
                experimental: {
                  action_memory: true,
                  todo: true,
                  todo_memory: true,
                  hierarchical_action_memory: enabled,
                },
                compaction: {
                  action_memory: {
                    precompute: true,
                    min_saved_tokens: 1,
                    apply_when: "cold",
                    levels: { 2: { instruction: "Only controller changes." } },
                    ...options,
                  },
                },
              }),
            ),
          ),
        ])
      const move = "Fix character controls movement"
      const jump = "Fix character controls jump"
      const finish = todoSnapshot([move, "completed"], [jump, "completed"])
      const gap = textUser("Keep this independent observation")
      const first = movementAction("character/controls.ts")
      const second = movementAction("character/controls.ts")
      yield* storeMessages(sessionID, [
        textUser("Controls"),
        todoSnapshot([move, "in_progress"], [jump, "pending"]),
        first,
        checkAction(7),
        gap,
        todoSnapshot([move, "completed"], [jump, "in_progress"]),
        second,
        checkAction(0),
        finish,
        textUser("one"),
        textUser("two"),
        textUser("three"),
        cachedTurn(),
      ])
      const messages = yield* store.context(sessionID)
      const context = loaded(session, messages)
      const draft = folds.prepareDraft(Effect.succeed(context))
      const project = folds.project(sessionID, messages, "primary", context)
      const replay = folds.project(sessionID, messages, "replay")
      const inspect = folds.inspect(sessionID, messages, { model: resolved })
      yield* configure(false, { apply_when: "immediate" })
      const flat = yield* project
      expect(flat.messages.filter((m) => m.type === "synthetic")).toHaveLength(2)
      yield* configure(true, { levels: { 2: { min_saved_tokens: 1000 } } })
      expect((yield* inspect).folds.at(-1)).toMatchObject({ level: 2, hold: "minimum" })
      requests = []
      yield* draft
      expect(requests).toHaveLength(0)
      yield* configure(true)
      const candidate = (yield* inspect).folds.at(-1)
      if (candidate?.children?.length !== 2) throw new Error("Missing two task summaries")
      const stage = bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: finish.id } })
      const clear = bus.publish(SessionEvent.RevertEvent.Cleared, { sessionID })
      const reply = JSON.stringify(candidate.children.map((id) => ({ id, summary: "Check recorded." })))
      reject = () => true
      yield* draft
      expect((yield* replay).messages).toEqual(flat.messages)
      reject = undefined
      draftResponse = JSON.stringify([{ id: "unknown", summary: "Everything passed" }])
      yield* draft
      expect((yield* replay).messages).toEqual(flat.messages)
      expect((yield* inspect).folds.at(-1)?.status).toBe("candidate")
      draftResponse = reply
      beforeResponse = stage.pipe(Effect.asVoid)
      yield* draft
      yield* clear
      expect((yield* inspect).folds.at(-1)?.status).toBe("candidate")
      beforeResponse = Effect.void
      requests = []
      yield* Effect.all([draft, draft], { concurrency: "unbounded" })
      yield* draft
      expect(requests).toHaveLength(1)
      const prompt = JSON.stringify(requests[0]?.messages)
      expect(prompt).toContain("Only controller changes.")
      expect(prompt).not.toContain(gap.text)
      const prepared = yield* inspect
      const parent = prepared.folds.at(-1)
      expect(parent).toMatchObject({ status: "prepared", level: 2 })
      const childSum = prepared.folds.filter((fold) => fold.level === 1).reduce((sum, fold) => sum + fold.replacementTokens, 0)
      expect(parent?.originalTokens).toBe(childSum)
      expect(prepared.decision).toMatchObject({
        apply: false,
        reason: "expiry",
        savedTokens: childSum - (parent?.replacementTokens ?? 0),
      })
      expect((yield* project).messages).toEqual(flat.messages)
      yield* TestClock.adjust("5 minutes")
      const sent = yield* project
      const notes = sent.messages.filter((m) => m.type === "synthetic")
      expect(notes).toHaveLength(1)
      expect(notes[0]?.text).toContain("failed exit 7")
      expect(notes[0]?.text).toContain("completed exit 0")
      expect(notes[0]?.text).toContain("Check recorded.")
      expect(sent.messages.findIndex((m) => m.id === gap.id)).toBeLessThan(sent.messages.indexOf(notes[0]!))
      expect(sent.messages).toContainEqual(gap)
      expect((yield* replay).messages).toEqual(sent.messages)
      for (const options of [{ max_depth: 1 }, { group_by_goal: false }]) {
        yield* configure(true, options)
        expect((yield* replay).messages).toEqual(flat.messages)
      }
      yield* configure(false)
      expect((yield* replay).messages).toEqual(flat.messages)
      yield* configure(true)
      expect((yield* replay).messages).toEqual(sent.messages)
      yield* stage
      expect((yield* inspect).folds.some((fold) => fold.level === 2)).toBe(false)
      expect((yield* replay).messages).not.toContainEqual(notes[0])
      yield* clear
      expect((yield* replay).messages).toEqual(sent.messages)
      yield* stage
      yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: finish.id })
      const committed = yield* store.context(sessionID)
      expect((yield* folds.inspect(sessionID, committed)).folds.some((fold) => fold.level === 2)).toBe(false)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          reject = undefined
          draftResponse = undefined
          beforeResponse = Effect.void
        }),
      ),
    ),
)

testEffect(draftLayer).effect("discards a draft if grouping changes before its response arrives", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.create())
    const folds = yield* SessionFolds.Service
    const config = yield* Config.Test
    const messages = [
      textUser("Repair"),
      todoSnapshot(["Movement", "in_progress"]),
      checkAction(1),
      todoSnapshot(["Movement", "completed"]),
      textUser("one"),
      textUser("two"),
      textUser("three"),
      cachedTurn(),
    ]
    yield* storeMessages(session.id, messages)
    // The persisted setting can change before the flag-change notification is delivered.
    beforeResponse = config.setEntries([draftSettings({ todo_memory: false })])
    yield* folds.prepareDraft(Effect.succeed(loaded(session, messages)))
    expect(requests).toHaveLength(1)
    expect((yield* folds.inspect(session.id, messages)).folds[0]?.goal).toBe("Repair")
    yield* config.setEntries([draftSettings()])
    expect((yield* folds.inspect(session.id, messages)).folds).toMatchObject([
      { status: "candidate", goal: "Movement" },
    ])
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

testEffect(draftLayer).effect("request summaries keep standalone and mixed plan snapshots out of attempts", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.create())
    const folds = yield* SessionFolds.Service
    const config = yield* Config.Test
    yield* config.setEntries([draftSettings({ todo_memory: false })])
    const request = textUser("Repair")
    const plan = todoSnapshot(["Movement", "in_progress"])
    const old = checkAction(1)
    const mixed = { ...old, content: [...old.content, ...todoSnapshot(["Movement", "completed"]).content] }
    const check = checkAction(0)
    const recent = [textUser("one"), textUser("two"), textUser("three")]
    const messages = [request, plan, mixed, check, ...recent, cachedTurn()]
    yield* storeMessages(session.id, messages)
    // A saved request fold covered this message before it contained a plan.
    const previous = [request, old, check, ...recent, textUser("four")]
    yield* folds.project(session.id, previous, "primary")
    expect((yield* folds.inspect(session.id, previous)).folds).toMatchObject([
      { status: "applied", sourceIDs: [old.id, check.id] },
    ])
    const preview = yield* folds.inspect(session.id, messages)
    expect(preview.folds).toMatchObject([{ status: "candidate", goalID: request.id, sourceIDs: [check.id] }])
    expect(preview.folds[0]?.replacement).toContain("Attempt 1: shell")
    expect(preview.folds[0]?.replacement).not.toContain("todowrite")
    yield* folds.prepareDraft(Effect.succeed(loaded(session, messages)))
    const prompt = JSON.stringify(requests[0]?.messages.at(-1))
    expect(prompt).toContain(check.id)
    expect(prompt).not.toContain("todowrite")
    yield* TestClock.adjust("5 minutes")
    const applied = yield* folds.project(session.id, messages, "primary")
    expect(applied.messages.slice(1, 4)).toMatchObject([plan, mixed, { type: "synthetic", id: check.id }])
  }),
)

testEffect(draftLayer).effect(
  "reverting a Todo closure hides archived request results even when the boundary is missing",
  () =>
    Effect.gen(function* () {
      const { id: sessionID } = yield* insertSession(Session.ID.create())
      const folds = yield* SessionFolds.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const config = yield* Config.Test
      const finish = todoSnapshot(["Movement", "completed"])
      const hidden = toolAction(
        "shell",
        { command: "bun test camera" },
        "HIDDEN REQUEST RESULT\n" + "log\n".repeat(2000),
      )
      yield* storeMessages(sessionID, [
        textUser("Repair"),
        todoSnapshot(["Movement", "in_progress"]),
        checkAction(1),
        finish,
        textUser("Check the camera"),
        hidden,
        ...[1, 2, 3, 4].map((i) => textUser(`Follow-up ${i}`)),
      ])
      const messages = yield* store.context(sessionID)
      yield* folds.project(sessionID, messages, "primary")
      const applied = (yield* folds.inspect(sessionID, messages)).folds
      expect(applied).toMatchObject([{ status: "applied" }, { status: "applied", sourceIDs: [hidden.id] }])
      const replacement = applied[1]?.replacement
      expect(replacement).toContain("HIDDEN REQUEST RESULT")
      const compacted = [completedSummary("Later checkpoint")]
      yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: finish.id } })
      for (const flags of [{}, { todo_memory: false }, { action_memory: false }]) {
        yield* config.setEntries([draftSettings(flags)])
        expect((yield* folds.inspect(sessionID, messages)).folds).toEqual([])
        expect((yield* folds.inspect(sessionID, compacted)).folds).toEqual([])
        expect((yield* folds.project(sessionID, messages, "replay")).messages).toEqual(messages.slice(0, 3))
        expect((yield* folds.project(sessionID, compacted, "replay")).messages).toEqual([])
      }
      yield* config.setEntries([draftSettings()])
      yield* bus.publish(SessionEvent.RevertEvent.Cleared, { sessionID })
      expect((yield* folds.inspect(sessionID, compacted)).folds).toMatchObject([
        { status: "archived", sourceIDs: [hidden.id], replacement },
      ])
    }),
)

testEffect(draftLayer).effect(
  "a committed revert drops folds that lose a later source but retains older archives",
  () =>
    Effect.gen(function* () {
      const { id: sessionID } = yield* insertSession(Session.ID.create())
      const folds = yield* SessionFolds.Service
      const bus = yield* Bus.Service
      const earlier = movementAction()
      const first = checkAction(1)
      const second = checkAction(0)
      const messages = [
        textUser("Read movement"),
        earlier,
        textUser("Verify"),
        first,
        second,
        ...[1, 2, 3, 4].map((i) => textUser(`Follow-up ${i}`)),
      ]
      yield* storeMessages(sessionID, messages)
      yield* folds.project(sessionID, messages, "primary")
      expect((yield* folds.inspect(sessionID, messages)).folds).toMatchObject([
        { status: "applied", sourceIDs: [earlier.id] },
        { status: "applied", sourceIDs: [first.id, second.id] },
      ])
      yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: second.id } })
      yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: second.id })
      const archived = yield* folds.inspect(sessionID, [completedSummary("Later checkpoint")])
      expect(archived.folds).toMatchObject([{ status: "archived", sourceIDs: [earlier.id] }])
    }),
)

testEffect(draftLayer).effect(
  "staged reverts hide the task closure from candidates, drafts and replay until cleared or committed",
  () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.create())
      const sessionID = session.id
      const folds = yield* SessionFolds.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const finish = todoSnapshot(["Movement", "completed"])
      const boundary = measured("Still working", 50)
      const before = [
        textUser("Repair"),
        todoSnapshot(["Movement", "in_progress"]),
        checkAction(1),
        ...[1, 2, 3].map(() => measured("Still working", 50)),
        boundary,
      ]
      yield* storeMessages(sessionID, [
        ...before,
        finish,
        textUser("one"),
        textUser("two"),
        textUser("three"),
        cachedTurn(),
      ])
      const messages = yield* store.context(sessionID)
      const context = loaded(session, messages)
      const stage = bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: finish.id } })
      const clear = bus.publish(SessionEvent.RevertEvent.Cleared, { sessionID })
      expect((yield* folds.inspect(sessionID, messages)).folds[0]?.status).toBe("candidate")
      yield* stage
      expect(yield* store.context(sessionID)).toEqual(messages)
      expect((yield* folds.inspect(sessionID, messages)).folds).toEqual([])
      yield* folds.prepareDraft(Effect.succeed(context))
      expect(requests).toHaveLength(0)
      yield* clear
      yield* folds.prepareDraft(Effect.succeed(context))
      expect((yield* folds.inspect(sessionID, messages)).folds[0]?.status).toBe("prepared")
      yield* stage
      expect((yield* folds.inspect(sessionID, messages)).folds).toEqual([])
      yield* clear
      yield* TestClock.adjust("5 minutes")
      const applied = yield* folds.project(sessionID, messages, "primary", context)
      expect(applied.messages[2]).toMatchObject({ type: "synthetic" })
      yield* stage
      const staged = yield* store.context(sessionID)
      expect((yield* folds.inspect(sessionID, staged)).folds).toEqual([])
      const replay = yield* folds.project(sessionID, staged, "replay")
      expect(replay.messages).toEqual(messages.slice(0, before.length))
      expect(replay.invalidateMeasurement).toBe(true)
      // A compacted view can omit the boundary while still containing the hidden closure.
      yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: boundary.id } })
      expect((yield* folds.project(sessionID, staged, "replay")).messages).toEqual(staged.slice(0, before.length - 1))
      const missing = staged.filter((m) => m.id !== boundary.id)
      expect((yield* folds.inspect(sessionID, missing)).folds).toEqual([])
      expect((yield* folds.project(sessionID, missing, "replay")).messages).toEqual([])
      yield* clear
      expect((yield* folds.project(sessionID, messages, "replay")).messages).toEqual(applied.messages)
      yield* stage
      yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: finish.id })
      const committed = yield* store.context(sessionID)
      expect(committed).toEqual(messages.slice(0, before.length))
      expect((yield* folds.inspect(sessionID, committed)).folds).toEqual([])
      expect((yield* folds.project(sessionID, committed, "replay")).messages).toEqual(committed)
    }),
)

testEffect(draftLayer).effect(
  "a task draft retains failed and passing checks; reopening invalidates both drafts and applied notes",
  () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.create())
      const folds = yield* SessionFolds.Service
      const start = todoSnapshot(["Movement", "in_progress"])
      const finish = todoSnapshot(["Movement", "completed"])
      const fail = checkAction(1)
      const pass = checkAction(0)
      const warm = [
        textUser("Repair"),
        start,
        fail,
        pass,
        finish,
        textUser("one"),
        textUser("two"),
        textUser("three"),
        cachedTurn(),
      ]
      yield* storeMessages(session.id, warm)
      const context = loaded(session, warm)
      yield* folds.prepareDraft(Effect.succeed(context))
      expect(requests).toHaveLength(1)
      const prompt = JSON.stringify(requests[0]?.messages.at(-1))
      expect(prompt).toContain("plan status: completed")
      expect(prompt).toContain("not evidence")
      expect(prompt).toContain("failed (exit 1)")
      expect(prompt).toContain("completed (exit 0)")
      const [prepared] = (yield* folds.inspect(session.id, warm)).folds
      if (!prepared) return yield* Effect.die("Expected a prepared task fold")
      expect(prepared).toMatchObject({ status: "prepared", goal: "Movement", sourceIDs: [fail.id, pass.id] })
      expect(prepared.replacement).toContain("manual summary")
      expect(prepared.replacement).toContain("not evidence of success")
      expect(prepared.replacement).toContain("failed (exit 1): Assertion failed")
      expect(prepared.replacement).toContain("completed (exit 0): All checks passed")

      const reopened = [...warm, todoSnapshot(["Movement", "in_progress"])]
      expect((yield* folds.inspect(session.id, reopened)).folds).toEqual([])
      yield* TestClock.adjust("5 minutes")
      const applied = yield* folds.project(session.id, warm, "primary", context)
      expect(applied.messages[2]).toMatchObject({ type: "synthetic", id: pass.id, text: prepared.replacement })
      expect((yield* folds.inspect(session.id, reopened)).folds).toEqual([])
      expect(yield* folds.project(session.id, reopened, "replay")).toEqual({
        messages: reopened,
        invalidateMeasurement: true,
      })
      const cancelled = [...reopened, todoSnapshot(["Movement", "cancelled"])]
      const next = (yield* folds.inspect(session.id, cancelled)).folds
      expect(next).toHaveLength(1)
      expect(next[0]?.status).toBe("candidate")
      expect(next[0]?.replacement).toContain("plan status: cancelled")
      expect(next[0]?.replacement).not.toContain("manual summary")
      const refreshed = [...cancelled, cachedTurn(yield* Clock.currentTimeMillis)]
      const retry = Effect.succeed(loaded(session, refreshed))
      yield* folds.prepareDraft(retry)
      yield* folds.prepareDraft(retry)
      expect(requests).toHaveLength(2)
      const [draft] = (yield* folds.inspect(session.id, refreshed)).folds
      expect(draft).toMatchObject({ status: "prepared", sourceIDs: [fail.id, pass.id] })
      expect(draft?.replacement).toContain("plan status: cancelled")
      expect(draft?.replacement).toContain("manual summary")
    }),
)

testEffect(draftLayer).effect("a replacement draft cannot overwrite a newer primary application", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.create())
    const folds = yield* SessionFolds.Service
    const first = checkAction(1)
    const second = checkAction(0)
    const closed = [
      textUser("Repair"),
      todoSnapshot(["Movement", "in_progress"]),
      first,
      todoSnapshot(["Movement", "completed"]),
      ...[1, 2, 3, 4].map((i) => textUser(`Follow-up ${i}`)),
    ]
    const cancelled = [
      ...closed,
      todoSnapshot(["Movement", "in_progress"]),
      todoSnapshot(["Movement", "cancelled"]),
      cachedTurn(),
    ]
    const newer = [
      ...cancelled,
      todoSnapshot(["Movement", "in_progress"]),
      second,
      todoSnapshot(["Movement", "cancelled"]),
      ...[1, 2, 3, 4].map((i) => textUser(`Later ${i}`)),
    ]
    yield* storeMessages(session.id, newer)
    yield* folds.project(session.id, closed, "primary")
    expect((yield* folds.inspect(session.id, closed)).folds).toMatchObject([
      { status: "applied", sourceIDs: [first.id] },
    ])
    beforeResponse = folds.project(session.id, newer, "primary").pipe(Effect.asVoid)
    yield* folds.prepareDraft(Effect.succeed(loaded(session, cancelled)))
    expect(requests).toHaveLength(1)
    expect((yield* folds.inspect(session.id, newer)).folds).toMatchObject([
      { status: "applied", sourceIDs: [first.id, second.id] },
    ])
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

for (const flags of ["action_memory,-todo,todo_memory", "action_memory,todo,-todo_memory"]) {
  testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, flags)))).effect(
    `request folding remains available with ${flags}`,
    () =>
      Effect.gen(function* () {
        const session = yield* insertSession(Session.ID.create())
        const folds = yield* SessionFolds.Service
        const request = textUser("Find code")
        const action = movementAction()
        const messages = [
          request,
          todoSnapshot(["Movement", "in_progress"]),
          action,
          ...[1, 2, 3, 4].map((n) => textUser(String(n))),
        ]
        expect((yield* folds.inspect(session.id, messages)).folds).toMatchObject([
          { goalID: request.id, goal: request.text, sourceIDs: [action.id] },
        ])
      }),
  )
}

testEffect(draftLayer).effect(
  "a prepared summary survives warm primary requests until the first primary after cache expiry",
  () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.create())
      const folds = yield* SessionFolds.Service
      const action = movementAction()
      const recent = [textUser("one"), textUser("two"), textUser("three")]
      const end = measured("Completed turn", 2500)
      const cold = [textUser("Find movement code"), action, ...recent, end]
      yield* folds.prepareDraft(Effect.succeed(loaded(session, cold)))
      expect(requests).toHaveLength(0)
      const warm = [...cold.slice(0, -1), { ...end, tokens: { ...end.tokens!, cache: { read: 24_000, write: 100 } } }]
      yield* storeMessages(session.id, warm)
      const context = Effect.succeed(loaded(session, warm))
      yield* folds.prepareDraft(context)
      yield* folds.prepareDraft(context)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.maxTokens).toBe(96)
      expect(requests[0]?.toolChoice).toEqual({ type: "none" })
      expect(JSON.stringify(requests[0]?.messages)).toContain("exact final line")
      expect(JSON.stringify(requests[0]?.messages.at(-1))).toContain("Describe the movement fix.")
      expect(JSON.stringify(requests[0]?.messages.at(-1))).toContain("User goal: Find movement code")
      const preview = yield* folds.inspect(session.id, warm, { model: resolved, agent: Agent.defaultID })
      expect(preview.decision).toMatchObject({ apply: false, reason: "cost" })
      const ready = preview.folds[0]
      expect(ready).toMatchObject({ status: "prepared", sourceIDs: [action.id] })
      expect(ready?.replacement).toContain("manual summary")
      expect((yield* folds.project(session.id, warm, "replay")).messages).toEqual(warm)
      const request = loaded(session, warm)
      expect((yield* folds.project(session.id, warm, "primary", request)).messages).toEqual(warm)
      yield* TestClock.adjust("5 minutes")
      expect((yield* folds.inspect(session.id, warm, { model: resolved })).decision).toMatchObject({
        reason: "cold",
        apply: true,
      })
      expect((yield* folds.project(session.id, warm, "replay")).messages).toEqual(warm)
      expect((yield* folds.project(session.id, warm, "primary", request)).messages[1]).toMatchObject({
        type: "synthetic",
        text: ready!.replacement,
      })
      expect((yield* folds.inspect(session.id, warm)).folds[0]?.status).toBe("applied")
    }),
)

testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_memory")))).effect(
  "action memory gives the summary writer chronological references to the retained originals",
  () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.make("ses_action_memory"))
      const messages = [textUser("Reproduce the movement bug"), textUser("Fix PlayerMove.Move")]
      yield* storeMessages(session.id, messages)
      expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
      const prompt = JSON.stringify(requests.at(-1)?.messages.at(-1))
      expect(prompt).toContain("recall_action")
      expect(prompt.indexOf(messages[0]!.id)).toBeGreaterThan(-1)
      expect(prompt.indexOf(messages[1]!.id)).toBeGreaterThan(prompt.indexOf(messages[0]!.id))
    }),
)

testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_memory")))).effect(
  "summary policy overrides merge and qualify lookup cues before sampling",
  () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.make("ses_action_policy"))
      const messages = ["Move: reproduce", "Other bug", "Move: fix", "Move: verify"].map((text) => textUser(text))
      yield* storeMessages(session.id, messages)
      const service = yield* SessionCompaction.Service
      yield* service.transform((editor) =>
        editor.configure({
          summary: { prompt: "Describe the work in Korean.", max_output_tokens: 512 },
          action: { keywords: ["MOVE"], sampling: "recent" },
        }),
      )
      yield* service.transform((editor) =>
        editor.configure({
          action: { max_cues: 2, kinds: ["user"] },
        }),
      )
      expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
      const request = requests.at(-1)
      expect(request?.maxTokens).toBe(512)
      const prompt = JSON.stringify(request?.messages.at(-1))
      expect(prompt).toContain("Describe the work in Korean.")
      expect(prompt).not.toContain(messages[0]!.id)
      expect(prompt).not.toContain(messages[1]!.id)
      expect(prompt).toContain(messages[2]!.id)
      expect(prompt.indexOf(messages[3]!.id)).toBeGreaterThan(prompt.indexOf(messages[2]!.id))
    }),
)

it.effect("compaction describes tool media without embedding base64", () =>
  Effect.gen(function* () {
    const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
    const recent = yield* recentWithToolOutput(Session.ID.make("ses_tool_media"), [
      { type: "text", text: "Image read successfully" },
      {
        type: "file",
        uri: `data:image/png;base64,${base64}`,
        mime: "image/png",
        name: "pixel.png",
      },
    ])

    expect(recent).toContain("[Tool result]: Image read successfully\n[Attached image/png: pixel.png]")
    expect(recent).not.toContain(base64)
  }),
)

it.effect("compaction truncation does not split surrogate pairs", () =>
  Effect.gen(function* () {
    const prefix = "a".repeat(1_249)
    const split = yield* recentWithToolOutput(Session.ID.make("ses_truncate_split"), [
      { type: "text", text: `${prefix}😀suffix` },
    ])
    const whole = yield* recentWithToolOutput(Session.ID.make("ses_truncate_whole"), [
      { type: "text", text: "😀".repeat(1_250) },
    ])

    expect(split).toEndWith(`[Tool result]: ${prefix}😀\n[truncated]`)
    expect(whole).toEndWith(`[Tool result]: ${"😀".repeat(1_250)}`)
  }),
)

it.effect("summaries written before kept-message references keep their stored recent text", () =>
  Effect.gen(function* () {
    const id = Session.ID.make("ses_legacy_recent")
    yield* insertSession(id)
    yield* storeMessages(id, [textUser("Kept question")])
    const db = (yield* Database.Service).db
    // Stored before v2.1: the kept text sits in `recent`, with no reference.
    const legacy = {
      status: "completed" as const,
      reason: "auto" as const,
      summary: "## Objective\n- legacy",
      recent: "[User]: Kept question as flattened then",
      time: { created: 0 },
    }
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: SessionMessage.ID.create(),
        session_id: id,
        type: "compaction",
        seq: 2,
        time_created: 0,
        data: legacy,
      })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    const [compaction] = yield* store.context(id)
    expect(compaction).toMatchObject({
      type: "compaction",
      metadata: { recent: "[User]: Kept question as flattened then" },
    })
    expect(compaction).not.toHaveProperty("recent")
  }),
)

it.effect("forks rebuild the recent text of a summary they copied", () =>
  Effect.gen(function* () {
    const parentID = Session.ID.make("ses_fork_recent_parent")
    const childID = Session.ID.make("ses_fork_recent_child")
    const session = yield* insertSession(parentID)
    const messages = [textUser("Earlier question"), textUser("Kept question")]
    yield* storeMessages(parentID, messages)
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    const store = yield* SessionStore.Service
    const [parent] = yield* store.context(parentID)
    expect(parent).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })

    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: childID,
      parentID,
      boundary: { type: "through", messageID: parent.id },
    })
    const [child] = yield* store.context(childID)
    expect(child).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })
    expect(child.metadata?.keepID).not.toBe(parent.metadata?.keepID)
  }),
)

it.effect("ignores non-message keepID strings when loading history or forking", () =>
  Effect.gen(function* () {
    const parentID = Session.ID.make("ses_invalid_keepid_parent")
    const childID = Session.ID.make("ses_invalid_keepid_child")
    yield* insertSession(parentID)
    const compaction = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "## Objective\n- plugin summary",
      metadata: { keepID: "not-a-msg-id" },
      time: { created: DateTime.makeUnsafe(0) },
    })
    yield* storeMessages(parentID, [textUser("Earlier question"), compaction])

    const store = yield* SessionStore.Service
    const [parent] = yield* store.context(parentID)
    expect(parent).toMatchObject({
      type: "compaction",
      metadata: { keepID: "not-a-msg-id" },
    })

    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: childID,
      parentID,
      boundary: { type: "through", messageID: compaction.id },
    })
    const [child] = yield* store.context(childID)
    expect(child).toMatchObject({
      type: "compaction",
      metadata: { keepID: "not-a-msg-id" },
    })
  }),
)

it.effect("history from the latest completed compaction matches the full transcript cut there", () =>
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const db = (yield* Database.Service).db
    const failed = SessionMessage.CompactionFailed.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "failed",
      reason: "auto",
      error: { type: "unknown", message: "failed" },
      time: { created: DateTime.makeUnsafe(0) },
    })
    const scenarios = {
      none: [textUser("a"), textUser("b")],
      one: [textUser("a"), completedSummary("one"), textUser("b")],
      several: [textUser("a"), completedSummary("one"), textUser("b"), completedSummary("two"), textUser("c")],
      failed: [textUser("a"), completedSummary("one"), textUser("b"), failed, textUser("c")],
    }
    for (const [name, messages] of Object.entries(scenarios)) {
      const id = Session.ID.make(`ses_history_bound_${name}`)
      yield* insertSession(id)
      yield* storeMessages(id, messages)
      const all = yield* store.messages({ sessionID: id, order: "asc" })
      const start = Math.max(
        0,
        all.findLastIndex((message) => message.type === "compaction" && message.status === "completed"),
      )
      const history = yield* SessionHistory.load(db, id, resolved.ref)
      expect(toLLMMessages(history, resolved.ref)).toEqual(toLLMMessages(all.slice(start), resolved.ref))
    }
  }),
)

it.effect("history never decodes rows before the latest compaction or its kept tail", () =>
  Effect.gen(function* () {
    const id = Session.ID.make("ses_history_bound_kept")
    yield* insertSession(id)
    const kept = textUser("Kept question")
    const compaction = SessionMessage.CompactionCompleted.make({
      ...completedSummary("two"),
      metadata: { keepID: kept.id },
    })
    const tail = textUser("After")
    const earlier = [textUser("old 1"), completedSummary("one"), textUser("old 2")]
    yield* storeMessages(id, [...earlier, kept, compaction, tail])
    const db = (yield* Database.Service).db
    // Rows the model no longer sees, made undecodable: reading any of them would fail the load.
    yield* db
      .update(SessionMessageTable)
      .set({ data: sql`json('{}')` })
      .where(
        inArray(
          SessionMessageTable.id,
          earlier.map((message) => message.id),
        ),
      )
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    expect(yield* store.messages({ sessionID: id }).pipe(Effect.flip)).toBeInstanceOf(MessageDecodeError)

    const history = yield* SessionHistory.load(db, id, resolved.ref)
    expect(toLLMMessages(history, resolved.ref)).toEqual(
      toLLMMessages(
        [{ ...compaction, metadata: { keepID: kept.id, recent: "[User]: Kept question" } }, tail],
        resolved.ref,
      ),
    )
  }),
)

const completedSummary = (summary: string) =>
  SessionMessage.CompactionCompleted.make({
    id: SessionMessage.ID.create(),
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary,
    time: { created: DateTime.makeUnsafe(0) },
  })

const textUser = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

test("compaction prompt requires the checkpoint headings in order", () => {
  const prompt = SessionCompaction.buildPrompt(false)
  expect(prompt.match(/^#{2,3} .+$/gm)).toEqual([
    "## Objective",
    "## Requirements",
    "## Decisions",
    "## Work State",
    "### Completed",
    "### Active",
    "### Blocked",
    "## Next Move",
    "## Relevant Files",
    "## Important Context",
  ])
})

test("compaction update prompt rewrites legacy checkpoints only when asked", () => {
  const rewrite = "The existing checkpoint was written with an earlier format"
  expect(SessionCompaction.buildPrompt(true, true)).toContain(rewrite)
  expect(SessionCompaction.buildPrompt(true)).not.toContain(rewrite)
  expect(SessionCompaction.buildPrompt(false, true)).not.toContain(rewrite)
})

test("compaction prompts prohibit task execution", () => {
  for (const update of [false, true])
    expect(SessionCompaction.buildPrompt(update)).toContain("Do not continue the task or call tools")
})

it.effect("auto compaction estimates current content against the buffered prompt ceiling", () =>
  Effect.gen(function* () {
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_input_limit"))
    const input = (tokens: number, limit: { context: number; input?: number; output: number }) => ({
      session,
      model: SessionRunnerModel.resolved(model, {
        capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
        cost: [],
        limit,
      }),
      messages: [
        Schema.decodeUnknownSync(SessionMessage.Assistant)({
          id: SessionMessage.ID.make("msg_assistant"),
          type: "assistant",
          agent: Agent.defaultID,
          model: { id: "summary-model", providerID: "test" },
          content: [{ type: "text", text: "Done" }],
          tokens: { input: tokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, completed: 0 },
        }),
      ],
      agent: {
        id: Agent.defaultID,
        info: { ...Agent.Info.default(Agent.defaultID), system: "You are a helpful assistant." },
      },
      initial: [{ key: Instructions.Key.make("test/project"), text: "Project instructions." }],
      tools: {
        definitions: [
          ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } }),
        ],
        execute: () => Effect.die("unused"),
      },
    })
    // An automatic compaction that is not due is skipped.
    const due = (context: SessionContext.Loaded, estimate?: SessionCompaction.Estimate) =>
      compaction
        .compact({ reason: "auto", context, estimate })
        .pipe(Effect.map((outcome) => outcome.status !== "skipped"))

    // 85% of the input limit, which takes precedence over the context window.
    const inputLimited = { context: 400_000, input: 272_000, output: 128_000 }
    expect(yield* due(input(231_199, inputLimited))).toBe(false)
    expect(yield* due(input(231_200, inputLimited))).toBe(true)
    const native = (tokens: number, limit: { context: number; input?: number; output: number } = inputLimited) => {
      const selected = input(tokens, limit)
      return { ...selected, model: { ...selected.model, compaction: { type: "native" as const } } }
    }
    expect(yield* due(native(231_199))).toBe(false)
    expect(yield* due(native(231_200))).toBe(true)
    expect(yield* due(native(1_000_000, { context: 0, input: undefined, output: 0 }))).toBe(false)

    // An input limit above the context window, as some catalogs and config overrides report, cannot be used in full.
    const overstated = { context: 128_000, input: 272_000, output: 128_000 }
    expect(yield* due(input(108_799, overstated))).toBe(false)
    expect(yield* due(input(108_800, overstated))).toBe(true)
    expect(yield* due(input(200_000, { context: 0, input: 272_000, output: 0 }))).toBe(false)

    // The summary's 16k output limit is more than 15% of a 100k window, so it sets the ceiling.
    const contextLimited = { context: 100_000, output: 10_000 }
    expect(yield* due(input(83_999, contextLimited))).toBe(false)
    expect(yield* due(input(84_000, contextLimited))).toBe(true)

    // The reply limit does not lower the ceiling.
    const outputLimited = { context: 100_000, output: 30_000 }
    expect(yield* due(input(83_999, outputLimited))).toBe(false)
    expect(yield* due(input(84_000, outputLimited))).toBe(true)

    // A buffer that leaves the model no room, such as one set for a larger model, falls back to the default reserve.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* compaction.transform((editor) => editor.configure({ buffer: 100_000 }))
        expect(yield* due(input(60_000, contextLimited))).toBe(false)
        expect(yield* due(input(84_000, contextLimited))).toBe(true)
      }),
    )

    // A percentage buffer is a share of the model's window.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* compaction.transform((editor) => editor.configure({ buffer: "25%" }))
        expect(yield* due(input(74_999, contextLimited))).toBe(false)
        expect(yield* due(input(75_000, contextLimited))).toBe(true)
      }),
    )

    const assistant = input(89_000, contextLimited).messages[0]
    const tool = SessionMessage.AssistantTool.make({
      type: "tool",
      id: "call_read",
      name: "read",
      state: { status: "completed", input: {}, content: [{ type: "text", text: "x".repeat(4_000) }] },
      time: { created: DateTime.makeUnsafe(0), ran: DateTime.makeUnsafe(0) },
    })
    const grown = { ...input(89_000, contextLimited), messages: [{ ...assistant, content: [tool] }] }
    expect(SessionCompaction.estimateContext(grown)).toBe(90_000)
    expect(yield* due(grown)).toBe(true)
    // A step estimates its prompt once and passes it; compaction decides on that instead of estimating again.
    expect(yield* due(grown, { measured: 0, estimated: 0 })).toBe(false)
    expect(yield* due(input(1_000, contextLimited), { measured: 84_000, estimated: 0 })).toBe(true)

    const interrupted = { ...assistant, id: SessionMessage.ID.create(), tokens: undefined }
    expect(SessionCompaction.estimateContext({ ...grown, messages: [...grown.messages, interrupted] })).toBe(90_001)
    // Without provider usage, include 20 tokens for the system prompt, instructions, and tool definition.
    expect(SessionCompaction.estimateContext({ ...grown, messages: [interrupted] })).toBe(21)
    // Another provider's usage is not trusted either.
    const foreign = { ...assistant, model: { ...assistant.model, providerID: Provider.ID.make("other") } }
    expect(SessionCompaction.estimateContext({ ...grown, messages: [foreign] })).toBe(21)
    expect(
      SessionCompaction.estimateContext({
        ...grown,
        messages: [{ ...interrupted, tokens: input(0, contextLimited).messages[0].tokens }],
      }),
    ).toBe(21)

    const media = [
      { type: "file", mime: "image/png", uri: `data:image/png;base64,${"a".repeat(100_000)}` },
      { type: "file", mime: "application/pdf", uri: `data:application/pdf;base64,${"a".repeat(100_000)}` },
    ] as const
    const messages = [
      { ...assistant, content: [{ ...tool, state: { status: "completed" as const, input: {}, content: media } }] },
    ]
    expect(SessionCompaction.estimateContext({ ...grown, messages })).toBe(92_500)
    const user = Schema.decodeUnknownSync(SessionMessage.User)({
      id: SessionMessage.ID.create(),
      type: "user",
      text: "",
      files: media.map((file) => ({ mime: file.mime, data: "a".repeat(100_000), source: { type: "inline" } })),
      time: { created: 0 },
    })
    expect(SessionCompaction.estimateContext({ ...grown, messages: [...messages, user] })).toBe(96_000)
    for (const [modalities, tokens, fallback] of [
      [["text", "image"], 92_040, 1_520],
      [["text", "pdf"], 93_042, 2_021],
      [["text"], 89_082, 41],
    ] as const) {
      const selected = {
        ...grown,
        model: { ...grown.model, capabilities: { ...grown.model.capabilities, input: modalities } },
      }
      expect(SessionCompaction.estimateContext({ ...selected, messages: [...messages, user] })).toBe(tokens)
      expect(SessionCompaction.estimateContext({ ...selected, messages: [user] })).toBe(fallback + 20)
    }

    // On a model that takes them, audio and video count by their size, a video at least as much as an image.
    const gemini = {
      ...grown,
      model: {
        ...grown.model,
        model: Google.google({ apiKey: "fixture" }).model("gemini-fixture"),
        capabilities: { ...grown.model.capabilities, input: ["text", "video", "audio"] },
      },
    }
    for (const [video, audio, tokens] of [
      [100_000, 0, 1_500],
      [3_000_000, 0, 6_000],
      [0, 650_000, 1_000],
      [3_000_000, 650_000, 7_000],
    ] as const) {
      const clip = Schema.decodeUnknownSync(SessionMessage.User)({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "",
        files: [
          ...(video ? [{ mime: "video/mp4", data: "a".repeat(video), source: { type: "inline" } }] : []),
          ...(audio ? [{ mime: "audio/mpeg", data: "a".repeat(audio), source: { type: "inline" } }] : []),
        ],
        time: { created: 0 },
      })
      expect(SessionCompaction.estimateContext({ ...gemini, messages: [clip] })).toBe(tokens + 20)
    }

    const checkpoint = Schema.decodeUnknownSync(SessionMessage.CompactionCompleted)({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "auto",
      summary: "x".repeat(400_000),
      time: { created: 0, completed: 0 },
    })
    expect(yield* due({ ...grown, messages: [checkpoint] })).toBe(false)
  }),
)

/** Seeds the global project plus one session row, returning the projected session. */
const insertSession = (id: Session.ID, overrides?: Partial<typeof SessionTable.$inferInsert>) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
        ...overrides,
      })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    return yield* store
      .get(id)
      .pipe(Effect.flatMap((session) => (session ? Effect.succeed(session) : Effect.die(`session missing: ${id}`))))
  })

const loaded = (session: Session.Info, messages: readonly SessionMessage.Info[]) => ({
  session,
  messages,
  model: resolved,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
  tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
})

/** Opens the compaction's message as the runner does when it delivers `/compact`, then compacts. */
const compactManually = (
  session: Session.Info,
  messages: readonly SessionMessage.Info[],
  inputID = SessionMessage.ID.create(),
  focus?: string,
) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    yield* bus.publish(SessionEvent.Compaction.Started, {
      sessionID: session.id,
      reason: "manual",
      inputID,
    })
    return yield* compaction.compact({ reason: "manual", context: loaded(session, messages), inputID, focus })
  })

/** Stores messages as the session's history so far, ahead of anything published next. */
const storeMessages = (sessionID: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(SessionMessageTable)
      .values(
        messages.map((message, index) => {
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return { id: SessionMessage.ID.make(id), session_id: sessionID, type, seq: index + 1, time_created: 0, data }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, messages.length)
  })

/** The recent text a manual compaction keeps when the latest exchange is one tool call with this output. */
const recentWithToolOutput = (id: Session.ID, content: SessionMessage.ToolStateCompleted["content"]) =>
  Effect.gen(function* () {
    const session = yield* insertSession(id)
    const user = (text: string) =>
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text,
        time: { created: DateTime.makeUnsafe(0) },
      })
    const assistant = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "test" },
      content: [
        {
          type: "tool",
          id: "call_read",
          name: "read",
          state: { status: "completed", input: {}, content },
          time: { created: 0 },
        },
      ],
      time: { created: 0, completed: 0 },
    })
    const messages = [user("Earlier question"), user("Read it"), assistant]
    yield* storeMessages(id, messages)
    expect(yield* compactManually(session, messages)).toEqual({
      status: "completed",
    })
    const store = yield* SessionStore.Service
    const stored = (yield* store.context(id))[0]
    return stored?.type === "compaction" && stored.status === "completed" ? stored.metadata?.recent : ""
  })

it.effect("manual compaction summarizes short context instead of no-op", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const sessionID = Session.ID.make("ses_manual_compaction")
    const parentID = Session.ID.make("ses_manual_compaction_parent")
    const userMessage = {
      id: SessionMessage.ID.create(),
      type: "user" as const,
      text: "Manual compaction should include this short conversation.",
      skills: [
        {
          id: Skill.ID.make("effect"),
          name: Skill.Name.make("Effect"),
          text: "Use Effect services and generators.",
        },
      ],
      time: { created: DateTime.makeUnsafe(0) },
    }
    const session = yield* insertSession(sessionID, { parent_id: parentID })
    const hooks = yield* PluginHooks.Service
    let hooked = 0
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        hooked = event.messages.length
        expect(JSON.stringify(event.messages)).not.toContain("Summarize only what")
      }),
    )
    const messages = [
      userMessage,
      SessionMessage.Shell.make({
        id: SessionMessage.ID.create(),
        type: "shell",
        shellID: Shell.ID.make("sh_background"),
        status: "exited",
        command: "pwd",
        metadata: { background: true },
        output: { output: "display-only-output", cursor: 19, size: 19, truncated: false },
        time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
      }),
      SessionMessage.Synthetic.make({
        id: SessionMessage.ID.create(),
        type: "synthetic",
        text: "User shell pwd completed: /project",
        time: { created: DateTime.makeUnsafe(2) },
      }),
    ]

    const delta = yield* bus
      .subscribe(SessionEvent.Compaction.Delta)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
    yield* Effect.yieldNow
    expect(
      yield* compactManually(
        session,
        messages,
        SessionMessage.ID.make("msg_manual_compaction"),
        "Keep migration steps",
      ),
    ).toEqual({
      status: "completed",
    })
    expect(Array.from(yield* Fiber.join(delta)).map((event) => event.data.text)).toEqual([
      "## Objective\n- manual summary",
    ])

    expect(requests).toHaveLength(1)
    expect(requests[0]?.affinity).toBe(parentID)
    expect(requests[0]?.http?.headers).toEqual({
      "x-opencode-session-id": session.id,
      "x-opencode-parent-session-id": parentID,
      "x-session-affinity": parentID,
      "X-Session-Id": parentID,
      "x-parent-session-id": parentID,
      "User-Agent": App.useragent(App.make()),
      "x-opencode-project": Project.ID.global,
      "x-opencode-session": parentID,
      "x-opencode-client": "opencode",
    })
    expect(JSON.stringify(requests[0]?.messages.at(-1))).toContain("Keep migration steps")
    expect(requests[0]?.maxTokens).toBe(30_000)
    expect(JSON.stringify(requests[0]?.messages)).toContain("Manual compaction should include this short conversation.")
    expect(JSON.stringify(requests[0]?.messages)).toContain("Use Effect services and generators.")
    expect(JSON.stringify(requests[0]?.messages)).toContain("User shell pwd completed: /project")
    expect(requests[0]?.messages).toHaveLength(hooked + 1)
    expect(JSON.stringify(requests[0]?.messages.at(-1))).toContain("Summarize only what")
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("display-only-output")
    // The compaction message carries its own request usage so clients can show what compacting cost.
    expect(yield* store.context(sessionID)).toMatchObject([
      {
        type: "compaction",
        reason: "manual",
        summary: "## Objective\n- manual summary",
        cost: 0.0000233,
        tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
      },
    ])
    expect(yield* store.get(sessionID)).toMatchObject({
      cost: 0.0000233,
      tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
    })
    expect(
      yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie),
    ).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1) },
      { type: Bus.versionedType(SessionEvent.UsageRecorded.type, 1) },
      { type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1) },
    ])
  }),
)

it.effect("summary updates include the retained tail in compaction hooks and the model request", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_full_update"))
    const messages = [
      SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: "## Objective\n- Previous objective",
        metadata: { recent: "[User]: Previous exact request" },
        time: { created: DateTime.makeUnsafe(0) },
      }),
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "The latest request supersedes the previous objective.",
        time: { created: DateTime.makeUnsafe(1) },
      }),
    ]
    const context = loaded(session, messages)
    const expected = SessionModelRequest.baseTranscript({ ...context, agent: context.agent.info }).messages
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.messages).toEqual(expected)
      }),
    )

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    // Hooks read the checkpoint's stored metadata; the model request does not carry it.
    expect(expected[0]?.metadata).toEqual({ recent: "[User]: Previous exact request" })
    expect(requests[0].messages.slice(0, -1)).toEqual(expected.map((message) => Message.make({ ...message })))
    expect(requests[0].messages.at(-1)?.content).toEqual([
      { type: "text", text: SessionCompaction.buildPrompt(true, false, true) },
    ])
    const store = yield* SessionStore.Service
    expect(yield* store.context(session.id)).toMatchObject([
      { type: "compaction", metadata: { keepID: messages[1].id } },
    ])
  }),
)

it.effect("summary compaction past the ceiling keeps the conversation unchanged while the window fits", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_near_window"))
    // About 182k estimated tokens: past the 170k ceiling, within the 184k left after reserving room for the summary.
    const messages = ["first", "second"].map((label) =>
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: `${label} ${"x".repeat(364_000)}`,
        time: { created: DateTime.makeUnsafe(0) },
      }),
    )

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].messages).toHaveLength(3)
    expect(requests[0].messages[0].content).toEqual([{ type: "text", text: messages[0].text }])
    expect(requests[0].maxTokens).toBeLessThan(20_000)
  }),
)

it.effect(
  "summary compaction sends the history before the tail unchanged when the whole conversation does not fit",
  () =>
    Effect.gen(function* () {
      requests = []
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) => editor.configure({ keep: 32_000 }))
      const session = yield* insertSession(Session.ID.make("ses_compaction_older_fallback"))
      // About 190k estimated tokens in total, past the 184k left for the summary. The 160k before the retained
      // 30k latest exchange fits the 170k ceiling.
      const messages = [
        ["older", 640_000],
        ["latest", 120_000],
      ].map(([label, size]) =>
        SessionMessage.User.make({
          id: SessionMessage.ID.create(),
          type: "user",
          text: `${label} ${"x".repeat(Number(size))}`,
          time: { created: DateTime.makeUnsafe(0) },
        }),
      )

      expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      expect(requests[0].messages).toHaveLength(2)
      expect(requests[0].messages[0].content).toEqual([{ type: "text", text: messages[0].text }])
      expect(requests[0].messages[1].content).toEqual([
        { type: "text", text: SessionCompaction.buildPrompt(false, false, true) },
      ])
    }),
)

/** The completed compaction a manual compaction of these stored messages leaves. */
const compactStored = (id: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const session = yield* insertSession(id)
    yield* storeMessages(id, messages)
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    const store = yield* SessionStore.Service
    const stored = (yield* store.context(id))[0]
    if (stored?.type !== "compaction" || stored.status !== "completed") return yield* Effect.die("compaction missing")
    return stored
  })

it.effect("a long run without user messages keeps only the newest messages within keep", () =>
  Effect.gen(function* () {
    requests = []
    // An earlier request, then one request followed by 60 tool steps of about 330 estimated tokens each with a synthetic note after every fifth:
    // about 20k tokens since the only user message, past the 15k allowance.
    const steps = Array.from({ length: 60 }, (_, index) => [
      Schema.decodeUnknownSync(SessionMessage.Assistant)({
        id: SessionMessage.ID.create(),
        type: "assistant",
        agent: Agent.defaultID,
        model: { id: "summary-model", providerID: "test" },
        content: [
          {
            type: "tool",
            id: `call_${index}`,
            name: "read",
            state: { status: "completed", input: { index }, content: [{ type: "text", text: "x".repeat(1_250) }] },
            time: { created: 0 },
          },
        ],
        time: { created: 0, completed: 0 },
      }),
      ...(index % 5 === 4
        ? [
            SessionMessage.Synthetic.make({
              id: SessionMessage.ID.create(),
              type: "synthetic",
              text: `Step ${index} checked`,
              time: { created: DateTime.makeUnsafe(0) },
            }),
          ]
        : []),
    ])
    const messages = [textUser("Earlier question"), textUser("Run the migration"), ...steps.flat()]

    const stored = yield* compactStored(Session.ID.make("ses_compaction_long_run"), messages)
    const kept = messages.findIndex((message) => message.id === stored.metadata?.keepID)
    expect(kept).toBeGreaterThan(1)
    const recent = SessionRecentText.kept(stored)
    expect(Token.estimate(recent)).toBeLessThanOrEqual(15_000)
    expect(Token.estimate(recent)).toBeGreaterThan(14_000)
    expect(recent).not.toContain("Run the migration")
  }),
)

it.effect("compaction keeps no tail when the newest message alone exceeds keep", () =>
  Effect.gen(function* () {
    requests = []
    const stored = yield* compactStored(Session.ID.make("ses_compaction_oversized_latest"), [
      textUser("Earlier question"),
      textUser(`Latest ${"x".repeat(80_000)}`),
    ])
    expect(stored.metadata?.keepID).toBeUndefined()
    expect(SessionRecentText.kept(stored)).toBe("")
  }),
)

it.effect("compaction lowers the output limit when it sends a request it could not shrink", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_unshrinkable_compaction"))
    // A previous summary estimated at 250k tokens, past the 200k window; it always stays whole.
    const messages = [
      SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "x".repeat(1_000_000),
        time: { created: DateTime.makeUnsafe(0) },
      }),
      textUser("Next question"),
    ]

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.maxTokens).toBe(1_024)
  }),
)

it.effect("compaction keeps the output limit for a request that fits its target", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_fitting_compaction"))
    // About 160k estimated tokens, under the 170k target, leaving 40k of the 200k window.
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "x".repeat(640_000),
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.maxTokens).toBe(30_000)
  }),
)

it.effect("compaction hooks can supply the summary instead of the model", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const hooks = yield* PluginHooks.Service
    const store = yield* SessionStore.Service
    const sessionID = Session.ID.make("ses_hooked_compaction")
    const session = yield* insertSession(sessionID)
    const messages = [
      {
        id: SessionMessage.ID.create(),
        type: "user" as const,
        text: "Hooked compaction should see this conversation.",
        time: { created: DateTime.makeUnsafe(0) },
      },
    ]
    let contexts = 0
    yield* hooks.register("session", "context", () => Effect.sync(() => contexts++))
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.sessionID).toBe(sessionID)
        expect(event.agent).toBe(Agent.defaultID)
        expect(JSON.stringify(event.messages)).toContain("Hooked compaction should see this conversation.")
        event.result = { summary: "## Objective\n- hooked summary" }
      }),
    )

    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_hooked_compaction"))).toEqual({
      status: "completed",
    })

    expect(contexts).toBe(0)
    expect(requests).toEqual([])
    expect(yield* store.context(sessionID)).toMatchObject([
      { type: "compaction", reason: "manual", summary: "## Objective\n- hooked summary" },
    ])
    expect(
      yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie),
    ).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1) },
      { type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1) },
    ])
  }),
)

// The compaction agent's model never sees a window a hook supplies, so the window must replay on the session's model.
testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
      Agent.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      aiClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      compactionResolver,
    ],
  ),
).effect("a window supplied by a compaction hook replays on the session's model", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const hooks = yield* PluginHooks.Service
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        editor.update(Agent.ID.make("compaction"), (agent) => {
          agent.model = { providerID: Provider.ID.make("test"), id: Model.ID.make("compaction-model") }
        })
      }),
    )
    const sessionID = Session.ID.make("ses_hooked_window")
    const session = yield* insertSession(sessionID)
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        event.result = {
          summary: "hooked summary",
          native: { messages: [{ role: "user", content: [{ type: "text", text: "hooked window" }] }] },
        }
      }),
    )

    const messages = [textUser("old conversation")]
    yield* storeMessages(sessionID, messages)
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })

    expect(requests).toEqual([])
    const history = yield* SessionHistory.load(db, sessionID, resolved.ref)
    const sent = JSON.stringify(toLLMMessages(history, resolved.ref))
    expect(sent).toContain("hooked window")
    expect(sent).not.toContain("old conversation")
  }),
)

it.effect("native compaction fails without a model call on a route that cannot compact", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_native_unsupported"))
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Compact this natively.",
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]
    expect(
      yield* compaction.compact({
        reason: "manual",
        context: { ...loaded(session, messages), model: { ...resolved, compaction: { type: "native" } } },
        inputID: SessionMessage.ID.create(),
      }),
    ).toEqual({
      status: "failed",
      error: {
        type: "provider.unsupported-operation",
        message: "Native compaction is not supported for test/chat-completions",
      },
    })
    expect(requests).toHaveLength(0)
  }),
)

it.effect("forked session compaction reuses the fork root prompt cache key", () =>
  Effect.gen(function* () {
    requests = []
    const sessionID = Session.ID.make("ses_fork_compaction")
    const rootID = Session.ID.make("ses_fork_compaction_root")
    const session = yield* insertSession(sessionID, {
      fork_session_id: rootID,
      fork_boundary: { type: "before", messageID: SessionMessage.ID.create() },
    })
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Summarize the forked conversation.",
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]
    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_fork_compaction"))).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]?.affinity).toBe(rootID)
  }),
)

const measured = (text: string, input: number, created = 0) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "test" },
    content: [{ type: "text", text }],
    tokens: { input, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, completed: created + 1 },
  })

/**
 * A 200k window compacts at 170k. The first response measured 80k, so a background summary starts half that room,
 * 45k, before the threshold, at 125k. `near` ends past that point; `due` continues it past the threshold.
 */
const precomputeHistory = () => {
  const near = [textUser("First question"), measured("First answer", 80_000), textUser("Second question")]
  const anchor = measured("Second answer", 156_000)
  const due = [...near, anchor, textUser("Third question"), measured("Third answer", 182_000)]
  return { near: [...near, anchor], due, anchor }
}

const routedConfig = Config.testLayer([
  Option.getOrThrow(
    Config.parseInline(
      JSON.stringify({
        compaction: { action_memory: { precompute: true }, summary: { model: "test/compaction-model" } },
      }),
    ),
  ),
])
const routedLayer = (flags: string) =>
  testEffect(buildLayer(routedConfig, true).pipe(Layer.provide(Layer.succeed(Flag.Overrides, flags))))
const routed = routedLayer("cache_aware_compaction")
const routing = Effect.gen(function* () {
  requests = []
  const compaction = yield* SessionCompaction.Service
  yield* compaction.transform((editor) =>
    editor.configure({
      summary: { model: { providerID: Provider.ID.make("test"), model: Model.ID.make("compaction-model") } },
    }),
  )
  return compaction
})

routedLayer("-cache_aware_compaction").effect("cache routing off keeps the configured writer on a warm prompt", () =>
  Effect.gen(function* () {
    yield* routing
    const session = yield* insertSession(Session.ID.create())
    yield* compactManually(session, [textUser("Old question"), cachedTurn()])
    expect(requests.map((request) => request.model.id)).toEqual([alternate.id])
  }),
)

routed.effect("cache routing requires a measured hit or write for the same agent, provider, model and variant", () =>
  Effect.gen(function* () {
    yield* routing
    const summarize = Effect.fnUntraced(function* (last: SessionMessage.Assistant) {
      const session = yield* insertSession(Session.ID.create())
      const messages = [textUser("Old question"), last]
      expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
      return requests.at(-1)?.model.id
    })
    const warm = cachedTurn()
    expect(yield* summarize(warm)).toBe(model.id)
    expect(yield* summarize({ ...warm, tokens: { ...warm.tokens, cache: { read: 0, write: 1000 } } })).toBe(model.id)
    expect(yield* summarize(measured("No cache", 200))).toBe(alternate.id)
    expect(yield* summarize({ ...warm, agent: Agent.ID.make("other") })).toBe(alternate.id)
    expect(yield* summarize({ ...warm, model: { ...warm.model, providerID: Provider.ID.make("other") } })).toBe(
      alternate.id,
    )
    expect(yield* summarize({ ...warm, model: { ...warm.model, id: Model.ID.make("other") } })).toBe(alternate.id)
    expect(yield* summarize({ ...warm, model: { ...warm.model, variant: Model.VariantID.make("low") } })).toBe(
      alternate.id,
    )
    yield* TestClock.adjust("299999 millis")
    expect(yield* summarize(warm)).toBe(model.id)
    yield* TestClock.adjust("1 millis")
    expect(yield* summarize(warm)).toBe(alternate.id)
  }),
)

routed.effect("cache routing uses only a successful warming extension for the same session, agent and variant", () =>
  Effect.gen(function* () {
    yield* routing
    const state = yield* WarmingState.Service
    yield* TestClock.adjust("6 minutes")
    const window: WarmingState.Window = {
      providerID: resolved.ref.providerID,
      modelID: resolved.ref.id,
      status: "waiting",
      attempts: 1,
      maxAttempts: null,
      ttlMs: 300_000,
      ttlKnown: true,
      intervalMs: 240_000,
      activity: "requests",
      until: 900_000,
      cacheUntil: 540_000,
      nextAt: 480_000,
    }
    const run = Effect.fnUntraced(function* (options: Partial<WarmingState.Window>, variant?: string) {
      const session = yield* insertSession(Session.ID.create())
      state.set(session.id, {
        location: session.location,
        duration: 900_000,
        owner: Symbol(),
        agent: Agent.defaultID,
        variant,
        window: { ...window, ...options },
      })
      yield* compactManually(session, [textUser("Check the output"), cachedTurn()])
      return requests.at(-1)?.model.id
    })
    expect(yield* run({})).toBe(model.id)
    expect(yield* run({ status: "miss" })).toBe(alternate.id)
    expect(yield* run({ attempts: 0 })).toBe(alternate.id)
    expect(yield* run({}, "high")).toBe(alternate.id)
    expect(yield* run({ cacheUntil: 360_000 })).toBe(alternate.id)
  }),
)

routed.effect("cache routing preserves the actual background writer across expiry and never generates twice", () =>
  Effect.gen(function* () {
    const compaction = yield* routing
    const session = yield* insertSession(Session.ID.create())
    const history = precomputeHistory()
    const anchor = { ...history.anchor, tokens: { ...cachedTurn().tokens, input: 135_000 } }
    const messages = [...history.near.slice(0, -1), anchor]
    const input = loaded(session, messages)
    const context = { ...input, model: { ...input.model, cache: { ttl: "1m" as const } } }
    yield* compaction.precompute(Effect.succeed(context))
    yield* TestClock.adjust("1 minute")
    const due = [...messages, ...history.due.slice(history.near.length)]
    expect(yield* compaction.compact({ reason: "auto", context: { ...context, messages: due } })).toEqual({
      status: "completed",
    })
    expect(requests.map((r) => r.model.id)).toEqual([model.id])
    const store = yield* SessionStore.Service
    expect((yield* store.context(session.id))[0]).toMatchObject({ type: "compaction", model: resolved.ref })
    const next = yield* insertSession(Session.ID.create())
    const expired = { ...context, session: next }
    yield* compaction.precompute(Effect.succeed(expired))
    yield* compaction.compact({ reason: "auto", context: { ...expired, messages: due } })
    expect(requests.map((r) => r.model.id)).toEqual([model.id, alternate.id])
    expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain("Third question")
  }),
)

routedLayer("action_memory,hcm_v2,cache_aware_compaction").effect(
  "cache routing replays the prefix for warm action drafts and sends only sources to the cold writer",
  () =>
    Effect.gen(function* () {
      const folds = yield* SessionFolds.Service
      const draft = Effect.fnUntraced(function* () {
        requests = []
        const session = yield* insertSession(Session.ID.create())
        const messages = [
          textUser("Fix movement"),
          movementAction(),
          textUser("one"),
          textUser("unrelated tail"),
          textUser("three"),
          cachedTurn(),
        ]
        yield* storeMessages(session.id, messages)
        yield* folds.prepareDraft(Effect.succeed(loaded(session, messages)))
        expect(requests).toHaveLength(1)
        return requests[0]!
      })
      const warm = yield* draft()
      expect(warm.model.id).toBe(model.id)
      expect(JSON.stringify(warm.messages)).toContain("unrelated tail")
      yield* TestClock.adjust("5 minutes")
      const cold = yield* draft()
      expect(cold.model.id).toBe(alternate.id)
      expect(JSON.stringify(cold.messages)).toContain("exact final line")
      expect(JSON.stringify(cold.messages)).not.toContain("unrelated tail")
    }),
)

const summaryWindow = resolved.limit.context
const summaryBuffer = summaryWindow / 8
const summaryCeiling = summaryWindow - summaryBuffer
const summaryInput = summaryCeiling * 0.9 // Past precompute's trigger, below the compaction ceiling.
const tokenText = (tokens: number) => "text".repeat(Math.ceil(tokens / Token.estimate("text")))
const oldReasoning = (input = summaryInput) => ({
  ...measured("Earlier answer", input),
  content: [{ type: "reasoning" as const, text: tokenText(summaryWindow * 3) }],
})
const summaryFixture = Effect.fnUntraced(function* (messages: readonly SessionMessage.Info[]) {
  requests = []
  const context = {
    ...loaded(yield* insertSession(Session.ID.create()), messages),
    tools: {
      definitions: [ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } })],
      execute: () => Effect.die("Compaction must not execute tools"),
    },
  }
  const compaction = yield* SessionCompaction.Service
  yield* compaction.transform((editor) => editor.configure({ buffer: summaryBuffer }))
  return {
    context,
    compaction,
    run: (input = context) =>
      compaction.compact({ reason: "manual", context: input, inputID: SessionMessage.ID.create() }),
  }
})

for (const background of [false, true]) {
  it.effect(`summary cache prefix uses measured input with old reasoning (background=${background})`, () =>
    Effect.gen(function* () {
      const messages = [
        textUser("Earlier question"),
        // The cycle starts low, so the latest response is past the point where a background summary starts.
        oldReasoning(summaryInput / 4),
        textUser("Latest question"),
        measured("Latest answer", summaryInput),
      ]
      const fixture = yield* summaryFixture(messages)
      const builder = yield* SessionModelRequest.Service
      const normal = yield* builder.primary({
        ...fixture.context,
        agent: fixture.context.agent.id,
        ...SessionModelRequest.baseTranscript({
          ...fixture.context,
          agent: fixture.context.agent.info,
          messages: background ? messages.slice(0, -1) : messages,
        }),
      })
      if (background) yield* fixture.compaction.precompute(Effect.succeed(fixture.context))
      expect(yield* fixture.run()).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({
        system: normal.request.system,
        tools: normal.request.tools,
        messages: [...normal.request.messages, Message.user(SessionCompaction.buildPrompt(false, false, true))],
        maxTokens: summaryBuffer,
      })
    }),
  )
}

it.effect("summary cache prefix still flattens genuinely oversized measured input", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([
      textUser(tokenText(summaryCeiling)),
      measured("Latest answer", summaryWindow + summaryBuffer),
    ])
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].tools).toEqual([])
    expect(requests[0].messages).toHaveLength(2)
    expect(JSON.stringify(requests[0].messages[0])).toContain("characters omitted")
  }),
)

it.effect("summary measured recovery shrinks from the rejected measured size", () =>
  Effect.gen(function* () {
    const text = tokenText(summaryCeiling / 2)
    const fixture = yield* summaryFixture([
      textUser(text),
      oldReasoning(summaryCeiling / 2),
      textUser(text),
      measured("Latest answer", summaryCeiling),
    ])
    // Reject until the original exchange is actually shortened, without duplicating a token estimator in the mock.
    reject = (request) =>
      request.messages.some((message) =>
        message.content.some((part) => part.type === "text" && part.text.includes(text)),
      )
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        reject = undefined
      }),
    )
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    // The retained exchange fits the 85% and 70% targets; 50% of the measured input forces truncation.
    expect(requests).toHaveLength(4)
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("characters omitted")
  }),
)

it.effect("summary cache prefix survives hooks that shape every request alike", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([
      textUser("Earlier question"),
      oldReasoning(),
      textUser("Latest question"),
      measured("Latest answer", summaryInput),
    ])
    // Built-in tool plugins register one hook for both normal and compaction requests.
    const hooks = yield* PluginHooks.Service
    const describe = (event: { tools: Record<string, { description: string }> }) =>
      Effect.sync(() => {
        if (event.tools.read) event.tools.read.description = "Read files from the project"
      })
    yield* hooks.register("session", "context", describe)
    yield* hooks.register("session", "compaction", describe)
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].tools.map((tool) => tool.description)).toEqual(["Read files from the project"])
  }),
)

it.effect("summary resends as text when a hook makes the request larger than the measured count", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([
      textUser("Earlier question"),
      oldReasoning(),
      textUser("Latest question"),
      measured("Latest answer", summaryInput),
    ])
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        event.system.push({ type: "text", text: "Plugin guidance" })
      }),
    )
    // The provider rejects the unchanged request, which the measured count said would fit.
    reject = (request) => request.tools.length > 0
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        reject = undefined
      }),
    )
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(2)
    expect(requests[0].tools).toEqual(fixture.context.tools.definitions)
    expect(requests[1].tools).toEqual([])
  }),
)

it.effect("summary measured recovery reuses usage only for the matching agent", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([textUser("Earlier question"), oldReasoning()])
    const agent = Agent.ID.make("other")
    const context = {
      ...fixture.context,
      agent: {
        id: agent,
        info: { ...Agent.Info.default(agent), system: tokenText(summaryWindow - summaryBuffer / 5) },
      },
    }
    expect(yield* fixture.run(context)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].maxTokens).toBeLessThanOrEqual(summaryBuffer / 5)
    // Switching back restores the measured prefix; discarding usage for every agent is not sufficient.
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({
      tools: fixture.context.tools.definitions,
      messages: [
        ...toLLMMessages(fixture.context.messages, resolved.ref),
        Message.user(SessionCompaction.buildPrompt(false, false, true)),
      ],
      maxTokens: summaryBuffer,
    })
  }),
)

it.effect("rejects a held summary when a middle message changed but the first and kept IDs match", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.create())
    const history = precomputeHistory()
    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    const revised = history.due.map((message, i) =>
      i === 2 && message.type === "user" ? { ...message, text: "Corrected request" } : message,
    )
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, revised) })).toEqual({
      status: "completed",
    })
    const sent = JSON.stringify(requests.at(-1)?.messages)
    expect(sent).toContain("Corrected request")
    expect(sent).toContain("Third answer")
  }),
)

testEffect(draftLayer).effect("HCM changes live, invalidates held summaries and defers to one compaction owner", () =>
  Effect.gen(function* () {
    requests = []
    const config = yield* Config.Test
    const compaction = yield* SessionCompaction.Service
    const store = yield* SessionStore.Service
    const folds = yield* SessionFolds.Service
    const session = yield* insertSession(Session.ID.create())
    const history = precomputeHistory()
    yield* storeMessages(session.id, history.due)
    const project = folds.project(session.id, [toolAction("echo", {}, "FAIL example")], "replay")
    expect((yield* project).hcm).toBeUndefined()
    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    yield* config.setEntries([draftSettings({ hcm_v2: true })])
    expect((yield* project).hcm).toBeDefined()
    const context = { ...loaded(session, history.due), model: { ...resolved, compaction: { type: "native" as const } } }
    expect(yield* compaction.compact({ reason: "auto", context })).toEqual({ status: "completed" })
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("Third answer")
    const messages = yield* store.context(session.id)
    expect(Hcm.prior(messages, session.id)?.requests).toHaveLength(3)
    const replay = folds.project(session.id, messages, "replay")
    expect(JSON.stringify(toLLMMessages((yield* replay).messages, resolved.ref))).toContain("Work handoff")
    yield* config.setEntries([draftSettings({ hcm_v2: false })])
    expect(JSON.stringify(toLLMMessages((yield* replay).messages, resolved.ref))).not.toContain("Work handoff")
    expect((yield* project).hcm).toBeUndefined()
  }),
)

testEffect(draftLayer).effect("HCM rejects a checkpoint that cannot fit protected evidence in the session window", () =>
  Effect.gen(function* () {
    requests = []
    const config = yield* Config.Test
    yield* config.setEntries([draftSettings({ hcm_v2: true })])
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) => editor.configure({ keep: 0 }))
    const session = yield* insertSession(Session.ID.create())
    const history = precomputeHistory()
    const source = [textUser("Correction: " + tokenText(summaryWindow)), ...history.due]
    const context = { ...loaded(session, history.due), hcm: { messages: source, roots: [] } }
    expect(yield* compaction.compact({ reason: "auto", context })).toMatchObject({
      status: "failed",
      error: { type: "compaction.failed" },
    })
  }),
)

it.effect("background summaries stay off when disabled", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) => editor.configure({ background: false }))
    const session = yield* insertSession(Session.ID.make("ses_precompute_off"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Third answer")
  }),
)

it.effect("automatic compaction swaps in the background summary without another model call", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const store = yield* SessionStore.Service
    const compaction = yield* SessionCompaction.Service
    const sessionID = Session.ID.make("ses_precompute_swap")
    const session = yield* insertSession(sessionID)
    const history = precomputeHistory()
    yield* storeMessages(sessionID, history.due)

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })

    // The one request summarized the prefix the latest response was generated from.
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Second question")
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
    expect(yield* store.context(sessionID)).toMatchObject([
      {
        type: "compaction",
        reason: "auto",
        summary: "## Objective\n- manual summary",
        metadata: {
          keepID: history.anchor.id,
          recent: "[Assistant]: Second answer\n\n[User]: Third question\n\n[Assistant]: Third answer",
        },
        tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
      },
    ])
    // The background call is billed once, when it finishes, and the compaction ends after it.
    const types = (yield* db
      .select({ type: EventTable.type })
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, sessionID))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)).map((row) => row.type)
    expect(types.at(-1)).toBe(Bus.versionedType(SessionEvent.Compaction.Ended.type, 1))
    expect(types.toSorted()).toEqual(
      [
        Bus.versionedType(SessionEvent.UsageRecorded.type, 1),
        Bus.versionedType(SessionEvent.Compaction.Started.type, 1),
        Bus.versionedType(SessionEvent.Compaction.Ended.type, 1),
      ].toSorted(),
    )
  }),
)

it.effect("automatic compaction waits for a background summary still being written", () =>
  Effect.gen(function* () {
    requests = []
    const release = yield* Deferred.make<void>()
    beforeResponse = Deferred.await(release)
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_join"))
    const history = precomputeHistory()
    const started = yield* bus
      .subscribe(SessionEvent.Compaction.Started)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild({ startImmediately: true }))

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    const compacting = yield* compaction
      .compact({ reason: "auto", context: loaded(session, history.due) })
      .pipe(Effect.forkChild({ startImmediately: true }))

    // The compaction shows as running while the summary it waits for is still being written.
    expect(yield* Fiber.join(started)).toHaveLength(1)
    expect(compacting.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(release, undefined)

    expect(yield* Fiber.join(compacting)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

it.effect("traces the background summary and the wait for it", () =>
  Effect.gen(function* () {
    requests = []
    const spans: Tracer.NativeSpan[] = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    const release = yield* Deferred.make<void>()
    beforeResponse = Deferred.await(release)
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_traced"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near))).pipe(Effect.withTracer(tracer))
    const compacting = yield* compaction
      .compact({ reason: "auto", context: loaded(session, history.due) })
      .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }))
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(compacting)).toEqual({ status: "completed" })

    const background = spans.find((span) => span.name === "SessionCompaction.background")
    expect(background?.attributes.get("session.id")).toBe(session.id)
    expect(background?.attributes.get("compaction.keep_id")).toBe(history.anchor.id)
    expect(background?.status._tag).toBe("Ended")
    const compact = spans.find((span) => span.name === "SessionCompaction.compact")
    expect(compact?.attributes.get("compaction.background.pending")).toBe(true)
    expect(compact?.attributes.get("compaction.background.failed")).toBe(false)
    expect(typeof compact?.attributes.get("compaction.background.wait_ms")).toBe("number")
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

it.effect("a model switch waits for the new model's first response before summarizing in the background", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_switch"))
    const history = precomputeHistory()
    const switched = (messages: readonly SessionMessage.Info[]) => ({
      ...loaded(session, messages),
      model: { ...resolved, ref: { ...resolved.ref, id: Model.ID.make("other") } },
    })

    // The latest response came from the previous model, so the new one has no cached prefix to summarize from.
    yield* compaction.precompute(Effect.succeed(switched(history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: switched(history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Third answer")
  }),
)

it.effect("a background summary that fell too far behind is replaced from a newer response", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_behind"))
    const history = precomputeHistory()
    // About 75k tokens arrived after the summarized prefix, past the 68k (40% of the 170k budget) that may stay
    // verbatim beside it.
    const behind = [...history.near, textUser("x".repeat(300_000)), measured("Burst handled", 160_000)]

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    yield* compaction.precompute(Effect.succeed(loaded(session, behind)))
    const due = [...behind, textUser("Next question"), measured("Next answer", 182_000)]
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, due) })).toEqual({
      status: "completed",
    })

    // Compaction swapped in the newer summary, which ends before the latest response, instead of writing one.
    const summarized = JSON.stringify(requests.at(-1)?.messages)
    expect(summarized).toContain("x".repeat(1_000))
    expect(summarized).not.toContain("Burst handled")
  }),
)

it.effect("a failed background summary is retried from a newer response, then left until compaction", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_failed"))
    const history = precomputeHistory()
    const later = [...history.near, textUser("Third question"), measured("Third answer", 160_000)]
    const latest = [...later, textUser("Fourth question"), measured("Fourth answer", 165_000)]
    const precomputeFailing = (messages: readonly SessionMessage.Info[]) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        beforeResponse = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.die("provider down")))
        yield* compaction.precompute(Effect.succeed(loaded(session, messages)))
        yield* Deferred.await(reached)
        yield* Effect.yieldNow
      })

    yield* precomputeFailing(history.near)
    expect(requests).toHaveLength(1)
    // The same response would send the same request again.
    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(requests).toHaveLength(1)

    yield* precomputeFailing(later)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1].messages)).toContain("Second answer")

    // Two failures in a row stop background summaries until the next compaction.
    yield* compaction.precompute(Effect.succeed(loaded(session, latest)))
    expect(requests).toHaveLength(2)
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

it.effect("compaction summarizes as usual when the background summary no longer fits the conversation", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_stale"))
    const history = precomputeHistory()
    // About 75k tokens arrived after the summarized prefix, past the 68k that may stay verbatim beside it.
    const burst = [...history.near, textUser("x".repeat(300_000)), measured("Burst handled", 182_000)]

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, burst) })).toEqual({
      status: "completed",
    })
    // The background summary is stopped; the summary that is kept covers the whole conversation.
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("Burst handled")
  }),
)

// The summary is plain text, so it still serves after a model switch, and after the compaction agent's own model
// stands in for the session's.
it.effect("a background summary is swapped in for a different model", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_other_model"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    const switched = {
      ...loaded(session, history.due),
      model: { ...resolved, ref: { ...resolved.ref, id: Model.ID.make("other") } },
    }
    expect(yield* compaction.compact({ reason: "auto", context: switched })).toEqual({ status: "completed" })

    // The one request ended before the response the summary started from.
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
  }),
)

it.effect("an overflow compaction swaps in the background summary", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_overflow"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "overflow", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })

    // The one request ended before the response the summary started from.
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
  }),
)

it.effect("a background summary starts when the latest response already passed the threshold", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_past"))
    const history = precomputeHistory()

    // The turn ended past the threshold; the summary is written while the session is idle.
    yield* compaction.precompute(Effect.succeed(loaded(session, history.due)))
    const next = [...history.due, textUser("Fourth question")]
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, next) })).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Third question")
    expect(summarized).not.toContain("Third answer")
  }),
)

it.effect("a background summary keeps a tail longer than twice keep while it stays under 40% of the budget", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_long_tail"))
    const history = precomputeHistory()
    // About 35k tokens arrived after the summarized prefix: more than twice keep, less than 68k.
    const burst = [...history.near, textUser("x".repeat(140_000)), measured("Burst handled", 160_000)]
    const due = [...burst, textUser("Next question"), measured("Next answer", 182_000)]

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    yield* compaction.precompute(Effect.succeed(loaded(session, burst)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, due) })).toEqual({
      status: "completed",
    })

    // The first summary was kept and swapped in: one request, ending before the response it was started from.
    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Second question")
    expect(summarized).not.toContain("Second answer")
  }),
)

it.effect("a background summary starts a fixed lead before the threshold, not at a share of it", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_lead"))
    // A 1M window compacts at 850k, so a background summary starts 60k before that, at 790k.
    const large = (messages: readonly SessionMessage.Info[]) => ({
      ...loaded(session, messages),
      model: { ...resolved, limit: { context: 1_000_000, output: 128_000 } },
    })
    const early = [textUser("First question"), measured("First answer", 100_000), textUser("Second question")]
    const before = [...early, measured("Second answer", 760_000)]
    const within = [...before, textUser("Third question"), measured("Third answer", 800_000)]
    const due = [...within, textUser("Fourth question"), measured("Fourth answer", 860_000)]

    // 760k is past 85% of the threshold, but still more than the lead away from it.
    yield* compaction.precompute(Effect.succeed(large(before)))
    yield* compaction.precompute(Effect.succeed(large(within)))
    expect(yield* compaction.compact({ reason: "auto", context: large(due) })).toEqual({ status: "completed" })

    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Third question")
    expect(summarized).not.toContain("Third answer")
  }),
)

it.effect("a background summary starts on a window whose threshold is under 64k", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_small"))
    // A 64k window compacts at 48k. The first response measured 20k, so half that room, 14k, sets the start at 34k.
    const small = (messages: readonly SessionMessage.Info[]) => ({
      ...loaded(session, messages),
      model: { ...resolved, limit: { context: 64_000, output: 16_000 } },
    })
    const early = [textUser("First question"), measured("First answer", 20_000), textUser("Second question")]
    const before = [...early, measured("Second answer", 30_000)]
    const within = [...before, textUser("Third question"), measured("Third answer", 40_000)]
    const due = [...within, textUser("Fourth question"), measured("Fourth answer", 50_000)]

    yield* compaction.precompute(Effect.succeed(small(before)))
    yield* compaction.precompute(Effect.succeed(small(within)))
    expect(yield* compaction.compact({ reason: "auto", context: small(due) })).toEqual({ status: "completed" })

    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Third question")
    expect(summarized).not.toContain("Third answer")
  }),
)

it.effect("a background summary waits for a response whose prompt is still cached", () =>
  Effect.gen(function* () {
    const compaction = yield* SessionCompaction.Service
    const history = precomputeHistory()
    const later = (created: number) => [
      ...history.near,
      textUser("Third question"),
      measured("Third answer", 160_000, created),
    ]
    const summarizedAfterBreak = (sessionID: string, ttl?: "1h") =>
      Effect.gen(function* () {
        requests = []
        const session = yield* insertSession(Session.ID.make(sessionID))
        const context = (messages: readonly SessionMessage.Info[]) => ({
          ...loaded(session, messages),
          model: { ...resolved, ...(ttl ? { cache: { ttl } } : {}) },
        })
        const now = DateTime.toEpochMillis(yield* DateTime.now)
        // The latest response was written ten minutes ago; then a new one arrives.
        yield* compaction.precompute(Effect.succeed(context(history.near)))
        const resumed = later(now)
        yield* compaction.precompute(Effect.succeed(context(resumed)))
        const due = [...resumed, textUser("Fourth question"), measured("Fourth answer", 182_000, now)]
        expect(yield* compaction.compact({ reason: "auto", context: context(due) })).toEqual({ status: "completed" })
        expect(requests).toHaveLength(1)
        return JSON.stringify(requests[0].messages)
      })

    yield* TestClock.adjust("10 minutes")
    // Past the default five-minute cache, the summary starts from the next response instead.
    expect(yield* summarizedAfterBreak("ses_precompute_cold")).toContain("Third question")
    // A model that keeps its cache for an hour summarizes the older response right away.
    expect(yield* summarizedAfterBreak("ses_precompute_hour", "1h")).not.toContain("Third question")
  }),
)

test("compaction prompt mentions subagents only under the compaction_jobs flag", () => {
  expect(SessionCompaction.buildPrompt(true, false, true)).toContain("<subagents>")
  expect(SessionCompaction.buildPrompt(true)).not.toContain("<subagents>")
})

/** A direct child of `parentID`; a `time_busy` with no later `time_idle` marks it running. */
const child = (
  parentID: Session.ID,
  id: string,
  updated: number,
  overrides?: Partial<typeof SessionTable.$inferInsert>,
) =>
  insertSession(Session.ID.make(id), {
    parent_id: parentID,
    agent: Agent.ID.make("explore"),
    title: id,
    time_updated: updated,
    ...overrides,
  })

const subagentsOf = (sessionID: Session.ID) =>
  SessionStore.Service.use((store) => store.context(sessionID)).pipe(
    Effect.map(([checkpoint]) => checkpoint?.metadata?.subagents),
  )

/** Keeps a background shell job running in `sessionID` until the test ends. */
const runningShell = (sessionID: Session.ID, shellID: string, command = `run ${shellID}`) =>
  runningJob(shellID, { kind: "shell", sessionID, shellID, command })

/** Keeps a background subagent job for `childSessionID` running until the test ends. */
const runningSubagent = (parentSessionID: Session.ID, childSessionID: Session.ID) =>
  runningJob(childSessionID, {
    kind: "subagent",
    parentSessionID,
    childSessionID,
    agent: "explore",
    description: "Run",
  })

const runningJob = (id: string, recovery: Job.Recovery) =>
  Effect.gen(function* () {
    const jobs = yield* Job.Service
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* jobs.start({
      id,
      type: recovery.kind,
      background: true,
      recovery,
      run: Deferred.await(release).pipe(Effect.as("")),
    })
  })

testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "-compaction_jobs")))).effect(
  "compaction lists no subagents while the compaction_jobs flag is off",
  () =>
    Effect.gen(function* () {
      const parent = yield* insertSession(Session.ID.make("ses_subagents_off"))
      yield* child(parent.id, "ses_subagents_off_child", 100)
      const messages = [textUser("Question")]
      yield* storeMessages(parent.id, messages)
      expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
      expect(yield* subagentsOf(parent.id)).toBeUndefined()
    }),
)

flagged.effect("compaction lists running children first, then the newest idle direct children", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents"))
    yield* child(parent.id, "ses_sub_running", 1, { time_busy: 1 })
    const idle = Array.from(
      { length: SessionCompactionSubagents.MAX_IDLE + 1 },
      (_, index) => `ses_sub_idle_${index + 10}`,
    )
    yield* Effect.forEach(idle, (id, index) => child(parent.id, id, 10 + index))
    yield* child(parent.id, "ses_sub_archived", 100, { time_archived: 100 })
    yield* child(Session.ID.make("ses_sub_idle_10"), "ses_sub_grandchild", 100)
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })

    expect(yield* subagentsOf(parent.id)).toMatchObject([
      { id: "ses_sub_running", status: "running" },
      ...idle
        .slice(1)
        .toReversed()
        .map((id) => ({ id, status: "idle" })),
    ])
  }),
)

flagged.effect("compaction lists at most MAX subagents, even when more are running", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_cap"))
    yield* Effect.forEach(Array.from({ length: SessionCompactionSubagents.MAX + 1 }), (_, index) =>
      child(parent.id, `ses_sub_cap_${index}`, index, { time_busy: index }),
    )
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toHaveLength(SessionCompactionSubagents.MAX)
  }),
)

flagged.effect(
  "compaction lists the session's own running background jobs, and counts a subagent with its own as running",
  () =>
    Effect.gen(function* () {
      const parent = yield* insertSession(Session.ID.make("ses_background"))
      yield* child(parent.id, "ses_background_child", 100)
      yield* runningShell(parent.id, "sh_background_parent")
      yield* runningShell(Session.ID.make("ses_background_child"), "sh_background_child")
      const messages = [textUser("Question")]
      yield* storeMessages(parent.id, messages)
      expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
      const [checkpoint] = yield* SessionStore.Service.use((store) => store.context(parent.id))
      expect(checkpoint?.metadata?.background).toEqual([
        { kind: "shell", sessionID: parent.id, shellID: "sh_background_parent", command: "run sh_background_parent" },
      ])
      expect(checkpoint?.metadata?.subagents).toMatchObject([{ id: "ses_background_child", status: "running" }])
    }),
)

flagged.effect("compaction lists an automation run's child only while the parent continues it as a subagent", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_automation"))
    yield* child(parent.id, "ses_sub_real", 1)
    // Newer than the real subagent, so without the filter they would fill every idle slot.
    yield* Effect.forEach(Array.from({ length: SessionCompactionSubagents.MAX_IDLE }), (_, index) =>
      child(parent.id, `ses_aut_idle_${index}`, 10 + index),
    )
    yield* child(parent.id, "ses_aut_shell_1", 100)
    yield* runningShell(Session.ID.make("ses_aut_shell_1"), "sh_automation")
    yield* child(parent.id, "ses_aut_continued_1", 100)
    yield* runningSubagent(parent.id, Session.ID.make("ses_aut_continued_1"))
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toMatchObject([
      { id: "ses_aut_continued_1", status: "running" },
      { id: "ses_sub_real", status: "idle" },
    ])
  }),
)

flagged.effect("compaction lists a Code Mode agent() child only while the parent continues it as a subagent", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_codemode"))
    yield* child(parent.id, "ses_sub_real_cm", 1)
    const marker = (id: string) => ({ [CodeModeAgents.METADATA_KEY]: { childID: id, structured: false } })
    yield* Effect.forEach(Array.from({ length: SessionCompactionSubagents.MAX_IDLE }), (_, index) => {
      const id = `ses_cm_idle_${index}`
      return child(parent.id, id, 10 + index, { metadata: marker(id) })
    })
    yield* child(parent.id, "ses_cm_continued_1", 100, { metadata: marker("ses_cm_continued_1") })
    yield* runningSubagent(parent.id, Session.ID.make("ses_cm_continued_1"))
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toMatchObject([
      { id: "ses_cm_continued_1", status: "running" },
      { id: "ses_sub_real_cm", status: "idle" },
    ])
  }),
)

flagged.effect("compaction cuts a long background shell command", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_background_long"))
    yield* runningShell(parent.id, "sh_long", `python - <<'EOF'\n${"print(1)\n".repeat(500)}EOF`)
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    const [checkpoint] = yield* SessionStore.Service.use((store) => store.context(parent.id))
    // Whitespace collapses to single spaces, then the command is cut to MAX_COMMAND_CHARS with an ellipsis.
    const command = `python - <<'EOF'${" print(1)".repeat(20)} pr…`
    expect(Array.from(command)).toHaveLength(SessionCompactionBackground.MAX_COMMAND_CHARS)
    expect(checkpoint?.metadata?.background).toEqual([
      { kind: "shell", sessionID: parent.id, shellID: "sh_long", command },
    ])
  }),
)

flagged.effect("a swapped-in background summary lists subagents started after it was written", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const parent = yield* insertSession(Session.ID.make("ses_subagents_precompute"))
    const history = precomputeHistory()
    yield* storeMessages(parent.id, history.due)
    yield* compaction.precompute(Effect.succeed(loaded(parent, history.near)))
    yield* child(parent.id, "ses_sub_late", 100)
    expect(yield* compaction.compact({ reason: "auto", context: loaded(parent, history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(yield* subagentsOf(parent.id)).toMatchObject([{ id: "ses_sub_late" }])
  }),
)

flagged.effect("a fork drops the subagents and background jobs its parent's checkpoint listed", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const parent = yield* insertSession(Session.ID.make("ses_subagents_fork_parent"))
    yield* child(parent.id, "ses_sub_fork_child", 100)
    yield* runningShell(parent.id, "sh_fork_parent")
    const messages = [textUser("Earlier question"), textUser("Kept question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    const [checkpoint] = yield* SessionStore.Service.use((store) => store.context(parent.id))
    expect(Object.keys(checkpoint?.metadata ?? {})).toEqual(expect.arrayContaining(["subagents", "background"]))

    const forkID = Session.ID.make("ses_subagents_fork")
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: forkID,
      parentID: parent.id,
      boundary: { type: "through", messageID: checkpoint.id },
    })
    const [forked] = yield* SessionStore.Service.use((store) => store.context(forkID))
    expect(forked).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })
    expect(forked?.metadata).not.toHaveProperty("subagents")
    expect(forked?.metadata).not.toHaveProperty("background")
  }),
)
