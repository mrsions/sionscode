import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import worker from "../src/index"

type Env = Parameters<typeof worker.fetch>[1]
const origin = "https://ai.sions.kr"
const api = "/api/experimental/feedback"
const key = "close_worktree"

function fixture() {
  const db = new Database(":memory:")
  const dir = join(import.meta.dir, "../migrations")
  for (const file of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, file), "utf8"))
  function prepare(sql: string, values: (string | number)[] = []) {
    return {
      bind: (...args: (string | number)[]) => prepare(sql, args),
      first: async () => db.query(sql).get(...values),
      run: () => ({ results: db.query(sql).all(...values) }),
      all: async () => ({ results: db.query(sql).all(...values) }),
    }
  }
  const allow = { limit: async () => ({ success: true }) }
  const env = {
    DB: {
      prepare,
      batch: db.transaction((items: ReturnType<typeof prepare>[]) => items.map((item) => item.run())),
    },
    WRITES: allow,
    BALLOTS: allow,
    ACCESS_AUD: "feedback-admin",
    ACCESS_TEAM: "http://localhost",
  } as unknown as Env
  const request = (path: string, init?: RequestInit) => worker.fetch(new Request(origin + path, init), env)
  const cast = (id: number, choice: string, note = "", feature = key) => {
    const body = JSON.stringify({ key: feature, voter: id.toString(16).padStart(32, "0"), choice, note })
    return request(`${api}/vote`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) },
      body,
    })
  }
  return { db, env, request, cast, [Symbol.dispose]: () => db.close() }
}

test("a browser changes or retracts a single vote without exposing the survey, voter or note", async () => {
  using f = fixture()
  const first = await f.cast(1, "improve", "private note")
  expect(await first.json()).toEqual({ key, likes: 0, dislikes: 1, status: "option" })
  expect(first.headers.get("Access-Control-Allow-Origin")).toBe("*")
  const board = await f.request(api)
  const text = await board.text()
  expect(text).not.toContain("private note")
  expect(text).not.toContain("voter")
  expect(text).not.toContain("improve")
  expect(await (await f.request("/")).text()).not.toContain("private note")
  expect(f.db.query("SELECT voter, note FROM ballot").get()).toEqual({
    voter: expect.stringMatching(/^[0-9a-f]{64}$/),
    note: "private note",
  })
  await f.cast(1, "like")
  expect(await (await f.cast(1, "like")).json()).toEqual({ key, likes: 1, dislikes: 0, status: "option" })
  expect(await (await f.cast(1, "remove", "different")).json()).toEqual({
    key,
    likes: 0,
    dislikes: 1,
    status: "option",
  })
  expect(await (await f.cast(1, "clear")).json()).toEqual({ key, likes: 0, dislikes: 0, status: "option" })
  expect(f.db.query("SELECT COUNT(*) AS total FROM ballot").get()).toEqual({ total: 0 })
})

test("the threshold requires both a minimum and approval share, then stays promoted", async () => {
  using f = fixture()
  for (let i = 1; i < 20; i++) await f.cast(i, "like")
  expect(await (await f.cast(19, "like")).json()).toMatchObject({ likes: 19, status: "option" })
  for (let i = 21; i <= 26; i++) await f.cast(i, "optional")
  expect(await (await f.cast(20, "like")).json()).toEqual({ key, likes: 20, dislikes: 6, status: "option" })
  expect(await (await f.cast(26, "clear")).json()).toEqual({ key, likes: 20, dislikes: 5, status: "default" })
  expect(await (await f.cast(20, "improve")).json()).toMatchObject({ likes: 19, status: "default" })
})

test("rejects unknown features, invalid survey data, oversized notes and excessive writes", async () => {
  using f = fixture()
  for (const response of [
    await f.cast(1, "like", "", "unknown"),
    await f.cast(1, "bogus"),
    await f.cast(1, "other", "  "),
    await f.cast(1, "like", "private"),
    await f.cast(1, "improve", "가".repeat(501)),
  ])
    expect(response.status).toBe(400)
  f.env.WRITES.limit = async () => ({ success: false })
  expect((await f.cast(1, "like")).status).toBe(429)
  expect(f.db.query("SELECT * FROM ballot").all()).toHaveLength(0)
})

test("only the owner Access app can read escaped surveys and set same-origin decisions and rules", async () => {
  using f = fixture()
  const { privateKey, publicKey } = await generateKeyPair("RS256")
  const keySet = { keys: [{ ...(await exportJWK(publicKey)), kid: "owner" }] }
  using issuer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(keySet) })
  f.env.ACCESS_TEAM = issuer.url.origin
  const token = (aud: string) =>
    new SignJWT({ email: "owner@example.test" })
      .setProtectedHeader({ alg: "RS256", kid: "owner" })
      .setIssuer(f.env.ACCESS_TEAM)
      .setAudience(aud)
      .setExpirationTime("1h")
      .sign(privateKey)
  const headers = { "Cf-Access-Jwt-Assertion": await token(f.env.ACCESS_AUD), Origin: origin }
  const post = (path: string, values: Record<string, string>, source = origin) =>
    f.request(`/admin/${path}`, {
      method: "POST",
      headers: { ...headers, Origin: source },
      body: new URLSearchParams(values),
    })
  expect((await f.request("/admin")).status).toBe(403)
  expect((await f.request("/admin/decision", { method: "POST" })).status).toBe(403)
  expect(
    (await f.request("/admin", { headers: { "Cf-Access-Jwt-Assertion": await token("another-app") } })).status,
  ).toBe(403)
  const admin = await f.request("/admin", { headers })
  expect(admin.headers.get("Referrer-Policy")).toBe("same-origin")
  const values = { likes: "1", percent: "50" }
  expect((await post("policy", values, "null")).status).toBe(403)
  expect((await post("policy", values, "https://other.test")).status).toBe(403)
  await f.cast(1, "improve", "<script>alert(1)</script>")
  await f.cast(2, "like")
  const detail = () => f.request(`/admin?feature=${key}`, { headers }).then((r) => r.text())
  const page = await detail()
  expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
  expect(page).not.toContain("<script>")
  expect((await post("policy", { ...values, likes: "0" })).status).toBe(400)
  expect((await post("policy", values)).status).toBe(303)
  expect(await detail()).toContain('class="tag">기본 기능')
  expect(await (await f.cast(1, "like", "", "action_memory")).json()).toMatchObject({ status: "review" })
  for (const [decision, status] of [
    ["improve", "option"],
    ["remove", "removed"],
    ["optional", "option"],
    ["auto", "default"],
  ]) {
    expect((await post("decision", { feature: key, decision })).status).toBe(303)
    expect(await (await f.cast(2, "like")).json()).toMatchObject({ status })
  }
})
