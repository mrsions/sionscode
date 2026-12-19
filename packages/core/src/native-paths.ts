export * as NativePaths from "./native-paths.js"

import path from "node:path"
import { Effect, FileSystem, Schema } from "effect"
import { nativePath } from "@opencode/util/native-path"
import { openFolder, openPath } from "@opencode/util/open"
import { collectStream } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { Environment } from "./environment/index.js"
import { typeFollowing } from "./environment/files.js"
import { Machines } from "./machine/machines.js"

export class OpenError extends Schema.TaggedError<OpenError>()("NativePaths.OpenError", {
  message: Schema.String,
}) {}

/** Opens on the server's OS. Callers select this server explicitly as the browser's local bridge. */
export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return Effect.fn("NativePaths.open")(
    function* (input: { path: string; reveal?: boolean }) {
      const parsed = nativePath(input.path)
      if (!parsed || parsed.windows !== (process.platform === "win32"))
        return yield* new OpenError({ message: "An absolute path on this computer is required." })
      if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
        return yield* new OpenError({
          message: "This server has no graphical desktop. Choose the server on your computer.",
        })
      const info = yield* fs
        .stat(input.path)
        .pipe(Effect.mapError((cause) => new OpenError({ message: cause.message })))
      yield* Effect.tryPromise({
        try: () => {
          if (info.type === "Directory") return openFolder(input.path)
          return input.reveal ? openFolder(path.dirname(input.path)) : openPath(input.path)
        },
        catch: (cause) => new OpenError({ message: cause instanceof Error ? cause.message : String(cause) }),
      })
    },
    Effect.timeout("6 seconds"),
    Effect.mapError((cause) => new OpenError({ message: cause.message })),
  )
})

/** Uses the selected worker's existing process channel; an unavailable worker never falls back to this server. */
export const makeRemote = Effect.gen(function* () {
  const machines = yield* Machines.Service

  return Effect.fn("NativePaths.openRemote")(
    function* (input: { machine: string; path: string; reveal?: boolean }) {
      if (!Schema.is(Machines.Name)(input.machine))
        return yield* new OpenError({ message: "Choose a named worker; omit machine to use the server itself." })
      const id = Environment.ID.make(input.machine)
      yield* machines.ready(id)
      const status = (yield* machines.list()).find((item) => item.id === id)?.status
      if (status?.type !== "online") return yield* new OpenError({ message: `Machine ${input.machine} is offline.` })
      const windows = status.os === "windows" || status.os === "win32"
      const mac = status.os === "macos" || status.os === "darwin"
      const parsed = nativePath(input.path)
      if (!parsed || parsed.windows !== windows)
        return yield* new OpenError({ message: "An absolute path on the selected machine is required." })
      if (!windows && !mac && status.os !== "linux")
        return yield* new OpenError({ message: `Native opening is not supported on ${status.os}.` })
      const environment = yield* machines.get(id)
      const kind = yield* typeFollowing(environment.files, input.path)
      const cwd = kind === "directory" ? input.path : environment.path.dirname(input.path)
      const target = input.reveal ? cwd : input.path
      // The path is data, never part of a shell program. The worker inherits its interactive desktop environment.
      const explorer = windows && (kind === "directory" || input.reveal)
      const command = explorer
        ? ChildProcess.make("explorer.exe", [path.win32.normalize(target)], { cwd, extendEnv: true })
        : windows
          ? ChildProcess.make(
              "powershell.exe",
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:OPENCODE_NATIVE_PATH",
              ],
              { cwd, env: { OPENCODE_NATIVE_PATH: target }, extendEnv: true },
            )
          : ChildProcess.make(mac ? "/usr/bin/open" : "xdg-open", [target], { cwd, extendEnv: true })
      const handle = yield* environment.spawner.spawn(command)
      const [, stderr, code] = yield* Effect.all(
        [collectStream(handle.stdout, 64 * 1024), collectStream(handle.stderr, 64 * 1024), handle.exitCode],
        { concurrency: "unbounded" },
      )
      // Explorer returns 1 when the desktop process takes over the request.
      if (code !== 0 && !(explorer && code === 1))
        return yield* new OpenError({
          message: new TextDecoder().decode(stderr.buffer).trim() || `The native opener exited with code ${code}.`,
        })
    },
    Effect.scoped,
    Effect.timeout("6 seconds"),
    Effect.mapError((cause) => new OpenError({ message: cause.message })),
  )
})
