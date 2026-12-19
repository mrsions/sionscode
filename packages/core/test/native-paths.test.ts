import { expect } from "bun:test"
import { Effect, Fiber, Queue } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { Database } from "../src/database/database"
import { Machines } from "../src/machine/machines"
import { NativePaths } from "../src/native-paths"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makePeers, makeWorker } from "./fixture/machine-worker"
import { testEffect } from "./lib/effect"

const service = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, Machines.node])))

const connected = (os: string) =>
  Effect.gen(function* () {
    const machines = yield* Machines.Service
    const id = yield* machines.add("desktop")
    const started = yield* Queue.unbounded<void>()
    const worker = yield* makeWorker(
      {
        connect: (connection) =>
          machines.connect(id, {
            ...connection,
            send: (message) => {
              connection.send(message)
              if (message.type === "start") Queue.offerUnsafe(started, undefined)
            },
          }),
      },
      makePeers(),
      { os, home: os === "windows" ? "C:/Users/test" : "/home/test" },
    )
    yield* worker.restore
    const environment = yield* machines.get(id)
    return { worker, started, environment, open: yield* NativePaths.makeRemote }
  })

for (const os of ["windows", "macos", "linux"]) {
  service.effect(`opens a file and reveals its parent on the selected ${os} worker`, () =>
    Effect.gen(function* () {
      const { worker, started, environment, open } = yield* connected(os)
      const file = os === "windows" ? "C:/work/a '한글' & $(ignored).txt" : "/work/a '한글' & $(ignored).txt"
      yield* environment.files.write(file, new TextEncoder().encode("data"))
      for (const reveal of [false, true]) {
        const fiber = yield* Effect.forkChild(open({ machine: "desktop", path: file, reveal }))
        yield* Effect.raceFirst(Queue.take(started), Fiber.join(fiber))
        const run = worker.runs.at(-1)!
        const target = reveal ? environment.path.dirname(file) : file
        expect(run.cwd).toBe(environment.path.dirname(file))
        if (os === "windows" && reveal) {
          expect(run.argv).toEqual(["explorer.exe", "C:\\work"])
        } else if (os === "windows") {
          expect(run.argv).toEqual([
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:OPENCODE_NATIVE_PATH",
          ])
          expect(run.env.OPENCODE_NATIVE_PATH).toBe(target)
        } else {
          expect(run.argv).toEqual([os === "macos" ? "/usr/bin/open" : "xdg-open", target])
        }
        yield* run.exit(os === "windows" && reveal ? 1 : 0)
        yield* Fiber.join(fiber)
      }
      expect(worker.runs).toHaveLength(2)
    }),
  )
}

service.effect("reports opener errors, and never launches for invalid paths or an offline worker", () =>
  Effect.gen(function* () {
    const { worker, started, environment, open } = yield* connected("linux")
    const file = "/work/a.txt"
    yield* environment.files.write(file, new Uint8Array())
    const fiber = yield* Effect.forkChild(open({ machine: "desktop", path: file }))
    yield* Effect.raceFirst(Queue.take(started), Fiber.join(fiber))
    yield* worker.runs[0].print("No graphical desktop", "stderr")
    yield* worker.runs[0].exit(3)
    expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toMatchObject({ message: "No graphical desktop" })
    for (const path of ["relative", "/work/../private", "C:/work/file", "/missing"]) {
      expect(yield* open({ machine: "desktop", path }).pipe(Effect.flip)).toBeInstanceOf(NativePaths.OpenError)
    }
    expect(yield* open({ machine: "local", path: file }).pipe(Effect.flip)).toBeInstanceOf(NativePaths.OpenError)
    yield* worker.cut
    expect(yield* open({ machine: "desktop", path: file }).pipe(Effect.flip)).toBeInstanceOf(NativePaths.OpenError)
    expect(worker.runs).toHaveLength(1)
  }),
)

service.effect("bounds an unresponsive worker without retrying its open", () =>
  Effect.gen(function* () {
    const { worker, open } = yield* connected("linux")
    worker.drop("home", "fs")
    const fiber = yield* Effect.forkChild(open({ machine: "desktop", path: "/work/file" }))
    yield* TestClock.adjust("6 seconds")
    expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toBeInstanceOf(NativePaths.OpenError)
    expect(worker.runs).toHaveLength(0)
  }),
)
