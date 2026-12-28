export * as ServiceWatchdog from "./service-watchdog"

import { Service, type EnsureOptions, type Endpoint } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { Flock } from "@opencode/util/flock"
import { Global } from "@opencode/util/global"
import { Effect, Option, Schema } from "effect"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { open, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { selfCommand } from "../util/process"
import { RetainedImage } from "./retained-image"
import { ServiceRestart } from "./service-restart"

type Options = EnsureOptions & { readonly file: string }

const marker = (file: string) => file + ".watchdog"
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Service.Info))

async function read(file: string) {
  try {
    return await readFile(file, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    throw error
  }
}

function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
}

// Serialize watchdog registration and recovery separately from the server's registration:
// Service.ensure and Service.stop need the latter themselves. A watcher waiting behind stop
// must give up quickly so it can observe revocation and exit while stop owns the lock.
export function locked<A, E, R>(file: string, body: Effect.Effect<A, E, R>, recovering = false) {
  return Effect.acquireUseRelease(
    Effect.tryPromise(() =>
      Flock.acquire(`service-registration:${path.basename(marker(file))}`, {
        dir: path.join(path.dirname(file), "locks"),
        recoverDeadOwner: true,
        timeoutMs: recovering ? 100 : 150_000,
        baseDelayMs: 10,
        maxDelayMs: 100,
      }),
    ),
    () => body,
    (lease) => Effect.promise(() => lease.release()),
  )
}

async function disarm(file: string) {
  const owner = await read(marker(file))
  if (!owner) return false
  await rm(marker(file), { force: true })
  // Never signal a PID from stale state. Removing the unique token also fences late starts.
  const pid = Number(owner.split(":")[1])
  const deadline = Date.now() + 5_000
  while (alive(pid)) {
    if (Date.now() >= deadline) throw new Error(`Service watchdog ${pid} did not exit`)
    await delay(25)
  }
  return true
}

export function stop(options: { readonly file: string }) {
  return locked(options.file, Effect.tryPromise(() => disarm(options.file)).pipe(Effect.andThen(Service.stop(options))))
}

async function arm(file: string) {
  const owner = await read(marker(file))
  if (owner && alive(Number(owner.split(":")[1]))) return
  const token = randomUUID()
  const [command, ...args] = selfCommand()
  if (owner !== undefined) await rm(marker(file), { force: true })
  await writeFile(marker(file), token, { mode: 0o600, flag: "wx" })
  try {
    const child = spawn(command, [...args, "service", "start"], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, SCODE_SERVICE_WATCHDOG: token },
    })
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject)
      child.once("spawn", resolve)
    })
    child.unref()
    const deadline = Date.now() + 15_000
    while ((await read(marker(file))) !== `${token}:${child.pid}`) {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() >= deadline)
        throw new Error("Service watchdog failed to start")
      await delay(25)
    }
  } catch (error) {
    await rm(marker(file), { force: true })
    throw error
  }
}

const enabled = Effect.fnUntraced(function* (endpoint: Endpoint) {
  const global = yield* Global.Service
  const api = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const flags = yield* Effect.tryPromise(() =>
    api.experimental.flag.get({ location: { directory: global.config } }, { signal: AbortSignal.timeout(5_000) }),
  )
  // An older, otherwise compatible service does not yet expose this default-on flag.
  return flags.data.service_watchdog !== false
})

export function start(options: Options, restart = false) {
  return locked(
    options.file,
    Effect.gen(function* () {
      let watch = true
      if (restart) {
        const automatic = yield* ServiceRestart.checkUpdate(options.file)
        const armed = yield* Effect.tryPromise(() => disarm(options.file))
        watch = !automatic || armed
        yield* Service.stop({ file: options.file, pty: automatic ? "handoff" : undefined })
      }
      const endpoint = yield* Service.ensure(options)
      if (watch) {
        if (yield* enabled(endpoint)) yield* Effect.tryPromise(() => arm(options.file))
        else yield* Effect.tryPromise(() => disarm(options.file))
      }
      return endpoint
    }),
  )
}

// Acknowledge startup on the original file handle only. A late child cannot recreate a
// revoked marker or overwrite its successor's token.
async function acknowledge(file: string, token: string) {
  await using handle = await open(marker(file), "r+")
  if ((await handle.readFile("utf8")) !== token) return false
  await handle.write(`:${process.pid}`)
  return true
}

export const monitor = Effect.fn("cli.service.watchdog")(function* (options: Options, token: string) {
  delete process.env.SCODE_SERVICE_WATCHDOG
  const global = yield* Global.Service
  if (process.platform === "win32" && RetainedImage.installed(global.home))
    yield* RetainedImage.retain(global.cache, "service")
  const file = options.file
  if (!(yield* Effect.tryPromise(() => acknowledge(file, token)))) return
  const owns = Effect.tryPromise(async () => (await read(marker(file))) === `${token}:${process.pid}`)
  // Avoid HTTP traffic on healthy services: probes can keep an idle server awake.
  const running = Effect.tryPromise(async () => {
    const registration = await read(file)
    if (!registration) return false
    const info = decode(registration)
    return Option.isSome(info) && alive(info.value.pid)
  })
  const recover = locked(
    file,
    Effect.gen(function* () {
      if (!(yield* owns) || (yield* running)) return
      yield* Service.ensure(options)
    }),
    true,
  )
  let next = 0
  let backoff = 1_000
  while (yield* owns) {
    if (Date.now() >= next && !(yield* running)) {
      yield* recover.pipe(Effect.catch((cause) => Effect.logWarning("Service recovery failed", { cause })))
      next = Date.now() + backoff
      backoff = Math.min(backoff * 2, 30_000)
    } else if (Date.now() > next + 30_000) {
      backoff = 1_000
    }
    yield* Effect.sleep(500)
  }
})
