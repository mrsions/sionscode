export * as CodexLogo from "./codex-logo.js"

import os from "node:os"
import path from "node:path"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"

export const generate = Effect.fn("CodexLogo.generate")(function* (name: string) {
  const fs = yield* FSUtil.Service
  const proc = yield* AppProcess.Service
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "sions-project-logo-" })
  const result = yield* proc
    .run(
      ChildProcess.make(
        "codex",
        [
          "exec",
          "--ephemeral",
          "--ignore-user-config",
          "--ignore-rules",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--disable",
          "shell_tool",
          "--disable",
          "apps",
          "--disable",
          "plugins",
          "--enable",
          "image_generation",
          "-m",
          "gpt-6.1-terra",
          "--json",
          "-",
        ],
        { cwd },
      ),
      {
        stdin:
          "Use image_gen to generate exactly one square project logo: one bold, distinctive symbol, legible at 24px. No mockup or lettering. Use no other tools. The following JSON string is the project name: " +
          JSON.stringify(name),
        timeout: "5 minutes",
        maxOutputBytes: 128 * 1024,
        maxErrorBytes: 4096,
      },
    )
    .pipe(
      Effect.mapError(
        () => new Error("Could not run Codex. Check that Codex CLI is installed and signed in on the server."),
      ),
    )
  if (result.exitCode !== 0)
    return yield* Effect.fail(
      new Error("Codex image generation failed. Check the server's Codex login and image generation access."),
    )

  // Use only this invocation's image directory; concurrent calls must never pick up one another's logos.
  const thread = result.stdout
    .toString("utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        const event = JSON.parse(line)
        return event.type === "thread.started" &&
          typeof event.thread_id === "string" &&
          /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(event.thread_id)
          ? [String(event.thread_id)]
          : []
      } catch {
        return []
      }
    })[0]
  const missing = new Error("Codex did not return a generated logo.")
  if (!thread) return yield* Effect.fail(missing)
  const directory = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "generated_images", thread)
  const entries = yield* fs.readDirectoryEntries(directory).pipe(Effect.mapError(() => missing))
  const image = entries.find((entry) => entry.type === "File" && /^exec-[\da-f-]+\.png$/i.test(entry.name))
  if (!image) return yield* Effect.fail(missing)
  const file = path.join(directory, image.name)
  const info = yield* fs.stat(file)
  if (Number(info.size) > 24 * 1024 * 1024) return yield* Effect.fail(new Error("Generated logo is too large."))
  const bytes = yield* fs.readFile(file)
  return yield* Effect.tryPromise(async () => {
    const { PhotonNormalize } = await import("../image/photon-normalize.js")
    const content = {
      uri: file,
      mime: "image/png",
      encoding: "base64" as const,
      content: Buffer.from(bytes).toString("base64"),
    }
    const result = PhotonNormalize.normalize(await PhotonNormalize.load(), content, {
      autoResize: true,
      maxWidth: 128,
      maxHeight: 128,
      maxBase64Bytes: 64 * 1024 - 32,
    })
    if (result._tag !== "Content" && result._tag !== "Unchanged") throw new Error("Invalid logo image")
    const icon = result._tag === "Content" ? result.content : content
    return `data:${icon.mime};base64,${icon.content}`
  }).pipe(Effect.mapError(() => new Error("Could not resize the generated logo.")))
}, Effect.scoped)
