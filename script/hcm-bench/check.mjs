import assert from "node:assert/strict"
import { join } from "node:path"
import { home } from "./fixtures.mjs"

export async function check({ prompt, test, entry_point }, completion) {
  if (typeof completion !== "string" || completion.length === 0) return "invalid-response"
  const child = Bun.spawn(
    ["node", "--permission", `--allow-fs-read=${join(home, "node_modules")}`, join(import.meta.dir, "python.mjs")],
    {
      cwd: home,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const stdout = new Response(child.stdout).text()
  const stderr = new Response(child.stderr).text()
  const limit = setTimeout(() => child.kill(), 15000)
  try {
    child.stdin.write(JSON.stringify({ prompt, test, entry_point, completion }))
    child.stdin.end()
    const exit = await child.exited
    if (child.signalCode) return "timeout"
    assert.equal(exit, 0, (await stderr).slice(-1000))
    return await stdout
  } finally {
    clearTimeout(limit)
  }
}
