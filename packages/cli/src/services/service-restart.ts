export * as ServiceRestart from "./service-restart"

import { Service } from "@opencode/client/effect/service"
import { Effect, FileSystem, Schema } from "effect"
import { spawn } from "node:child_process"
import { selfCommand } from "../util/process"
import { OPENCODE_VERSION } from "../version"

// The new CLI must outlive the service it stops. Launch the installed path again,
// never the retained Windows image or a different installation found on PATH.
export const afterUpdate = Effect.fn("cli.service.restartAfterUpdate")(function* (id: string, version: string) {
  const [command, ...args] = selfCommand()
  yield* Effect.logInfo("restarting service after update", { version })
  yield* Effect.tryPromise(
    () =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(command, [...args, "service", "restart"], {
          detached: true,
          windowsHide: true,
          stdio: "ignore",
          env: { ...process.env, SCODE_UPDATE_RESTART: `${id}:${version}` },
        })
        child.once("error", reject)
        child.once("exit", (code) => {
          if (code === 0) resolve()
          else reject(new Error(`Service restart exited with code ${code}`))
        })
        child.unref()
      }),
  )
})

// Do not stop a newer service or restart into a stale binary after an installer
// updated a different copy. Never pass the one-shot guard to the next service.
export const checkUpdate = Effect.fnUntraced(function* (file: string) {
  const expected = process.env.SCODE_UPDATE_RESTART
  if (!expected) return false
  delete process.env.SCODE_UPDATE_RESTART
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs
    .readFileString(file)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Service.Info))))
  if (!info.id || expected !== `${info.id}:${OPENCODE_VERSION}`)
    return yield* Effect.fail(new Error("Service or installed version changed before restart"))
  return true
})
