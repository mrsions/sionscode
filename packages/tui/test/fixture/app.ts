import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import path from "node:path"
import { Global } from "@opencode/util/global"
import type { TuiInput } from "../../src/app"
import type { Config } from "../../src/config"
import { tmpdir } from "./fixture"
import { createEventStream, createFetch, type FetchHandler } from "./tui-client"

export async function createAppFixture(
  input: {
    width?: number
    height?: number
    targetFps?: number
    maxFps?: number
    reconnectDelay?: number
    state?: string
    config?: Config.Info
    args?: TuiInput["args"]
    fetch?: FetchHandler
    server?: (url: string) => TuiInput["server"]
    // A renderer whose owner already set up its terminal, such as the simulation renderer.
    setup?: TestRendererSetup
  } = {},
) {
  const { run } = await import("../../src/app")
  const root = await tmpdir()
  const setup =
    input.setup ??
    (await createTestRenderer({
      width: input.width ?? 100,
      height: input.height ?? 30,
      kittyKeyboard: true,
      targetFps: input.targetFps ?? 60,
      ...(input.maxFps === undefined ? {} : { maxFps: input.maxFps }),
    }))
  if (!input.setup) await setup.renderer.setupTerminal()
  setup.renderer.start()
  const ready = Promise.withResolvers<void>()
  const appCommands = Promise.withResolvers<void>()
  const events = createEventStream()
  const calls = createFetch(input.fetch, events)
  // Updates apply to a copy, as a config file would, so preference writes persist for the rest of the test.
  // Tests were written for the previous designs and theme, so they keep new designs off and use
  // opencode-classic unless they choose otherwise.
  const base = input.config ?? { animations: false }
  let config: Config.Info = structuredClone({
    ...base,
    experimental: { "new-designs": false, ...base.experimental },
    theme: { name: "opencode-classic", ...base.theme },
  })
  const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: input.server?.(server.url.toString()) ?? { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => config,
        update: async (mutate) => {
          const next = structuredClone(config)
          mutate(next)
          config = next
          return next
        },
      },
      packages: { prepare: async () => ({ directory: "" }) },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      onAppCommandsRegistered: appCommands.resolve,
      args: input.args ?? {},
      reconnectDelay: input.reconnectDelay,
      log: () => {},
    }).pipe(
      Effect.provide(
        Global.layerWith({
          home: path.join(root.path, "home"),
          data: path.join(root.path, "data"),
          cache: path.join(root.path, "cache"),
          config: path.join(root.path, "config"),
          state: input.state ?? path.join(root.path, "state"),
          bin: path.join(root.path, "cache", "bin"),
          log: path.join(root.path, "data", "log"),
          repos: path.join(root.path, "data", "repos"),
          tmp: path.join(root.path, "tmp"),
        }),
      ),
      Effect.provide(FileSystem.layerNoop({})),
    ),
  )
  const dispose = async () => {
    try {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      await task
    } finally {
      await server.stop()
      await root[Symbol.asyncDispose]()
    }
  }
  // Frame waits count passes, and the renderer already ticks. Before the app's first frame, run() is still fetching the
  // location and scanning plugins, which can outlast a whole wait on a loaded runner.
  await Promise.race([ready.promise, task]).catch(async (error) => {
    await dispose().catch(() => {})
    throw error
  })
  return {
    ...setup,
    events,
    config: () => config,
    ready: ready.promise,
    // A first frame can precede Solid's keymap effects. Only callers sending an immediate app shortcut need this.
    async waitForAppCommands() {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          appCommands.promise,
          task.then(() => {
            throw new Error("TUI exited before registering command.palette.show")
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("command.palette.show was not registered within 5s")), 5_000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
    [Symbol.asyncDispose]: dispose,
  }
}
