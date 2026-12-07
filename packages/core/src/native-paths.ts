export * as NativePaths from "./native-paths.js"

import path from "node:path"
import { Effect, FileSystem, Schema } from "effect"
import { nativePath } from "@opencode/util/native-path"
import { openPath } from "@opencode/util/open"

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
      const target = input.reveal && info.type !== "Directory" ? path.dirname(input.path) : input.path
      yield* Effect.tryPromise({
        try: () => openPath(target),
        catch: (cause) => new OpenError({ message: cause instanceof Error ? cause.message : String(cause) }),
      })
    },
    Effect.timeout("6 seconds"),
    Effect.mapError((cause) => new OpenError({ message: cause.message })),
  )
})
