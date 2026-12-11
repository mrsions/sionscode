import { DatabaseSync } from "node:sqlite"
import { chmod, copyFile, link, mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Database as Store } from "@opencode/core/database/database"
import { importLegacyCredentials } from "@opencode/core/database/migration/20260805200742_import_legacy_credentials"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { Project } from "@opencode/core/project"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { fileInfo } from "./file-info"

export function snapshot(source: string, target: string) {
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    // Includes committed WAL pages. Copying the .db file by itself can silently lose recent sessions.
    db.prepare("VACUUM INTO ?").run(target)
  } finally {
    db.close()
  }
}

export async function prepare(
  stage: string,
  source: string | undefined,
  data: string,
  global: Global.Interface,
  merging: boolean,
) {
  const file = path.join(stage, "profile.db")
  // Keep an unmodified snapshot for archiving tables the destination does not support.
  const original = source && merging ? path.join(stage, "original.db") : undefined
  if (source) snapshot(source, original ?? file)
  if (original) await copyFile(original, file)
  const auth = path.join(data, "auth.json")
  const hasAuth = (await fileInfo(auth))?.isFile()
  const next = path.join(data, "opencode-next.db")
  const nextDatabasePath = (await fileInfo(next))?.isFile() ? next : path.join(stage, "no-next.db")
  const layer = LayerNode.compile(LayerNode.group([Store.node, Project.node, Global.node, FSUtil.node]), {
    replacements: [
      Store.node.replace(Store.configured({ path: file })),
      Global.node.replace(Layer.succeed(Global.Service, { ...global, data: stage })),
    ],
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Store.Service
      // This also covers an auth.json written after the source DB's credential migration.
      if (hasAuth) yield* db.transaction((tx) => importLegacyCredentials(tx, auth))
      yield* V1Migration.run({ nextDatabasePath })
    }).pipe(Effect.provide(layer)),
  )
  return { file, original }
}

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"'

function tables(db: DatabaseSync, schema: "main" | "incoming") {
  return db
    .prepare(
      `SELECT name FROM ${schema}.sqlite_master
    WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'session_search*'
      AND name NOT IN ('migration', '__drizzle_migrations')
    ORDER BY CASE name WHEN 'project' THEN 0 WHEN 'session_v2' THEN 1 WHEN 'session_message' THEN 2 ELSE 3 END, name`,
    )
    .all()
    .map((row) => String(row.name))
}

function columns(db: DatabaseSync, schema: "main" | "incoming", table: string) {
  return db
    .prepare("SELECT name, pk FROM pragma_table_info(?, ?)")
    .all(table, schema)
    .map((row) => ({ name: String(row.name), pk: Number(row.pk) }))
}

// Merge whole new session histories. Mixing events or parts from two versions of the same
// session would create a projection which neither installation actually observed.
function merge(source: string, target: string) {
  const db = new DatabaseSync(target)
  const archived: string[] = []
  let added = 0
  let existing = 0
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    db.exec("PRAGMA foreign_keys = ON")
    db.prepare("ATTACH DATABASE ? AS incoming").run(source)
    db.exec("BEGIN IMMEDIATE")
    // Closing the connection rolls back this transaction on any error.
    const destination = new Set(tables(db, "main"))
    if (
      !destination.has("session_v2") ||
      (destination.has("session") &&
        !db
          .prepare(
            "SELECT 1 FROM main.kv WHERE key = 'migration.v1-v2' AND json_extract(value, '$.phase') = 'completed'",
          )
          .get())
    )
      throw new Error(
        "Open the destination with this version of sionscode and let its database migrations finish before importing.",
      )
    db.exec("PRAGMA defer_foreign_keys = ON")
    db.exec("CREATE TEMP TABLE existing_session (id TEXT PRIMARY KEY)")
    db.exec("INSERT INTO existing_session SELECT id FROM main.session_v2")
    db.exec("CREATE TEMP TABLE existing_aggregate (id TEXT PRIMARY KEY)")
    db.exec(
      "INSERT INTO existing_aggregate SELECT aggregate_id FROM main.event_sequence UNION SELECT id FROM existing_session",
    )
    for (const table of tables(db, "incoming")) {
      const name = quote(table)
      const count = Number(db.prepare(`SELECT count(*) AS n FROM incoming.${name}`).get()!.n)
      if (!count) continue
      const fields = columns(db, "incoming", table)
      const keys = fields.filter((f) => f.pk).sort((a, b) => a.pk - b.pk)
      if (!destination.has(table) || !keys.length) {
        archived.push(table)
        continue
      }
      const targetFields = columns(db, "main", table)
      if (fields.some((f) => !targetFields.some((target) => target.name === f.name && target.pk === f.pk)))
        throw new Error(`Incompatible source and destination schema for ${table}; no database rows imported.`)
      const list = fields.map((f) => quote(f.name)).join(", ")
      const names = fields.map((f) => f.name)
      let where = "1"
      if (table === "session_v2") where = "s.id NOT IN (SELECT id FROM existing_session)"
      else if (names.includes("session_id"))
        where = "NOT EXISTS (SELECT 1 FROM existing_session d WHERE d.id = s.session_id)"
      else if (table === "event" || table === "event_sequence")
        where = "s.aggregate_id NOT IN (SELECT id FROM existing_aggregate)"
      // These cursors describe the destination database's own migration and search-index progress.
      else if (table === "kv") where = "s.key NOT IN ('migration.v1-v2', 'session.search')"
      // A legacy auth.json has no credential IDs. Conversion generates fresh ones on each run.
      else if (table === "credential")
        where = `NOT EXISTS (
          SELECT 1 FROM main.credential d WHERE d.integration_id IS s.integration_id AND d.value = s.value AND d.label = s.label)`
      // A permission or machine can have a different ID but the same unique identity in both profiles.
      // A duplicate message/event ID in a *different* session, however, must roll back the whole import.
      const onConflict = ["event", "session_message", "session_part"].includes(table)
        ? ""
        : table === "permission" || table === "machine"
          ? " ON CONFLICT DO NOTHING"
          : ` ON CONFLICT (${keys.map((k) => quote(k.name)).join(", ")}) DO NOTHING`
      const changes = Number(
        db
          .prepare(
            `INSERT INTO main.${name} (${list}) SELECT ${list} FROM incoming.${name} s WHERE ${where}${onConflict}`,
          )
          .run().changes,
      )
      added += changes
      existing += count - changes
    }
    if (db.prepare("PRAGMA main.foreign_key_check").get())
      throw new Error("Database merge would leave broken references; no database rows imported.")
    db.exec("COMMIT")
    return { added, existing, archived }
  } finally {
    db.close()
  }
}

export async function importDatabase(source: string, target: string, stage: string, dryRun: boolean) {
  const present = await fileInfo(target)
  if (present && !present.isFile()) throw new Error(`Destination database is not a regular file: ${target}`)
  if (present) {
    const working = dryRun ? path.join(stage, "preview.db") : target
    if (dryRun) snapshot(target, working)
    return { fresh: false, ...merge(source, working) }
  }
  if (!dryRun) {
    // Publish a complete snapshot exclusively, even if a server creates its own DB during import.
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    const tmp = await mkdtemp(path.join(path.dirname(target), ".import-"))
    try {
      const ready = path.join(tmp, "ready.db")
      snapshot(source, ready)
      await chmod(ready, 0o600)
      await link(ready, target)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }
  return { fresh: true, added: 0, existing: 0, archived: [] as string[] }
}
