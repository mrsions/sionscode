import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Fiber, Queue, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { Database } from "@opencode/core/database/database"
import { Identity } from "@opencode/core/machine/identity"
import { Join } from "@opencode/core/machine/join"
import { Link } from "@opencode/core/machine/link"
import { Machines } from "@opencode/core/machine/machines"
import { WorkerClient } from "@opencode/core/machine/worker-client"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { CliNode } from "../src/internal/cli/node"

it.live("evaluates global import settings offline with config, inline and environment precedence", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const config = path.join(tmp.path, "globalconfig.json")
    const extra = path.join(tmp.path, "extra.jsonc")
    yield* Effect.promise(() => fs.writeFile(config, '{"experimental":{"profile_import":false}}'))
    yield* Effect.promise(() => fs.writeFile(extra, '{// override\n"experimental":{"profile_import":true}}'))
    yield* withEnv(
      {
        OPENCODE_CONFIG: undefined,
        OPENCODE_CONFIG_CONTENT: undefined,
        OPENCODE_FLAGS: undefined,
        // An attempt to open the destination would fail: this path is a directory, not a database.
        OPENCODE_DB: tmp.path,
      },
      () =>
        Effect.gen(function* () {
          const enabled = () => CliNode.profileImportEnabled({ config: tmp.path, channel: "local" })
          expect(yield* enabled()).toBe(false)
          expect(yield* withEnv({ OPENCODE_CONFIG: extra }, enabled)).toBe(true)
          expect(
            yield* withEnv(
              { OPENCODE_CONFIG: extra, OPENCODE_CONFIG_CONTENT: '{"experimental":{"profile_import":false}}' },
              enabled,
            ),
          ).toBe(false)
          expect(yield* withEnv({ OPENCODE_FLAGS: "profile_import" }, enabled)).toBe(true)
          expect(yield* withEnv({ OPENCODE_CONFIG: extra, OPENCODE_FLAGS: "-profile_import" }, enabled)).toBe(false)
          expect(yield* withEnv({ OPENCODE_CONFIG_CONTENT: "invalid" }, enabled)).toBe(false)
        }),
    )
    expect((yield* Effect.promise(() => fs.readdir(tmp.path))).sort()).toEqual(["extra.jsonc", "globalconfig.json"])
    yield* Effect.promise(() => fs.unlink(config))
    yield* withEnv({ OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_CONTENT: undefined, OPENCODE_FLAGS: undefined }, () =>
      Effect.gen(function* () {
        expect(yield* CliNode.profileImportEnabled({ config: tmp.path, channel: "local" })).toBe(true)
        expect(yield* CliNode.profileImportEnabled({ config: tmp.path, channel: "latest" })).toBe(true)
      }),
    )
  }),
)

it.live("rejects missing and invalid worker registrations without creating state or output", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const directory = path.join(tmp.path, "worker")
    const missing = yield* CliNode.requireWorkerRegistration(directory).pipe(Effect.result)
    expect(missing._tag).toBe("Failure")
    const run = yield* CliNode.runWorker({ directory, version: "fixture", report: () => {} }).pipe(Effect.result)
    expect(run._tag).toBe("Failure")
    const join = yield* CliNode.joinWorker({ directory, invitation: "invalid", replace: false }).pipe(Effect.result)
    expect(join._tag).toBe("Failure")
    expect(yield* Effect.promise(() => fs.readdir(tmp.path))).toEqual([])
    yield* Effect.promise(() => fs.mkdir(directory))
    const file = path.join(directory, "worker.json")
    yield* Effect.promise(() => fs.writeFile(file, "{}"))
    const invalid = yield* CliNode.requireWorkerRegistration(directory).pipe(Effect.result)
    expect(invalid._tag).toBe("Failure")
    expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("{}")
    const invitation = Join.encode({
      v: 1,
      home: new Uint8Array(32),
      secret: new Uint8Array(32),
      expires: 4_000_000_000_000,
      reach: [{ type: "url", url: "invalid-url" }],
    })
    const pending = yield* CliNode.joinWorker({ directory, invitation, replace: true }).pipe(Effect.result)
    expect(pending._tag).toBe("Failure")
    expect(yield* CliNode.requireWorkerRegistration(directory).pipe(Effect.result)).toMatchObject({
      _tag: "Failure",
      failure: { message: "Complete 'worker join' successfully before installing the service" },
    })
  }),
)

