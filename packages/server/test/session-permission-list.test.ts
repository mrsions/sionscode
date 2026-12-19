import { expect } from "bun:test"
import fs from "node:fs/promises"
import { Effect, Schema } from "effect"
import { Session } from "@opencode/schema/session"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("lists no pending permissions for a Session whose Location is not live, and does not boot it", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const request = (path: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        return { status: response.status, body: await response.json() }
      })

    // A subagent whose worktree was deleted must not boot or 404.
    const deleted = yield* tmpdirScoped()
    const created = yield* request("/api/session", { location: { directory: deleted.path } })
    expect(created.status).toBe(200)
    const orphan = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(created.body).data.id
    yield* Effect.promise(() => fs.rm(deleted.path, { recursive: true, force: true }))
    expect(yield* request(`/api/session/${orphan}/permission`)).toEqual({ status: 200, body: { data: [] } })
  }).pipe(Effect.scoped),
)
