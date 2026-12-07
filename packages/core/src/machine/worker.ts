export * as Worker from "./worker.js"

import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Exit, Option, Schema, Scope } from "effect"
import { InviteReach } from "@opencode/schema/machine"
import { Identity } from "./identity.js"
import { Iroh } from "./iroh.js"
import loadBinding from "./iroh-binding.js"
import { Join } from "./join.js"
import { Link } from "./link.js"
import { WorkerClient } from "./worker-client.js"
import { WorkerRuntime } from "./worker-runtime.js"

const Key = Schema.Uint8ArrayFromBase64Url.check(Schema.isBetweenLength(32, 32))
export const State = Schema.Struct({
  v: Schema.Literal(1),
  seed: Key,
  home: Key,
  reach: Schema.Array(InviteReach),
  secret: Schema.optionalKey(Key),
  expires: Schema.optionalKey(Schema.Number),
  machine: Schema.optionalKey(Schema.String),
})
export type State = typeof State.Type
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(State))
const encode = Schema.encodeSync(Schema.fromJsonString(State))
const ALPN = Array.from(new TextEncoder().encode("opencode-link/1"))

export const read = (directory: string) =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise(() => fs.readFile(path.join(directory, "worker.json"), "utf8")).pipe(
      Effect.mapError(() => new Error("No readable worker registration. Run 'worker join <invitation>' first.")),
    )
    const state = decode(text)
    if (Option.isNone(state)) return yield* Effect.fail(new Error("Invalid worker registration file"))
    return state.value
  })

const save = (directory: string, state: State) =>
  Effect.tryPromise(async () => {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = path.join(directory, `.worker-${randomUUID()}.json`)
    await fs.writeFile(temporary, encode(state), { mode: 0o600 })
    await fs.rename(temporary, path.join(directory, "worker.json")).finally(() => fs.rm(temporary, { force: true }))
  })

/** Persist the identity before enrolment: even a lost welcome can then reconnect with the same key. */
export const register = (directory: string, invitation: string, replace: boolean) =>
  Effect.gen(function* () {
    const decoded = Join.decode(invitation.trim())
    if (Option.isNone(decoded)) return yield* Effect.fail(new Error("Invalid machine invitation"))
    const invite = decoded.value
    if (invite.expires <= Date.now())
      return yield* Effect.fail(new Error("Invitation expired; run 'machine add' again on the home computer"))
    if (!invite.reach.length) return yield* Effect.fail(new Error("Invitation has no supported connection address"))
    const exists = yield* Effect.tryPromise(() => fs.stat(path.join(directory, "worker.json"))).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    )
    if (exists && !replace)
      return yield* Effect.fail(
        new Error("This worker is already registered; use 'worker run' or 'worker join --replace'"),
      )
    const state: State = {
      v: 1,
      seed: randomBytes(32),
      home: invite.home,
      secret: invite.secret,
      expires: invite.expires,
      reach: invite.reach,
    }
    yield* save(directory, state)
    return state
  })

/** Authenticate one connection, trying each advertised transport before reporting failure. */
export const connect = Effect.fn("Worker.connect")(function* (directory: string) {
  const state = yield* read(directory)
  const scope = yield* Effect.scope
  const errors: string[] = []
  // Each failed attempt owns its socket/endpoint; only the successful scope is retained by the caller.
  for (const reach of state.reach) {
    const child = yield* Scope.fork(scope, "sequential")
    const attempt = yield* Effect.gen(function* () {
      const carrier = yield* transport(reach, state)
      const link = yield* Link.connect(carrier, {
        home: state.home,
        identity: Identity.fromSeed(state.seed),
        secret: state.secret,
      }).pipe(Effect.timeout("15 seconds"))
      yield* save(directory, { v: 1, seed: state.seed, home: state.home, reach: state.reach, machine: link.machine })
      return link
    }).pipe(
      Scope.provide(child),
      Effect.onError(() => Scope.close(child, Exit.void)),
      Effect.result,
    )
    if (attempt._tag === "Success") {
      return attempt.success
    }
    errors.push(`${reach.type}: ${String(attempt.failure)}`)
  }
  return yield* Effect.fail(
    new Error(
      `Could not connect worker. ${state.secret && state.expires && state.expires <= Date.now() ? "The pending invitation has expired; issue a new one and join --replace. " : ""}${errors.join("; ")}`,
    ),
  )
})

const transport = (reach: typeof InviteReach.Type, state: State) =>
  Effect.gen(function* () {
    if (reach.type === "url") {
      const url = yield* Effect.try({
        try: () => new URL(reach.url),
        catch: () => new Error("Invalid machine-link URL"),
      })
      if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password)
        return yield* Effect.fail(new Error("Worker requires a ws:// or wss:// machine-link URL"))
      const socket = yield* Effect.acquireRelease(
        Effect.try(() => new WebSocket(url)),
        (socket) => Effect.sync(() => socket.close()),
      )
      const carrier = yield* WorkerClient.fromWebSocket(socket).pipe(Effect.timeout("10 seconds"))
      return {
        ...carrier,
        send: (bytes: Uint8Array) =>
          Effect.gen(function* () {
            // Native WebSocket.send queues synchronously; cap that queue even with an awaited frame writer.
            while (socket.bufferedAmount > 1024 * 1024) yield* Effect.sleep("10 millis")
            yield* carrier.send(bytes)
          }).pipe(Effect.timeout("30 seconds"), Effect.orDie),
      }
    }
    const binding = yield* Effect.tryPromise(loadBinding)
    if (!binding)
      return yield* Effect.fail(
        new Error("Iroh is unavailable on this platform; use machine add --url with a reachable home URL"),
      )
    const builder = binding.Endpoint.builder()
    builder.applyN0()
    builder.secretKey(Array.from(state.seed))
    const endpoint = yield* Effect.acquireRelease(
      Effect.tryPromise(async (signal) => {
        const endpoint = await builder.bind()
        if (signal.aborted) await endpoint.close()
        return endpoint
      }).pipe(Effect.timeout("15 seconds")),
      (endpoint) => Effect.promise(() => endpoint.close()),
    )
    const connection = yield* Effect.acquireRelease(
      Effect.tryPromise(async (signal) => {
        const connection = await endpoint.connect(
          new binding.EndpointAddr(binding.EndpointId.fromBytes(Array.from(state.home))),
          ALPN,
        )
        if (signal.aborted) connection.close(0n, [])
        return connection
      }).pipe(Effect.timeout("15 seconds")),
      (connection) => Effect.sync(() => connection.close(0n, [])),
    )
    const stream = yield* Effect.tryPromise(() => connection.openBi()).pipe(Effect.timeout("10 seconds"))
    return Iroh.carrier(stream, () => connection.close(0n, []))
  })

export const run = Effect.fn("Worker.run")(function* (options: {
  directory: string
  version: string
  report: (message: string) => void
}) {
  yield* read(options.directory)
  const runtime = yield* WorkerRuntime.make(options)
  let delay = 1
  while (true) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const link = yield* connect(options.directory)
        delay = 1
        options.report(`Connected as ${link.machine}`)
        yield* runtime.serve(link)
      }),
    ).pipe(Effect.catch((error) => Effect.sync(() => options.report(String(error)))))
    options.report(`Disconnected; reconnecting in ${delay}s`)
    yield* Effect.sleep(`${delay} seconds`)
    delay = Math.min(delay * 2, 30)
  }
})
