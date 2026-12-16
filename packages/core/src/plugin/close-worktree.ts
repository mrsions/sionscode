import { define } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Effect, Stream } from "effect"
import { Environment } from "../environment/index.js"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { Session } from "../session.js"
import { Worktree } from "../worktree.js"

export * as CloseWorktreePlugin from "./close-worktree.js"

export const Plugin = define({
  id: "sions.command.close-worktree",
  effect: Effect.fn(function* (ctx) {
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    if (!environment.local || location.workspaceID !== undefined) return
    const global = yield* Global.Service
    const flags = yield* Flag.Service
    const sessions = yield* Session.Service
    const worktrees = yield* Worktree.Service
    yield* flags.changes().pipe(
      Stream.filter((changed) => changed.has("close_worktree")),
      Stream.runForEach(() => ctx.command.reload()),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* ctx.command.transform((editor) => {
      if (!flags.current().close_worktree.enabled) return
      editor.add({
        name: "close-worktree",
        description: "변경분을 백업하고 현재 Git 워크트리를 제거한 뒤 세션을 보관합니다.",
        execute: Effect.fn("CloseWorktree.execute")(function* (input) {
          if (!(yield* flags.enabled("close_worktree")))
            return yield* Effect.fail(new Error("설정 → Labs에서 /close-worktree 명령이 꺼져 있습니다."))
          if (input.prompt.text.trim() || input.prompt.files?.length)
            return yield* Effect.fail(new Error("사용법: /close-worktree"))
          const session = yield* sessions.get(input.sessionID)
          if (
            session.location.directory !== location.directory ||
            session.location.workspaceID !== undefined ||
            (yield* sessions.active).has(input.sessionID)
          )
            return yield* Effect.fail(new Error("이 워크트리의 세션에서 진행 중인 작업이 끝난 뒤 실행하세요."))
          const { closeWorktree } = yield* Effect.promise(() => import("../worktree/close.js"))
          yield* Effect.tryPromise({
            try: () =>
              closeWorktree({ directory: session.location.directory, config: global.config, sessionID: session.id }),
            catch: (error) => error,
          })
          yield* sessions.archive(session.id)
          yield* worktrees.refresh({ projectID: session.projectID })
        }, Effect.uninterruptible),
      })
    })
  }),
})
