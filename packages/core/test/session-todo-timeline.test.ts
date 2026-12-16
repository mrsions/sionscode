import { expect, test } from "bun:test"
import { SessionMessage } from "@opencode/core/session/message"
import { TodoTimeline } from "@opencode/core/session/todo-timeline"
import type { TodoTool } from "@opencode/core/tool/plugin/todo"

const id = (name: string) => SessionMessage.ID.make(`msg_${name}`)
const user = (text: string) => ({ type: "user", id: id(text), text }) as const
const tool = (name: string, status: SessionMessage.ToolState["status"] = "completed", input?: unknown) =>
  ({ type: "tool", name, state: { status, input } }) as const
const plan = (...todos: TodoTool.Info[]) => tool("todowrite", "completed", { todos })
const todo = (content: string, status: TodoTool.Info["status"] = "in_progress") => ({ content, status })

function assistant(name: string, ...content: Extract<TodoTimeline.Message, { type: "assistant" }>["content"]) {
  return { type: "assistant", id: id(name), content } as const
}

test("requests own unplanned actions and reports without inheriting a previous active task", () => {
  const { rows, plan: latest } = TodoTimeline.build([
    user("fix"),
    assistant("read", tool("read")),
    assistant("start", plan(todo("repair"))),
    assistant("edit", tool("edit")),
    user("explain"),
    { type: "system", id: id("notice") },
    assistant("answer", { type: "text" }),
    { type: "shell", id: id("check") },
  ])

  expect(rows.get(id("read"))?.task).toMatchObject({ source: id("fix"), status: "implicit" })
  expect(rows.get(id("edit"))?.protected).toBe(true)
  expect(rows.get(id("answer"))?.task).toMatchObject({ source: id("explain"), content: "explain", status: "implicit" })
  expect(rows.get(id("check"))?.task?.source).toBe(id("explain"))
  expect(latest?.id).toBe(id("start"))
})

test("mixed messages switch owners in part order and never count plan calls as evidence", () => {
  const { rows, plan: latest } = TodoTimeline.build([
    user("request"),
    assistant(
      "batch",
      tool("list"),
      plan(todo("A"), todo("B", "pending")),
      tool("read"),
      plan(todo("B"), todo("A", "completed")),
      tool("edit", "error"),
      { type: "reasoning" },
      { type: "text" },
    ),
    assistant("finish", plan(todo("A", "completed"), todo("B", "cancelled"))),
  ])

  const row = rows.get(id("batch"))
  expect(row?.task).toBeUndefined()
  expect(row?.protected).toBe(true)
  expect(latest?.items).toEqual([
    { id: `${id("batch")}:1:0`, source: id("batch"), content: "A", status: "completed" },
    { id: `${id("batch")}:1:1`, source: id("batch"), content: "B", status: "cancelled" },
  ])
  expect(rows.get(id("finish"))?.task).toBeUndefined()
})

test("only successful complete snapshots replace a plan, including the empty list", () => {
  const messages = [
    user("request"),
    assistant("start", plan(todo("A"))),
    assistant("attempt", tool("edit")),
    assistant(
      "invalid",
      tool("todowrite", "error", { todos: [todo("A", "completed")] }),
      tool("todowrite", "running", { todos: [] }),
      tool("todowrite", "streaming"),
      tool("todowrite", "completed", { todos: [todo("B"), null] }),
      tool("todowrite", "completed", { todos: [{ content: "A", status: "done" }] }),
      tool("read"),
    ),
  ]
  const before = TodoTimeline.build(messages)
  expect(before.plan?.id).toBe(id("start"))
  expect(before.rows.get(id("invalid"))?.task?.content).toBe("A")

  const after = TodoTimeline.build([...messages, assistant("clear", plan()), assistant("next", tool("read"))])
  expect(after.plan).toEqual({ id: id("clear"), items: [] })
  expect(after.rows.get(id("attempt"))?.task?.status).toBe("removed")
  expect(after.rows.get(id("attempt"))?.protected).toBe(false)
  expect(after.rows.get(id("next"))?.task?.source).toBe(id("request"))
  expect(before.rows.get(id("attempt"))?.task?.status).toBe("in_progress")
})

