import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Exit, Fiber, Queue, Scope, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { Database } from "../src/database/database"
import { Identity } from "../src/machine/identity"
import { Link } from "../src/machine/link"
import { Join } from "../src/machine/join"
import { Machines } from "../src/machine/machines"
import { Worker } from "../src/machine/worker"
import { WorkerClient } from "../src/machine/worker-client"
import { WorkerRuntime } from "../src/machine/worker-runtime"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// The real home registry, encrypted WebSocket transport and OS child processes, all in a private home.
const fixture = Effect.gen(function* () {
  const machines = yield* Machines.Service
  const tmp = yield* tmpdirScoped()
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
    Stream.runForEach((inbox) =>
      Effect.scoped(
        Effect.gen(function* () {
          const link = yield* Link.serve(inbox.carrier)
          const connected = yield* machines
            .connect(link.machine, link.connection)
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Queue.offer(ready, undefined)
          yield* Fiber.join(connected)
        }),
      ),
    ),
    Effect.forkScoped,
  )
  const id = yield* machines.add("pi4")
  const invite = yield* machines.invite(id, {
    reach: [
      { type: "url", url: "invalid-url" },
      { type: "url", url: `ws://127.0.0.1:${server.port}` },
    ],
  })
  const directory = path.join(tmp.path, "worker")
  yield* Worker.register(directory, invite, false)
  const runtime = yield* WorkerRuntime.make({ directory, version: "2.4.5" })
  const connect = Effect.gen(function* () {
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    yield* Effect.gen(function* () {
      const link = yield* Worker.connect(directory)
      yield* runtime.serve(link).pipe(Effect.forkScoped)
      yield* Queue.take(ready)
      yield* machines.ready(id)
    }).pipe(Scope.provide(scope))
    return Scope.close(scope, Exit.void)
  })
  const disconnect = yield* connect
  return { directory, tmp, connect, disconnect, environment: yield* machines.get(id) }
})

const home = <A, E>(
  effect: Effect.Effect<A, E, Machines.Service | Identity.Service | Scope.Scope | ChildProcessSpawner>,
) =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    return yield* Effect.scoped(effect).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([Database.node, Machines.node, Identity.node, CrossSpawnSpawner.node]), [
          Global.node.replace(
            Global.layerWith({
              data: tmp.path,
              cache: tmp.path,
              config: tmp.path,
              state: tmp.path,
              tmp: tmp.path,
              bin: tmp.path,
              log: tmp.path,
              repos: tmp.path,
            }),
          ),
          Database.node.replace(Database.configured({ path: path.join(tmp.path, "home.db") })),
        ]),
      ),
    )
  })

it.live("pairs, streams stdin/output and performs file operations through the encrypted worker", () =>
  home(
    Effect.gen(function* () {
      const worker = yield* fixture
      const state = yield* Worker.read(worker.directory)
      expect(state.machine).toBe("pi4")
      expect(state.secret).toBeUndefined()
      const expired = Join.encode({
        v: 1,
        home: state.home,
        secret: new Uint8Array(32),
        expires: 0,
        reach: state.reach,
      })
      expect((yield* Worker.register(worker.directory, expired, true).pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* Worker.read(worker.directory)).seed).toEqual(state.seed)
      if (process.platform !== "win32")
        expect((yield* Effect.promise(() => fs.stat(path.join(worker.directory, "worker.json")))).mode & 0o777).toBe(
          0o600,
        )
      const files = worker.environment.files
      const file = path.join(worker.tmp.path, "nested", "a.txt")
      yield* files.write(file, new TextEncoder().encode("hello"))
      yield* files.append(file, new TextEncoder().encode(" world"))
      expect(new TextDecoder().decode((yield* files.read(file, { offset: 6, length: 5 })).bytes)).toBe("world")
      yield* files.move(file, file + ".moved")
      expect((yield* files.list(path.dirname(file)))[0].name).toBe("a.txt.moved")
      expect((yield* files.stat(file).pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* files.read(path.dirname(file)).pipe(Effect.result))._tag).toBe("Failure")
      yield* files.remove(path.dirname(file))
      const child = yield* worker.environment.spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            'const input = await Bun.stdin.text(); process.stdout.write(process.env.WORKER_TEST + ":" + input); process.stderr.write("error-stream"); process.exitCode = 7',
          ],
          {
            cwd: worker.tmp.path,
            env: { WORKER_TEST: "value" },
            stdin: { stream: "pipe", endOnDone: true },
            stdout: "pipe",
            stderr: "pipe",
          },
        ),
      )
      yield* Stream.make(new TextEncoder().encode("input")).pipe(Stream.run(child.stdin))
      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(child.stdout)),
          Stream.mkString(Stream.decodeText(child.stderr)),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      )
      expect([stdout, stderr, Number(code)]).toEqual(["value:input", "error-stream", 7])
    }),
  ),
)

