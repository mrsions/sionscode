import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"
import { readFileSync, writeSync } from "node:fs"
import { track } from "./service-boot-process"

// A thread, not another CLI/PowerShell process. Its deadline and diagnostics must
// still run when another test blocks this Bun worker in a synchronous native call.
export async function watchdog(started: number, filename: string, diagnostics: boolean) {
  const worker = new Worker(import.meta.filename, {
    workerData: { serviceBoot: true, started, filename, diagnostics },
  })
  let readyResolve: () => void
  let readyReject: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })
  let startResolve: () => void
  let startReject: (error: Error) => void
  const attached = new Promise<void>((resolve, reject) => {
    startResolve = resolve
    startReject = reject
  })
  let done = false
  let doneResolve: (value: { expired: boolean }) => void
  let doneReject: (error: Error) => void
  const completed = new Promise<{ expired: boolean }>((resolve, reject) => {
    doneResolve = resolve
    doneReject = reject
  })
  // Setup errors can precede the caller awaiting these later lifecycle stages.
  void attached.catch(() => {})
  void completed.catch(() => {})
  worker.on("message", (message) => {
    if (message.kind === "ready") readyResolve()
    if (message.kind === "attached") startResolve()
    if (message.kind === "done") {
      done = true
      doneResolve({ expired: message.expired })
    }
  })
  const failure = () => {
    const error = new Error("PowerShell watchdog failed; cleanup cannot be confirmed")
    readyReject(error)
    startReject(error)
    doneReject(error)
  }
  worker.on("error", failure)
  worker.on("exit", () => {
    if (!done) failure()
  })
  await ready
  return {
    async start(pid: number) {
      worker.postMessage({ kind: "start", pid })
      await attached
    },
    async finish(failed: boolean) {
      if (!done) worker.postMessage({ kind: "finish", failed })
      return completed
    },
  }
}

if (!isMainThread && workerData?.serviceBoot) {
  const port = parentPort!
  const { started, filename, diagnostics } = workerData
  const trace = (stage: string) => {
    if (diagnostics) writeSync(2, `[service-boot] stage=${stage} t_ms=${Date.now() - started}\n`)
  }
  let owner: ReturnType<typeof track> | undefined
  let finished = false
  const timer = setTimeout(
    () => {
      trace(owner ? "deadline action_ms=26000 budget_ms=30000" : "deadline-before-pid")
      if (!owner) throw new Error("PowerShell PID was not registered; ownership cannot be confirmed")
      finish(true, true)
    },
    Math.max(0, started + 26_000 - Date.now()),
  )
  function finish(failed: boolean, expired: boolean) {
    if (finished) return
    finished = true
    clearTimeout(timer)
    try {
      owner?.cleanup(failed)
      if (failed && diagnostics) {
        for (const line of readFileSync(filename, "utf8").split(/\r?\n/)) {
          if (
            /^\[service-boot\] stage=(?:child-enter|child-exit code=-?\d+|handles stdin=\d+ stdout=\d+ stderr=\d+) pid=\d+(?: ppid=\d+)? t_ms=\d+$/.test(
              line,
            )
          )
            writeSync(2, line + "\n")
        }
      }
      port.postMessage({ kind: "done", expired })
    } finally {
      port.close()
    }
  }
  port.on("message", (message) => {
    if (message.kind === "start") {
      owner = track(message.pid, started + 28_500, trace)
      port.postMessage({ kind: "attached" })
    }
    if (message.kind === "finish") finish(message.failed, false)
  })
  port.postMessage({ kind: "ready" })
}
