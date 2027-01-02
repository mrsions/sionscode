import { expect, test } from "bun:test"

test("preview keys are generated on demand and reused, never during module loading", async () => {
  // A fresh process keeps the import guard and crypto spy out of other auth tests.
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "--eval",
      `
import { expect, spyOn } from "bun:test"
import { Option } from "effect"

const crypto = await import("node:crypto")
const randomUUID = crypto.randomUUID
let loading = true
const random = spyOn(crypto, "randomUUID").mockImplementation(() => {
  if (loading) throw new Error("Disallowed operation called within global scope: randomUUID")
  return randomUUID()
})
const { ServerAuth } = await import("@opencode/server/auth")
loading = false
expect(random).not.toHaveBeenCalled()
const now = 1_800_000_000_000
const protectedConfig = { username: "opencode", password: Option.some("secret") }
const protectedTicket = ServerAuth.issueArtifactTicket(protectedConfig, "art_private", now)
expect(ServerAuth.verifyArtifactTicket(protectedTicket, "art_private", protectedConfig, now)).toBe(true)
expect(random).not.toHaveBeenCalled()
const config = { username: "opencode", password: Option.none() }
const ticket = ServerAuth.issueArtifactTicket(config, "art_first", now)
const next = ServerAuth.issueArtifactTicket(config, "art_second", now)
expect(ServerAuth.verifyArtifactTicket(ticket, "art_first", config, now)).toBe(true)
expect(ServerAuth.verifyArtifactTicket(next, "art_second", config, now)).toBe(true)
expect(ServerAuth.verifyArtifactTicket(ticket, "art_first", { ...config, password: Option.some("") }, now)).toBe(true)
expect(random).toHaveBeenCalledTimes(1)
`,
    ],
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(stderr).toBe("")
  expect(code).toBe(0)
})
