/** Internal Node host operations for the CLI, not part of the general SDK surface. */
export * as CliNode from "./node"

import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Layer, Option } from "effect"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"

const fileInfo = (file: string) =>
  lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })

/** Read only global config files: neither project discovery nor a destination database may start here. */
export const profileImportEnabled = Effect.fn("CliNode.profileImportEnabled")(function* (input: {
  config: string
  channel: string
}) {
  const { Config } = yield* Effect.promise(() => import("@opencode/core/config"))
  const { FlagResolve } = yield* Effect.promise(() => import("@opencode/core/flag/resolve"))
  const entries = yield* Effect.tryPromise(async () => {
    const documents = []
    const files = Global.configNames.map((name) => path.join(input.config, name))
    if (process.env.OPENCODE_CONFIG) files.push(path.resolve(process.env.OPENCODE_CONFIG))
    for (const file of files) {
      if (await fileInfo(file)) documents.push(...Option.toArray(Config.parseInline(await readFile(file, "utf8"))))
    }
    if (process.env.OPENCODE_CONFIG_CONTENT)
      documents.push(...Option.toArray(Config.parseInline(process.env.OPENCODE_CONFIG_CONTENT)))
    return documents
  })
  return FlagResolve.resolve({ entries, channel: input.channel, overrides: process.env.OPENCODE_FLAGS }).profile_import
    .enabled
})

/** Migrate a staged copy only. The caller owns snapshotting, publication and the destination lock. */
export const prepareImportDatabase = Effect.fn("CliNode.prepareImportDatabase")(function* (input: {
  file: string
  sourceData: string
  global: Global.Interface
}): Effect.fn.Return<void, Error> {
  const { Database } = yield* Effect.promise(() => import("@opencode/core/database/database"))
  const { importLegacyCredentials } = yield* Effect.promise(
    () => import("@opencode/core/database/migration/20260805200742_import_legacy_credentials"),
  )
  const { V1Migration } = yield* Effect.promise(() => import("@opencode/core/database/v1-migration"))
  const { Project } = yield* Effect.promise(() => import("@opencode/core/project"))
  const auth = path.join(input.sourceData, "auth.json")
  const next = path.join(input.sourceData, "opencode-next.db")
  const hasAuth = yield* Effect.tryPromise(() => fileInfo(auth)).pipe(Effect.map((info) => info?.isFile()))
  const hasNext = yield* Effect.tryPromise(() => fileInfo(next)).pipe(Effect.map((info) => info?.isFile()))
  const stage = path.dirname(input.file)
  const layer = LayerNode.compile(LayerNode.group([Database.node, Project.node, Global.node, FSUtil.node]), {
    replacements: [
      Database.node.replace(Database.configured({ path: input.file })),
      Global.node.replace(Layer.succeed(Global.Service, { ...input.global, data: stage })),
    ],
  })
  yield* Effect.gen(function* () {
    const { db } = yield* Database.Service
    // auth.json may have been written after the source database's credential migration.
    if (hasAuth) yield* db.transaction((tx) => importLegacyCredentials(tx, auth))
    yield* V1Migration.run({ nextDatabasePath: hasNext ? next : path.join(stage, "no-next.db") })
  }).pipe(Effect.provide(layer))
})

/** Persist registration, then authenticate it; never expose worker keys or the Core link to the CLI. */
export const joinWorker = Effect.fn("CliNode.joinWorker")(function* (input: {
  directory: string
  invitation: string
  replace: boolean
}) {
  const { Worker } = yield* Effect.promise(() => import("@opencode/core/machine/worker"))
  yield* Worker.register(input.directory, input.invitation, input.replace)
  const link = yield* Worker.connect(input.directory)
  return link.machine
})

export const requireWorkerRegistration = Effect.fn("CliNode.requireWorkerRegistration")(function* (directory: string) {
  const { Worker } = yield* Effect.promise(() => import("@opencode/core/machine/worker"))
  const state = yield* Worker.read(directory)
  if (!state.machine)
    return yield* Effect.fail(new Error("Complete 'worker join' successfully before installing the service"))
})

/** Own the Node process runtime while keeping interruption and reconnects in the caller's scope. */
export const runWorker = Effect.fn("CliNode.runWorker")(function* (input: {
  directory: string
  version: string
  report: (message: string) => void
}) {
  const { Worker } = yield* Effect.promise(() => import("@opencode/core/machine/worker"))
  yield* Worker.run(input).pipe(Effect.scoped, Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)))
})
