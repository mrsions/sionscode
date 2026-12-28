import { existsSync } from "node:fs"
import { appendFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Flock } from "../../../util/src/flock"

const [registration, mode, delay] = process.argv.slice(2)
if (registration === undefined || mode === undefined) throw new Error("Missing service fixture arguments")
const absolute = path.resolve(registration)
const lockKey = `service-registration:${path.basename(absolute)}`
const lockOptions = {
  dir: path.join(path.dirname(absolute), "locks"),
  recoverDeadOwner: true,
  timeoutMs: 1_000,
  baseDelayMs: 10,
  maxDelayMs: 50,
}
if (mode === "registration-publish") {
  if (delay === undefined) throw new Error("Missing successor registration")
  const server = Bun.serve({ port: 0, fetch: () => new Response("successor alive") })
  const info = { ...JSON.parse(delay), pid: process.pid, url: server.url.toString() }
  let reported = false
  await Flock.withLock(
    lockKey,
    async () => {
      await writeFile(registration + ".successor.tmp", JSON.stringify(info), { mode: 0o600 })
      await rename(registration + ".successor.tmp", registration)
    },
    {
      ...lockOptions,
      onWait: () => {
        if (!reported) console.log("waiting")
        reported = true
      },
    },
  )
  console.log("published")
  for await (const _ of process.stdin) {
  }
  server.stop(true)
  process.exit(0)
}
if (mode === "registration-lock") {
  await Flock.withLock(
    lockKey,
    async () => {
      console.log("locked")
      for await (const _ of process.stdin) {
      }
    },
    lockOptions,
  )
  process.exit(0)
}
if (mode === "failed") process.exit(1)
if (mode === "stderr-failed") {
  process.stderr.write("x".repeat(16_384) + "\nactionable startup failure\n")
  process.exit(1)
}
if (mode === "record-start") {
  await writeFile(registration + ".started", "")
  process.exit(1)
}
if (mode === "environment") {
  await writeFile(registration + ".environment", process.env.OPENCODE_SERVICE_ENV_TEST ?? "")
  await writeFile(registration + ".handoff", process.env.OPENCODE_PTY_HANDOFF ?? "null")
}
if (mode === "signal") process.kill(process.pid, process.platform === "win32" ? "SIGTERM" : "SIGKILL")

let controlled = ""
if (mode === "controlled") {
  if (delay === "hold-start") {
    console.log("waiting to start")
    for await (const _ of process.stdin) {
    }
  }
  // Disposal may finish before a detached contender reaches its first instruction.
  if (!existsSync(path.dirname(registration))) process.exit(0)
  await appendFile(registration + ".starts", process.pid + "\n")
  const release = registration + `.release-${process.pid}`
  while (!(await Bun.file(release).exists())) {
    if (!existsSync(path.dirname(registration))) process.exit(0)
    await Bun.sleep(5)
  }
  controlled = await Bun.file(release).text()
  if (controlled === "fail") {
    process.stderr.write("actionable startup failure: storage initialization denied\n")
    process.exit(23)
  }
}

if (mode === "delayed" || mode === "delayed-failed" || mode === "coordinated" || mode === "coordinated-failed-loser") {
  await appendFile(registration + ".starts", process.pid + "\n")
  const owner = await writeFile(registration + ".owner", String(process.pid), { flag: "wx" })
    .then(() => true)
    .catch(() => false)
  if (!owner) {
    // Keep the coordinated probe alive until the winner publishes. Exiting sooner lets ensure
    // legitimately recruit another probe if registration takes longer than its backoff window.
    if (mode === "coordinated") while (!(await Bun.file(registration).exists())) await Bun.sleep(5)
    process.exit(mode === "coordinated-failed-loser" ? 1 : 0)
  }
  if (mode === "coordinated" || mode === "coordinated-failed-loser") {
    while ((await Bun.file(registration + ".starts").text()).trim().split("\n").length < 2) await Bun.sleep(10)
    if (mode === "coordinated-failed-loser") await Bun.sleep(Number(delay ?? 1_500))
  } else await Bun.sleep(Number(delay))
  if (mode === "delayed-failed") process.exit(1)
}