test("reopening a reordered task after a new prompt protects its original actions again", () => {
  const history = [
    user("request"),
    assistant("start", plan(todo("A"), todo("B", "pending"))),
    assistant("work", tool("edit")),
    assistant("switch", plan(todo("B"), todo("A", "completed"))),
    assistant("other", tool("read")),
    user("revisit"),
    assistant("before", tool("list")),
  ]
  const closed = TodoTimeline.build(history)
  expect(closed.rows.get(id("work"))?.protected).toBe(false)
  expect(closed.rows.get(id("work"))?.task?.status).toBe("completed")
  const resume = assistant("resume", plan(todo("B", "cancelled"), todo("A")), tool("edit"))
  const { rows, plan: latest } = TodoTimeline.build([...history, resume])
  expect(rows.get(id("before"))?.task?.source).toBe(id("revisit"))
  expect(rows.get(id("work"))?.task?.id).toBe(rows.get(resume.id)?.task?.id)
  expect(rows.get(id("work"))?.protected).toBe(true)
  expect(rows.get(id("other"))?.task?.status).toBe("cancelled")
  expect(rows.get(id("other"))?.protected).toBe(false)
  expect(latest?.id).toBe(resume.id)
  expect(latest?.items[1]?.source).toBe(id("start"))
  expect(TodoTimeline.build(history)).toEqual(closed)
})

test("duplicates keep separate identities through reorder and replacement never inherits evidence", () => {
  const { rows } = TodoTimeline.build([
    user("request"),
    assistant("start", plan(todo("test"), todo("build", "pending"), todo("test", "pending"))),
    assistant("one", tool("shell")),
    assistant("change", plan(todo("build", "pending"), todo("test", "completed"), todo("test"))),
    assistant("two", tool("shell")),
    assistant("rename", plan(todo("test suite"))),
    assistant("three", tool("shell")),
    assistant("restore", plan(todo("test"))),
    assistant("four", tool("shell")),
  ])

  const tasks = ["one", "two", "three", "four"].map((name) => rows.get(id(name))?.task)
  expect(new Set(tasks.map((task) => task?.id)).size).toBe(4)
  expect(tasks.map((task) => task?.status)).toEqual(["completed", "removed", "removed", "in_progress"])
  expect(tasks.map((task) => task?.source)).toEqual([id("start"), id("start"), id("rename"), id("restore")])
})

test("reordering or pruning identical labels keeps the surviving active task's history", () => {
  const { rows, plan: latest } = TodoTimeline.build([
    user("request"),
    assistant("start", plan(todo("check", "completed"), todo("check"))),
    assistant("first", tool("read")),
    assistant("reorder", plan(todo("check"), todo("check", "completed")), tool("edit")),
    assistant("back", plan(todo("check", "completed"), todo("check"))),
    assistant("prune", plan(todo("check")), tool("shell")),
  ])

  const active = latest?.items[0]
  expect(active?.source).toBe(id("start"))
  for (const name of ["first", "reorder", "prune"]) {
    expect(rows.get(id(name))?.task?.id).toBe(active?.id)
    expect(rows.get(id(name))?.protected).toBe(true)
  }
})

test("starting a pending duplicate does not reopen the completed check when the list shrinks", () => {
  for (const reversed of [false, true]) {
    const pending = todo("Check", "pending")
    const completed = todo("Check", "completed")
    const { rows } = TodoTimeline.build([
      user("request"),
      assistant("start", plan(todo("Check"), pending)),
      assistant("first", tool("shell")),
      assistant("close", plan(...(reversed ? [pending, completed] : [completed, pending]))),
      assistant("next", plan(todo("Check")), tool("shell")),
    ])
    expect(rows.get(id("first"))).toMatchObject({ protected: false, task: { status: "completed" } })
    expect(rows.get(id("next"))?.task).toMatchObject({ id: `${id("start")}:0:1`, status: "in_progress" })
  }
})

test("pending and parallel work falls back to the request until all possible owners close", () => {
  const messages = [
    user("request"),
    assistant("parallel", plan(todo("A"), todo("B"))),
    assistant("unsure", tool("edit")),
    assistant("pause", plan(todo("B", "pending"), todo("A", "completed"))),
    assistant("waiting", tool("read")),
  ]
  const { rows } = TodoTimeline.build(messages)
  for (const name of ["unsure", "waiting"]) {
    expect(rows.get(id(name))?.task?.source).toBe(id("request"))
    expect(rows.get(id(name))?.protected).toBe(true)
  }
  const done = TodoTimeline.build([
    ...messages,
    assistant("finish", plan(todo("B", "cancelled"), todo("A", "completed")), tool("list")),
  ])
  expect(done.rows.get(id("unsure"))?.protected).toBe(false)
  expect(done.rows.get(id("waiting"))?.protected).toBe(false)
  expect(done.rows.get(id("finish"))?.protected).toBe(true)
})
