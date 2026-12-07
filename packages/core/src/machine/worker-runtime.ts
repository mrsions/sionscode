export * as WorkerRuntime from "./worker-runtime.js"

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Cause, Deferred, Effect, Exit, Fiber, Queue, Scope, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner, type ChildProcessHandle } from "effect/process/ChildProcessSpawner"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { localFiles } from "../environment/local.js"
import { NotFound, WrongKind } from "../environment/files.js"
import { MachineWire } from "./wire.js"

type Send = (message: MachineWire.FromWorker) => Effect.Effect<void, Error>
type Output = Extract<MachineWire.FromWorker, { type: "exit" }>
type Entry = { offset: number; length: number; stream: "stdout" | "stderr" }
type Input = { data: Uint8Array; done: Deferred.Deferred<void> }
type Process = {
  id: MachineWire.ProcessID
  scope: Scope.Closeable
  handle: ChildProcessHandle
  file: fs.FileHandle
  entries: Entry[]
  bytes: number
  exit?: Output
  wake: Queue.Queue<void>
  input: Queue.Queue<Input, Cause.Done>
  writer: Fiber.Fiber<void, unknown>
  attached?: Fiber.Fiber<void, unknown>
}

/** One worker lifetime. Processes and their private output spool survive a link reconnect, not a worker restart. */
export const make = Effect.fn("WorkerRuntime.make")(function* (options: { directory: string; version: string }) {
  const spawner = yield* ChildProcessSpawner
  const instance = MachineWire.Instance.make(randomUUID())
  const processes = new Map<MachineWire.ProcessID, Process>()
  const directory = path.join(options.directory, "output", instance)
  // The caller exclusively owns the worker directory. A restart cannot recover old children or their spools.
  yield* Effect.tryPromise(() => fs.rm(path.join(options.directory, "output"), { recursive: true, force: true }))
  yield* Effect.tryPromise(() => fs.mkdir(directory, { recursive: true, mode: 0o700 }))
  yield* Effect.addFinalizer(() =>
    Effect.forEach(processes.values(), (entry) => Scope.close(entry.scope, Exit.void), {
      concurrency: "unbounded",
    }).pipe(
      Effect.andThen(Effect.tryPromise(() => fs.rm(directory, { recursive: true, force: true })).pipe(Effect.ignore)),
    ),
  )

  const attach = Effect.fnUntraced(function* (entry: Process, from: number, send: Send, scope: Scope.Scope) {
    if (entry.attached) yield* Fiber.interrupt(entry.attached)
    if (from > entry.bytes)
      return yield* send({
        type: "failed",
        id: entry.id,
        request: "attach",
        message: "Output offset is beyond the end",
      })
    entry.attached = yield* Effect.gen(function* () {
      let offset = from
      let index = entry.entries.findIndex((chunk) => chunk.offset + chunk.length > from)
      if (index === -1) index = entry.entries.length
      while (true) {
        while (index < entry.entries.length) {
          const chunk = entry.entries[index++]
          const data = new Uint8Array(chunk.offset + chunk.length - offset)
          yield* Effect.tryPromise(async () => {
            const read = await entry.file.read(data, 0, data.length, offset)
            if (read.bytesRead !== data.length) throw new Error("Worker output spool is incomplete")
          })
          yield* send({ type: "output", id: entry.id, offset, stream: chunk.stream, data })
          offset += data.length
        }
        if (entry.exit) return yield* send(entry.exit)
        yield* Queue.take(entry.wake)
      }
    }).pipe(Effect.ignore, Effect.forkIn(scope))
  })

  const start = Effect.fnUntraced(function* (
    message: Extract<MachineWire.ToWorker, { type: "start" }>,
    send: Send,
    scope: Scope.Scope,
  ) {
    // Retried starts name the same process, never run the command twice.
    const existing = processes.get(message.id)
    if (existing) {
      yield* send({ type: "started", id: message.id, pid: existing.handle.pid })
      return yield* attach(existing, 0, send, scope)
    }
    if (!message.argv.length) return yield* Effect.fail(new Error("Command argv must not be empty"))
    if (message.outputFile) return yield* Effect.fail(new Error("This worker does not advertise output-file"))
    const childScope = yield* Scope.make()
    yield* Effect.gen(function* () {
      const filename = path.join(directory, randomUUID())
      const file = yield* Effect.acquireRelease(
        Effect.tryPromise(() => fs.open(filename, "wx+", 0o600)),
        (file) =>
          Effect.tryPromise(async () => {
            await file.close()
            await fs.rm(filename, { force: true })
          }).pipe(Effect.ignore),
      )
      const handle = yield* spawner.spawn(
        ChildProcess.make(message.argv[0], message.argv.slice(1), {
          cwd: message.cwd,
          env: message.env,
          extendEnv: true,
          stdin: { stream: "pipe", endOnDone: true },
          stdout: "pipe",
          stderr: "pipe",
        }),
      )
      const input = yield* Queue.unbounded<Input, Cause.Done>()
      // Each acknowledgement follows consumption by the OS-pipe sink; EOF waits for the sink to close.
      const writer = yield* Stream.fromQueue(input).pipe(
        Stream.flatMap((item) =>
          Stream.concat(Stream.make(item.data), Stream.fromEffectDrain(Deferred.succeed(item.done, undefined))),
        ),
        Stream.run(handle.stdin),
        Effect.forkIn(childScope),
      )
      if (!message.stdin) yield* Queue.end(input)
      const entry: Process = {
        id: message.id,
        scope: childScope,
        handle,
        file,
        entries: [],
        bytes: 0,
        wake: yield* Queue.sliding<void>(1),
        input,
        writer,
      }
      processes.set(message.id, entry)
      yield* Stream.merge(
        Stream.map(handle.stdout, (data) => ({ data, stream: "stdout" as const })),
        Stream.map(handle.stderr, (data) => ({ data, stream: "stderr" as const })),
      ).pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            // Disk, rather than the network, drains the child while the home is disconnected.
            yield* Effect.tryPromise(async () => {
              let written = 0
              while (written < chunk.data.length) {
                const result = await file.write(chunk.data, written, chunk.data.length - written, entry.bytes + written)
                if (!result.bytesWritten) throw new Error("Worker output spool could not be written")
                written += result.bytesWritten
              }
            })
            entry.entries.push({ offset: entry.bytes, length: chunk.data.length, stream: chunk.stream })
            entry.bytes += chunk.data.length
            yield* Queue.offer(entry.wake, undefined)
          }),
        ),
        Effect.matchEffect({
          onFailure: (error) =>
            handle.kill({ killSignal: "SIGKILL" }).pipe(
              Effect.ignore,
              Effect.as({
                type: "exit" as const,
                id: entry.id,
                bytes: entry.bytes,
                code: 1,
                outputError: String(error),
              }),
            ),
          onSuccess: () =>
            handle.exitCode.pipe(
              Effect.map((code): Output => ({ type: "exit", id: entry.id, bytes: entry.bytes, code })),
              Effect.catch((error) => {
                const cause = error.reason.cause
                return Effect.succeed<Output>(
                  cause instanceof CrossSpawnSpawner.KilledBySignal
                    ? { type: "exit", id: entry.id, bytes: entry.bytes, code: null, signal: cause.signal }
                    : { type: "exit", id: entry.id, bytes: entry.bytes, code: 1, outputError: error.message },
                )
              }),
            ),
        }),
        Effect.flatMap((exit) => {
          entry.exit = exit
          return Queue.offer(entry.wake, undefined)
        }),
        Effect.forkIn(childScope),
      )
      yield* send({ type: "started", id: message.id, pid: handle.pid })
      yield* attach(entry, 0, send, scope)
    }).pipe(
      Scope.provide(childScope),
      Effect.onError(() => {
        // A dropped reply must not kill a command which is already running.
        return processes.has(message.id) ? Effect.void : Scope.close(childScope, Exit.void)
      }),
    )
  })

  return {
    serve: Effect.fnUntraced(function* (link: { write: Send; messages: Stream.Stream<MachineWire.ToWorker> }) {
      const scope = yield* Effect.scope
      yield* link.write({
        type: "hello",
        protocol: 3,
        os: process.platform,
        arch: process.arch,
        home: os.homedir(),
        shell: process.platform === "win32" ? "pwsh" : "/bin/sh",
        instance,
        version: options.version,
        processes: Array.from(processes.values(), (entry) => ({
          id: entry.id,
          pid: entry.handle.pid,
          bytes: entry.bytes,
          ...(entry.exit ? { state: "exited" as const, ...entry.exit } : { state: "running" as const }),
        })),
      })
      yield* Stream.runForEach(link.messages, (message) => {
        if (message.type === "hello-refused") return Effect.fail(new Error(message.reason))
        if (message.type === "fs") return fileCall(message, link.write).pipe(Effect.forkIn(scope), Effect.asVoid)
        if (message.type === "update")
          return link.write({
            type: "update",
            req: message.req,
            ok: false,
            reason: "bundled-worker",
            message: "Upgrade the scode CLI on this machine, then restart its worker service.",
          })
        if ("req" in message && message.type !== "stdin")
          return link.write({
            type: "peer",
            req: message.req,
            ok: false,
            message: "Direct peer copy and port forwarding are not supported by the bundled worker",
          })
        if (message.type === "start")
          return start(message, link.write, scope).pipe(
            Effect.catch((error) =>
              link.write({ type: "failed", request: "start", id: message.id, message: String(error) }),
            ),
          )
        if (!("id" in message)) return Effect.void
        const entry = processes.get(message.id)
        if (message.type === "release") {
          if (!entry?.exit) return Effect.void
          processes.delete(message.id)
          return (entry.attached ? Fiber.interrupt(entry.attached) : Effect.void).pipe(
            Effect.andThen(Scope.close(entry.scope, Exit.void)),
          )
        }
        if (message.type === "stdin")
          return Effect.gen(function* () {
            if (!entry || entry.exit) return yield* Effect.fail(new Error("Process is not running"))
            if (message.data === null) {
              yield* Queue.end(entry.input)
              yield* Fiber.join(entry.writer)
              return
            }
            if (message.data.length > 64 * 1024) return yield* Effect.fail(new Error("Stdin chunk exceeds 64 KiB"))
            const done = yield* Deferred.make<void>()
            if (!(yield* Queue.offer(entry.input, { data: message.data, done })))
              return yield* Effect.fail(new Error("Stdin is closed"))
            yield* Effect.raceFirst(
              Deferred.await(done),
              Fiber.join(entry.writer).pipe(Effect.andThen(Effect.fail(new Error("Stdin is closed")))),
            )
          }).pipe(
            Effect.matchEffect({
              onSuccess: () => link.write({ type: "stdin", id: message.id, req: message.req, ok: true }),
              onFailure: (error) =>
                link.write({ type: "stdin", id: message.id, req: message.req, ok: false, message: String(error) }),
            }),
            // Blocked stdin must not prevent a later kill or filesystem request.
            Effect.forkIn(scope),
            Effect.asVoid,
          )
        if (message.type !== "attach" && message.type !== "kill") return Effect.void
        return Effect.gen(function* () {
          if (!entry) return yield* Effect.fail(new Error("Process is no longer held by this worker"))
          if (message.type === "attach") return yield* attach(entry, message.from, link.write, scope)
          yield* entry.handle.kill({ killSignal: message.signal }).pipe(
            Effect.catch((error) =>
              link.write({ type: "failed", request: "kill", id: message.id, message: String(error) }),
            ),
            Effect.forkIn(scope),
          )
        }).pipe(
          Effect.catch((error) =>
            link.write({ type: "failed", request: message.type, id: message.id, message: String(error) }),
          ),
        )
      })
    }),
  }
})

