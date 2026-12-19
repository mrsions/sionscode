import { OpenCode, isConflictError } from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { Config } from "@opencode/core/config"
import { FlagResolve } from "@opencode/core/flag/resolve"
import { Global } from "@opencode/util/global"
import { Effect, Option } from "effect"
import path from "node:path"
import { readFile } from "node:fs/promises"
import { fileInfo } from "../../import/file-info"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { histories } from "../../import/transcript"
import { ServerConnection } from "../../services/server-connection"
import { errorMessage } from "../../util/error"
import { OPENCODE_CHANNEL } from "../../version"

export default Runtime.handler(
  Commands.commands.import,
  Effect.fn("cli.import")(function* (input) {
    const global = yield* Global.Service
    // Read global flag settings offline: starting a server here could initialize the database being imported into.
    const entries = yield* Effect.tryPromise(async () => {
      const documents = []
      const files = Global.configNames.map((name) => path.join(global.config, name))
      if (process.env.OPENCODE_CONFIG) files.push(path.resolve(process.env.OPENCODE_CONFIG))
      for (const file of files) {
        if (await fileInfo(file)) documents.push(...Option.toArray(Config.parseInline(await readFile(file, "utf8"))))
      }
      if (process.env.OPENCODE_CONFIG_CONTENT)
        documents.push(...Option.toArray(Config.parseInline(process.env.OPENCODE_CONFIG_CONTENT)))
      return documents
    })
    if (
      !FlagResolve.resolve({ entries, channel: OPENCODE_CHANNEL, overrides: process.env.OPENCODE_FLAGS }).profile_import
        .enabled
    )
      return yield* Effect.fail(
        new Error(
          "Enable “Import profiles and conversations” in Settings → Experimental → Server feature switches, or set OPENCODE_FLAGS=profile_import.",
        ),
      )

    const from = Option.getOrUndefined(input.from)
    const directory = Option.getOrUndefined(input.directory)
    const database = Option.getOrUndefined(input.database)
    const prefix = input.dryRun ? "Preview" : "Imported"
    if (input.source === "opencode" || input.source === "sions") {
      if (directory)
        return yield* Effect.fail(new Error("--directory applies only to Claude Code and Codex conversations"))
      if (input.source === "sions" && database)
        return yield* Effect.fail(new Error("--database applies only to OpenCode profiles"))
      const { importProfile, openCodeRoots } = yield* Effect.promise(() => import("../../import/profile"))
      if (!from) return yield* Effect.fail(new Error("Specify the source profile with --from <path>."))
      const source = input.source === "sions" ? { config: path.resolve(from) } : openCodeRoots(from)
      const result = yield* Effect.tryPromise({
        try: () => importProfile({ source, target: global, database, dryRun: input.dryRun }),
        catch: (cause) => new Error(errorMessage(cause)),
      })
      process.stdout.write(
        `${prefix}: ${result.files} files, ${result.existing} existing files kept; global config ${result.config ? "merged" : "unchanged"}.\n`,
      )
      if (result.database)
        process.stdout.write(
          result.database.fresh
            ? "Database: full OpenCode snapshot.\n"
            : `Database: ${result.database.added} new rows, ${result.database.existing} existing rows kept.\n`,
        )
      if (result.archive)
        process.stdout.write(`Additional tables (${result.database?.archived.join(", ")}): ${result.archive}\n`)
      for (const file of result.skipped) process.stderr.write(`Skipped linked or reserved path: ${file}\n`)
      return
    }

    if (database) return yield* Effect.fail(new Error("--database applies only to OpenCode profiles"))
    const source = input.source
    const home = source === "claude" ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME
    const root = path.resolve(from ?? home ?? path.join(global.home, source === "claude" ? ".claude" : ".codex"))
    const server = input.dryRun ? undefined : yield* ServerConnection.resolve()
    const client = server && OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
    yield* Effect.tryPromise({
      try: async () => {
        let sessions = 0
        let messages = 0
        let existing = 0
        let empty = 0
        for await (const { file, data } of histories(source, root, directory)) {
          if (!data) {
            empty++
            continue
          }
          if (client) {
            try {
              await client.experimental.session.import(data)
            } catch (cause) {
              if (isConflictError(cause) && cause.message === `Session already exists: ${data.info.id}`) {
                existing++
                continue
              }
              throw new Error(`Could not import ${file}: ${errorMessage(cause)}`)
            }
          }
          sessions++
          messages += data.messages.length
        }
        process.stdout.write(
          `${prefix}: ${sessions} sessions, ${messages} messages; ${existing} already imported, ${empty} empty transcripts.\n`,
        )
      },
      catch: (cause) => new Error(errorMessage(cause)),
    })
  }),
)
