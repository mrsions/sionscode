import { createRemoteJWKSet, jwtVerify } from "jose"
import { catalog } from "./catalog"
import { dashboard, detail } from "./pages"
import { board, decide, hasVote, save, setPolicy, summary, surveys, type Decision, type Vote } from "./store"

interface Env {
  DB: D1Database
  WRITES: RateLimit
  BALLOTS: RateLimit
  ACCESS_TEAM: string
  ACCESS_AUD: string
}

const api = "/api/experimental/feedback"
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
}
const headers = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  // Same-origin form POSTs need a non-null Origin for the admin check below.
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
}

const keys = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

async function authorized(request: Request, env: Env) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion")
  if (!token || !env.ACCESS_AUD || !env.ACCESS_TEAM) return false
  const issuer = env.ACCESS_TEAM
  const jwks = keys.get(issuer) ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`))
  keys.set(issuer, jwks)
  const result = await jwtVerify(token, jwks, {
    issuer,
    audience: env.ACCESS_AUD,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "email"],
  }).catch(() => undefined)
  return typeof result?.payload.email === "string" && result.payload.email.length > 0
}

function html(page: string) {
  return new Response(page, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } })
}

function fail(status: number, publicApi = false) {
  return new Response(null, { status, headers: publicApi ? { ...headers, ...cors } : headers })
}

function json(value: unknown) {
  return Response.json(value, { headers: { ...headers, ...cors } })
}

function isVote(value: Partial<Vote> | null): value is Vote {
  if (!value || typeof value.key !== "string" || !catalog.has(value.key)) return false
  if (typeof value.voter !== "string" || !/^[0-9a-f]{32}$/.test(value.voter)) return false
  if (typeof value.note !== "string" || value.note.length > 500) return false
  switch (value.choice) {
    case "clear":
    case "like":
      return value.note === ""
    case "other":
      return !!value.note.trim()
    case "improve":
    case "optional":
    case "remove":
      return true
    default:
      return false
  }
}

async function vote(request: Request, env: Env) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json") return fail(415, true)
  const length = Number(request.headers.get("Content-Length"))
  if (!length || length > 4096) return fail(413, true)
  const ip = request.headers.get("CF-Connecting-IP") ?? "local"
  if (!(await env.WRITES.limit({ key: ip })).success) return fail(429, true)
  const body = await request.json<Partial<Vote>>().catch(() => null)
  if (!isVote(body)) return fail(400, true)
  const bytes = new TextEncoder().encode(`${body.key}:${body.voter}`)
  const hash = await crypto.subtle.digest("SHA-256", bytes)
  const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")
  if (body.choice !== "clear" && !(await hasVote(env.DB, body.key, digest))) {
    const fresh = await env.BALLOTS.limit({ key: `${ip}:${body.key}` })
    if (!fresh.success) return fail(429, true)
  }
  return json(await save(env.DB, { ...body, note: body.note.trim() }, digest))
}

function isDecision(value: FormDataEntryValue | null): value is Decision {
  return value === "auto" || value === "default" || value === "improve" || value === "optional" || value === "remove"
}

async function admin(request: Request, url: URL, env: Env) {
  if (!(await authorized(request, env))) return fail(403)
  if (request.method === "GET" && url.pathname === "/admin") {
    const key = url.searchParams.get("feature")
    const data = await board(env.DB)
    if (!key) return html(dashboard(data, true))
    const feature = data.features.find((item) => item.key === key)
    if (!feature) return fail(404)
    const page = Number(url.searchParams.get("page") ?? 1)
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) return fail(400)
    return html(detail(feature, await surveys(env.DB, key, page), page))
  }
  if (request.method !== "POST") return fail(405)
  if (request.headers.get("Origin") !== url.origin) return fail(403)
  const form = await request.formData().catch(() => null)
  if (!form) return fail(400)
  if (url.pathname === "/admin/policy") {
    const likes = Number(form.get("likes"))
    const percent = Number(form.get("percent"))
    if (!Number.isInteger(likes) || likes < 1 || likes > 1000000) return fail(400)
    if (!Number.isInteger(percent) || percent < 50 || percent > 100) return fail(400)
    await setPolicy(env.DB, { likes, percent })
    return Response.redirect(`${url.origin}/admin`, 303)
  }
  if (url.pathname === "/admin/decision") {
    const key = form.get("feature")
    const decision = form.get("decision")
    if (typeof key !== "string" || !catalog.has(key) || !isDecision(decision)) return fail(400)
    await decide(env.DB, key, decision)
    return Response.redirect(`${url.origin}/admin?feature=${encodeURIComponent(key)}`, 303)
  }
  return fail(404)
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname
    const publicApi = path === api || path === `${api}/vote`
    try {
      if (path === "/admin" || path.startsWith("/admin/")) return await admin(request, url, env)
      if (publicApi && request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors })
      if (request.method === "GET" && path === api) {
        const data = await board(env.DB)
        return json({ policy: data.policy, features: data.features.map(summary) })
      }
      if (request.method === "POST" && path === `${api}/vote`) return await vote(request, env)
      if (request.method === "GET" && path === "/") return html(dashboard(await board(env.DB), false))
      return fail(publicApi ? 405 : 404, publicApi)
    } catch {
      return fail(503, publicApi)
    }
  },
} satisfies ExportedHandler<Env>