// Exercise the CLI host facade against a real isolated home, loopback link and OS child process.
it.live("joins, runs and interrupts a worker without exposing or replacing its registration", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const global = Global.make({
      data: tmp.path,
      cache: tmp.path,
      config: tmp.path,
      state: tmp.path,
      tmp: tmp.path,
      bin: tmp.path,
      log: tmp.path,
      repos: tmp.path,
    })
    const layer = LayerNode.compile(LayerNode.group([Database.node, Machines.node, Identity.node]), {
      replacements: [
        Global.node.replace(Global.layerWith(global)),
        Database.node.replace(Database.configured({ path: path.join(tmp.path, "home.db") })),
      ],
    })
    yield* Effect.scoped(
      Effect.gen(function* () {
        const machines = yield* Machines.Service
        const incoming = yield* Queue.unbounded<WorkerClient.WebSocketInbox>()
        const ready = yield* Queue.unbounded<void>()
        const server = Bun.serve<{ inbox?: WorkerClient.WebSocketInbox }>({
          hostname: "127.0.0.1",
          port: 0,
          fetch(request, server) {
            if (!server.upgrade(request, { data: {} })) return new Response(null, { status: 400 })
          },
          websocket: {
            open(socket) {
              socket.data.inbox = Effect.runSync(WorkerClient.createWebSocketInbox(socket))
              Queue.offerUnsafe(incoming, socket.data.inbox)
            },
            message(socket, data) {
              socket.data.inbox?.message(data)
            },
            close(socket) {
              socket.data.inbox?.end()
            },
          },
        })
        yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))
        yield* Stream.fromQueue(incoming).pipe(
          Stream.runForEach(
            (inbox) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const link = yield* Link.serve(inbox.carrier)
                  const connection = yield* machines
                    .connect(link.machine, link.connection)
                    .pipe(Effect.forkScoped({ startImmediately: true }))
                  yield* Queue.offer(ready, undefined)
                  yield* Fiber.join(connection)
                }),
              ).pipe(Effect.ignore), // Joining closes after enrolment, before a running worker sends its hello.
          ),
          Effect.forkScoped,
        )
        const id = yield* machines.add("fixture-worker")
        const invitation = yield* machines.invite(id, {
          reach: [{ type: "url", url: `ws://127.0.0.1:${server.port}` }],
        })
        const directory = path.join(tmp.path, "worker")
        expect(yield* Effect.scoped(CliNode.joinWorker({ directory, invitation, replace: false }))).toBe(id)
        yield* CliNode.requireWorkerRegistration(directory)
        const registration = yield* Effect.promise(() => fs.readFile(path.join(directory, "worker.json"), "utf8"))
        const duplicate = yield* CliNode.joinWorker({ directory, invitation, replace: false }).pipe(Effect.result)
        expect(duplicate._tag).toBe("Failure")
        const reports = yield* Queue.unbounded<string>()
        const worker = yield* CliNode.runWorker({
          directory,
          version: "fixture",
          report: (message) => {
            Queue.offerUnsafe(reports, message)
          },
        }).pipe(Effect.forkScoped({ startImmediately: true }))
        expect(yield* Queue.take(reports)).toBe(`Connected as ${id}`)
        yield* Queue.take(ready)
        yield* machines.ready(id)
        const environment = yield* machines.get(id)
        const child = yield* environment.spawner.spawn(
          ChildProcess.make(process.execPath, ["-e", 'process.stdout.write("fixture-output")'], {
            cwd: tmp.path,
            stdout: "pipe",
            stderr: "pipe",
          }),
        )
        const output = yield* Stream.runCollect(child.all)
        expect(Number(yield* child.exitCode)).toBe(0)
        expect(Buffer.concat(output).toString()).toBe("fixture-output")
        yield* Fiber.interrupt(worker)
        expect(yield* Effect.promise(() => fs.readdir(path.join(directory, "output")))).toEqual([])
        expect(yield* Effect.promise(() => fs.readFile(path.join(directory, "worker.json"), "utf8"))).toBe(registration)
      }),
    ).pipe(Effect.provide(layer))
  }),
)
