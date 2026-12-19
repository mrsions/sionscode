// Child-process preload for the history and frecency oracle's completed-append tests.
// Hold the first append after writing an incomplete JSON line. A reader sees that actual partial file; a poll
// that instead waits for the writes lets the append finish. No timing window or machine load is needed.
import fs from "node:fs/promises"

const append = fs.appendFile
const file = Bun.file.bind(Bun)
const sleep = Bun.sleep.bind(Bun)
const ready = Promise.withResolvers<void>()
const release = Promise.withResolvers<void>()
let appending = false
let read = false

fs.appendFile = async (...args: Parameters<typeof fs.appendFile>) => {
  if (appending) return append(...args)
  appending = true
  const [path, data, ...options] = args
  const text = String(data)
  await append(path, text.slice(0, -3), ...options)
  ready.resolve()
  await release.promise
  await append(path, text.slice(-3), ...options)
}

Bun.file = ((...args: Parameters<typeof Bun.file>) => {
  const result = file(...args)
  const text = result.text.bind(result)
  result.text = async () => {
    // Frecency inspects the seed file once before updating; history snapshots its seed with readFileSync.
    if (!read && String(result.name).endsWith("frecency.jsonl")) {
      read = true
      return text()
    }
    await ready.promise
    const snapshot = await text()
    release.resolve()
    return snapshot
  }
  return result
}) as typeof Bun.file

Bun.sleep = ((...args: Parameters<typeof Bun.sleep>) => {
  if (appending) ready.promise.then(() => release.resolve())
  return sleep(...args)
}) as typeof Bun.sleep
