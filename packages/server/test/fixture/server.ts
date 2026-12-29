import { Effect } from "effect"
import { HttpServer } from "effect/http"
import type { ServerOptions } from "../../src/options"
import { ServerProcess } from "../../src/process"

export const startServer = Effect.fnUntraced(function* (
  directory: string,
  serviceBoot?: ServerOptions["serviceBoot"],
  serviceUpdate?: ServerOptions["serviceUpdate"],
) {
  const server = yield* ServerProcess.start<never, never>({
    serviceBoot,
    serviceUpdate,
    hostname: "127.0.0.1",
    port: 0,
    password: "secret",
    app: { version: "test-version" },
    database: { path: ":memory:" },
    config: { directory },
    fs: { filewatcher: false },
    models: { fetch: false },
  })
  return {
    restartAfterUpdate: server.restartAfterUpdate,
    base: HttpServer.formatAddress(server.address),
    headers: { authorization: `Basic ${btoa("opencode:secret")}` },
  }
})