let requests = 0
let version = "test"
if (mode === "old" || mode === "handoff" || mode === "slow-handoff") version = "old"
if (mode === "incompatible") version = "1.9.0"
if (mode === "compatible" || mode === "delayed-compatible") version = "2.1.0-next.1"
const id = crypto.randomUUID()
const handoff = {
  directory: registration + ".daemon",
  instanceID: crypto.randomUUID(),
  ticket: crypto.randomUUID(),
  expiresAt: Date.now() + 30_000,
}
const server = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const pathname = new URL(request.url).pathname
    if (mode === "protocol" && pathname === "/api/experimental/persistent-pty/handoff") {
      await writeFile(registration + ".handoff-request", "")
      return Response.json({ handoff: null })
    }
    if (pathname === "/api/experimental/persistent-pty/handoff" && (mode === "handoff" || mode === "slow-handoff")) {
      if (request.method !== "POST" || request.headers.get("authorization") !== "Basic " + btoa("opencode:private"))
        return new Response(null, { status: 401 })
      // A handoff suspends running Code Mode scripts before answering, past the old 2-second request timeout.
      if (mode === "slow-handoff") await Bun.sleep(2_200)
      await writeFile(registration + ".prepared", JSON.stringify(handoff))
      return Response.json({ handoff })
    }
    if (pathname === "/api/experimental/persistent-pty/handoff" && mode === "handoff-broken")
      return new Response(null, { status: 500 })
    if (pathname !== "/api/info") return new Response(null, { status: 404 })
    if (mode === "protocol" && (await Bun.file(registration + ".missing-health").exists()))
      return new Response(null, { status: 404 })
    requests += 1
    if (mode === "starting") await writeFile(registration + ".status-request", "")
    if (mode === "hanging" || controlled === "hang") {
      await appendFile(registration + ".requests", process.pid + "\n")
      return new Promise<Response>(() => {})
    }
    if (mode === "modern" && requests === 1) {
      await writeFile(registration + ".first-request", "")
      while (!(await Bun.file(registration + ".release").exists())) await Bun.sleep(5)
      return new Response(null, { status: 503 })
    }
    if (mode === "starting" && !(await Bun.file(registration + ".release").exists()))
      return Response.json(
        { version, pid: process.pid, urls: [server.url.toString()], paths: { tmp: "/tmp/opencode" } },
        { status: 503 },
      )
    if (mode === "failed-owner")
      return Response.json(
        { version, pid: process.pid, urls: [server.url.toString()], paths: { tmp: "/tmp/opencode" } },
        { status: 500 },
      )
    return Response.json({
      version,
      pid: process.pid,
      urls: [server.url.toString()],
      paths: { tmp: "/tmp/opencode" },
    })
  },
})

// Install handlers before publishing: a test may signal as soon as the registration appears.
if (controlled !== "hang") {
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("SIGINT", () => void shutdown("SIGINT"))
}

await writeFile(
  registration + `.${id}.tmp`,
  JSON.stringify({
    id,
    version,
    url: server.url.toString(),
    pid: process.pid,
    password: "private",
  }),
  { mode: 0o600 },
)
await Flock.withLock(
  lockKey,
  async () => {
    await rename(registration + `.${id}.tmp`, registration)
    if ((mode === "hanging" || mode === "graceful") && delay === "hold-publication") {
      await writeFile(registration + ".published", "")
      while (!(await Bun.file(registration + ".release-publication").exists())) await Bun.sleep(5)
    }
  },
  lockOptions,
)
if (mode === "hanging" || mode === "graceful") await writeFile(registration + ".ready", "")

async function shutdown(signal?: NodeJS.Signals) {
  if (signal !== undefined) await writeFile(registration + ".signal", signal)
  // A lingering server unregisters on SIGTERM but keeps running, and holds its port, until killed.
  if (mode === "lingering") {
    await Flock.withLock(
      lockKey,
      async () => {
        const current = await Bun.file(registration)
          .json()
          .catch(() => undefined)
        if (current?.id === id) await rm(registration, { force: true })
      },
      lockOptions,
    )
    await writeFile(registration + ".unregistered", "")
    await Bun.sleep(Number(delay))
  }
  server.stop(true)
  process.exit()
}
