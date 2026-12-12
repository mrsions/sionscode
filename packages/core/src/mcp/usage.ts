export * as McpUsage from "./usage.js"

import { and, eq, gte, lt, sql } from "drizzle-orm"
import { Array as Arr, Clock, Context, Effect, Layer } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { McpObservationTable } from "./sql.js"

const DAY = 86_400_000
const WINDOW = 30 * DAY
const ATTRIBUTION = 10 * 60_000

export interface Counts {
  readonly calls: number
  readonly afterSearch: number
  readonly searches: number
  readonly shownSessions: number
}

export const zero: Counts = { calls: 0, afterSearch: 0, searches: 0, shownSessions: 0 }

export function recommend(counts: Counts, pinned: boolean, alwaysShown: boolean) {
  if (alwaysShown) return "none"
  if (!pinned && (counts.afterSearch >= 3 || counts.calls >= 10)) return "pin"
  if (pinned && counts.shownSessions >= 5 && counts.calls === 0) return "unpin"
  return "none"
}

export interface Interface {
  readonly searched: (session: string, key: string, tools: readonly string[]) => Effect.Effect<void>
  readonly shown: (session: string, tools: readonly string[]) => Effect.Effect<void>
  readonly called: (session: string, key: string, tool: string) => Effect.Effect<void>
  readonly counts: () => Effect.Effect<ReadonlyMap<string, Counts>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/McpUsage") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const location = yield* Location.Service
    const scope = JSON.stringify([location.workspaceID ?? null, location.directory])
    const flags = yield* Flag.Service
    let lastCleanup: number | undefined

    const cleanup = Effect.fnUntraced(function* (now: number) {
      if (lastCleanup !== undefined && now - lastCleanup < DAY) return
      yield* db
        .delete(McpObservationTable)
        .where(lt(McpObservationTable.time, now - WINDOW))
        .run()
      lastCleanup = now
    })

    const record = (kind: "search" | "shown", session: string, key: string | undefined, tools: readonly string[]) =>
      Effect.gen(function* () {
        if (!tools.length || !flags.current().catalog_discovery.enabled) return
        const time = yield* Clock.currentTimeMillis
        yield* cleanup(time)
        // One exposure per tool/session/day, one search impression per returned tool per search.
        const event = key ?? String(Math.floor(time / DAY))
        for (const batch of Arr.chunksOf([...new Set(tools)], 64)) {
          yield* db
            .insert(McpObservationTable)
            .values(
              batch.map((tool) => ({
                location: scope,
                session_id: session,
                event_id: event,
                kind,
                tool,
                time,
              })),
            )
            .onConflictDoNothing()
            .run()
        }
      }).pipe(Effect.catch((error) => Effect.logWarning("Unable to record MCP discovery", error)))

    return Service.of({
      searched: (session, key, tools) => record("search", session, key, tools),
      shown: (session, tools) => record("shown", session, undefined, tools),
      called: (session, key, tool) =>
        Effect.gen(function* () {
          if (!flags.current().catalog_discovery.enabled) return
          const time = yield* Clock.currentTimeMillis
          yield* cleanup(time)
          // Insert first to acquire the SQLite writer lock. Replayed calls do not consume a new search.
          yield* db.transaction((tx) =>
            Effect.gen(function* () {
              const identity = and(
                eq(McpObservationTable.location, scope),
                eq(McpObservationTable.session_id, session),
                eq(McpObservationTable.tool, tool),
              )
              const added = yield* tx
                .insert(McpObservationTable)
                .values({
                  location: scope,
                  session_id: session,
                  event_id: key,
                  kind: "call",
                  tool,
                  time,
                })
                .onConflictDoNothing()
                .returning({ id: McpObservationTable.event_id })
                .all()
              if (!added.length) return
              const matched = yield* tx
                .update(McpObservationTable)
                .set({ after_search: true })
                .where(
                  and(
                    identity,
                    eq(McpObservationTable.kind, "search"),
                    eq(McpObservationTable.after_search, false),
                    gte(McpObservationTable.time, time - ATTRIBUTION),
                  ),
                )
                .returning({ id: McpObservationTable.event_id })
                .all()
              if (matched.length)
                yield* tx
                  .update(McpObservationTable)
                  .set({ after_search: true })
                  .where(and(identity, eq(McpObservationTable.kind, "call"), eq(McpObservationTable.event_id, key)))
                  .run()
            }),
          )
        }).pipe(Effect.catch((error) => Effect.logWarning("Unable to record MCP invocation", error))),
      counts: Effect.fnUntraced(function* () {
        const time = yield* Clock.currentTimeMillis
        const rows = yield* db
          .select({
            tool: McpObservationTable.tool,
            calls: sql<number>`count(case when ${McpObservationTable.kind} = 'call' then 1 end)`,
            afterSearch: sql<number>`count(case when ${McpObservationTable.kind} = 'call' and ${McpObservationTable.after_search} then 1 end)`,
            searches: sql<number>`count(case when ${McpObservationTable.kind} = 'search' then 1 end)`,
            shownSessions: sql<number>`count(distinct case when ${McpObservationTable.kind} = 'shown' then ${McpObservationTable.session_id} end)`,
          })
          .from(McpObservationTable)
          .where(and(eq(McpObservationTable.location, scope), gte(McpObservationTable.time, time - WINDOW)))
          .groupBy(McpObservationTable.tool)
          .all()
          .pipe(Effect.orDie)
        return new Map(rows.map(({ tool, ...counts }) => [tool, counts]))
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Database.node, Location.node, Flag.node] })
