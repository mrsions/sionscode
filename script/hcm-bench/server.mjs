import assert from "node:assert/strict"
import { join, resolve } from "node:path"

export async function launch(root, arm, bridge, idleMinutes) {
  const password = crypto.randomUUID()
  const auth = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
  const config = {
    compaction: {
      background: false,
      keep: { tokens: 0 },
      ...(idleMinutes !== undefined && { action_memory: { idle_minutes: idleMinutes } }),
      summary: {
        prompt:
          "Write a short checkpoint: what remains to implement, where to find the original, and current status. Leave the full payload in the source.",
      },
    },
    ...(bridge && { mcp: { servers: { bench: bridge.config } } }),
  }
  const memory = arm === "hcm" || arm === "legacy"
  const flags = [
    memory ? "action_memory" : "-action_memory",
    arm === "hcm" ? "hcm_v2" : "-hcm_v2",
    "-catalog_discovery",
    "-full_codemode",
    "-codemode_agents",
    "-session_search",
    "-compaction_jobs",
    "-home_memory",
  ]
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(path|pathext|windir|systemroot|systemdrive|programfiles.*|comspec|temp|tmp|localappdata|appdata|lang|psmodulepath|number_of_processors|processor_architecture|os|user(name|domain))$/i.test(
        k,
      ),
    ),
  )
  const server = Bun.spawn(
    [process.execPath, "run", "src/index.ts", "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: resolve("packages/cli"),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...env,
        HOME: root,
        USERPROFILE: root,
        OPENCODE_TEST_HOME: root,
        OPENCODE_CONFIG_DIR: join(root, "config"),
        XDG_CACHE_HOME: join(root, "cache"),
        XDG_CONFIG_HOME: join(root, "xdg"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_STATE_HOME: join(root, "state"),
        OPENCODE_DB: ":memory:",
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_DISABLE_FILEWATCHER: "true",
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
        OPENCODE_FLAGS: flags.join(","),
        OPENCODE_SERVER_PASSWORD: password,
      },
    },
  )
  const logs = new Response(server.stderr).text()
  const close = async () => {
    server.stdin.end()
    server.kill()
    await server.exited
  }
  try {
    let url,
      output = ""
    for await (const chunk of server.stdout) {
      output += Buffer.from(chunk).toString()
      url = output.match(/"url":"(http:\/\/127\.0\.0\.1:\d+)"/)?.[1]
      if (url) break
    }
    if (!url) throw Error("Server startup failed: " + (await logs).replaceAll(password, "***").slice(-360))
    async function request(path, data) {
      const r = await fetch(url + "/api/" + path, {
        headers: { ...auth, "content-type": "application/json" },
        signal: AbortSignal.timeout(180000),
        ...(data !== undefined && { method: "POST", body: JSON.stringify(data) }),
      })
      if (path === "credential") {
        assert(r.ok, `Login: HTTP ${r.status}`)
        await r.arrayBuffer()
        return
      }
      const text = await r.text()
      if (!r.ok) throw Error(`${path}: HTTP ${r.status} ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : null
    }
    const value = process.env.HCM_BENCH_CREDENTIAL
      ? JSON.parse(process.env.HCM_BENCH_CREDENTIAL)
      : { type: "key", key: process.env.OPENAI_API_KEY }
    assert(value.key || value.access, "An OpenAI test credential is required")
    await request("credential", { integrationID: "openai", label: "bench", activate: true, value })
    const turn = async (id, action, data) => {
      const start = Date.now()
      await request(`session/${id}/${action}`, data)
      await request(`experimental/session/${id}/wait`, {})
      const ms = Date.now() - start
      const messages = await request(`session/${id}/message?order=desc&limit=100`)
      return { ms, list: messages.data.reverse() }
    }
    const updates = async () => {
      const response = await fetch(url + "/api/event?types=session.folds.updated", {
        headers: auth,
        signal: AbortSignal.timeout(360000),
      })
      assert(response.ok && response.body)
      return {
        async next() {
          let text = ""
          for await (const chunk of response.body) {
            text += Buffer.from(chunk).toString()
            if (text.includes("session.folds.updated")) return Date.now()
          }
          throw new Error("Missing session.folds.updated")
        },
      }
    }
    const folds = async (id) => (await request(`experimental/session/${id}/folds`)).data
    return { close, turn, folds, updates, load: (body) => request("experimental/session/import", body) }
  } catch (e) {
    await close()
    throw e
  }
}