const fileCall = (message: MachineWire.FileCall, send: Send) =>
  Effect.gen(function* () {
    switch (message.call) {
      case "read": {
        // Keep base64 plus metadata within the existing frame codec's message budget.
        if (message.range && message.range.length > 100 * 1024 * 1024)
          return yield* Effect.fail(new Error("Read exceeds 100 MiB; use smaller ranged reads"))
        const result = yield* localFiles.read(
          message.path,
          message.range ?? { offset: 0, length: 100 * 1024 * 1024 + 1 },
        )
        if (result.bytes.length > 100 * 1024 * 1024)
          return yield* Effect.fail(new Error("Read exceeds 100 MiB; use ranged reads"))
        return result
      }
      case "stat":
        return yield* localFiles.stat(message.path)
      case "list":
        return yield* localFiles.list(message.path)
      case "write":
        yield* localFiles.write(message.path, message.bytes)
        return null
      case "append":
        yield* localFiles.append(message.path, message.bytes)
        return null
      case "mkdir":
        yield* localFiles.mkdir(message.path)
        return null
      case "remove":
        yield* localFiles.remove(message.path)
        return null
      case "move":
        yield* localFiles.move(message.from, message.to)
        return null
    }
  }).pipe(
    Effect.matchEffect({
      onSuccess: (result) => send({ type: "fs", req: message.req, ok: true, result }),
      onFailure: (error) =>
        send({
          type: "fs",
          req: message.req,
          ok: false,
          error:
            error instanceof WrongKind
              ? { kind: "wrong_kind", actual: error.actual, message: error.message }
              : { kind: error instanceof NotFound ? "not_found" : "failed", message: error.message },
        }),
    }),
  )