it.live("keeps a child across reconnect and replays its output exactly once", () =>
  home(
    Effect.gen(function* () {
      const worker = yield* fixture
      const state = yield* Worker.read(worker.directory)
      const child = yield* worker.environment.spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            `const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
              await new Promise(resolve => process.stdout.write("x".repeat(512 * 1024), resolve));
              server.stop(); return new Response("done");
            }}); process.stdout.write("ready:" + server.port);`,
          ],
          { cwd: worker.tmp.path, stdin: { stream: "pipe", endOnDone: true }, stdout: "pipe", stderr: "pipe" },
        ),
      )
      const chunks = yield* Queue.unbounded<Uint8Array>()
      const reader = yield* Stream.runForEach(child.all, (chunk) => Queue.offer(chunks, chunk)).pipe(Effect.forkScoped)
      const ready = new TextDecoder().decode(yield* Queue.take(chunks))
      expect(ready).toMatch(/^ready:\d+$/)
      yield* worker.disconnect
      // Produce output while the encrypted link is absent, using a separate loopback control connection.
      expect(
        yield* Effect.promise(() => fetch(`http://127.0.0.1:${ready.slice(6)}`).then((response) => response.text())),
      ).toBe("done")
      yield* worker.connect
      yield* Fiber.join(reader)
      expect(Number(yield* child.exitCode)).toBe(0)
      expect(Buffer.concat(yield* Queue.takeAll(chunks)).toString()).toBe("x".repeat(512 * 1024))
      expect((yield* Worker.read(worker.directory)).seed).toEqual(state.seed)
    }),
  ),
)

it.live("kills a running remote child and releases its output spool", () =>
  home(
    Effect.gen(function* () {
      const worker = yield* fixture
      const child = yield* worker.environment.spawner.spawn(
        ChildProcess.make(process.execPath, ["-e", 'process.stdout.write("ready"); await Bun.stdin.text()'], {
          cwd: worker.tmp.path,
          stdin: { stream: "pipe", endOnDone: true },
          stdout: "pipe",
          stderr: "pipe",
        }),
      )
      const reader = yield* Stream.runDrain(child.all).pipe(Effect.forkScoped)
      yield* child.kill({ killSignal: "SIGKILL" })
      yield* Fiber.join(reader)
      // A file round-trip follows release in the request stream.
      const instances = yield* worker.environment.files.list(path.join(worker.directory, "output"))
      expect(yield* worker.environment.files.list(path.join(worker.directory, "output", instances[0].name))).toEqual([])
    }),
  ),
)

it.live("worker shutdown terminates children still running after a link disconnect", () =>
  home(
    Effect.gen(function* () {
      const pid = yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* fixture
          const child = yield* worker.environment.spawner.spawn(
            ChildProcess.make(process.execPath, ["-e", "await Bun.stdin.text()"], {
              cwd: worker.tmp.path,
              stdin: { stream: "pipe", endOnDone: true },
              stdout: "pipe",
              stderr: "pipe",
            }),
          )
          yield* worker.disconnect
          return child.pid
        }),
      )
      expect(() => process.kill(pid, 0)).toThrow()
    }),
  ),
)
