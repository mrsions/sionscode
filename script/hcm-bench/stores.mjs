import assert from "node:assert/strict"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

// Keep the two upstream engines outside the application and its dependency graph.
export async function billion(home, history) {
  const { createCore, createInitialState, defaultConfig } = await import(
    pathToFileURL(join(home, "billion/kernel/src/index.ts")).href
  )
  const core = createCore()
  const config = defaultConfig(128000)
  const messages = history.map((m, i) => ({ id: `part${i}`, ...m }))
  const tokenCount = Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 4)
  const turn = core.processTurn({ messages, state: createInitialState(), config, tokenCount })
  const refs = turn.state.messageRefs.byRaw
  let state
  return {
    prepare(summary) {
      // This is a forced checkpoint of settled history, matching keep.tokens=0.
      // The new request has not arrived yet. Do not exercise automatic thresholds.
      const result = core.applyCompression({
        state: turn.state,
        config,
        messages,
        protectedMessageIds: new Set(),
        ranges: [{ startRef: refs[messages[0].id], endRef: refs[messages.at(-1).id], summary }],
      })
      assert.equal(result.result.blocksCreated, 1, JSON.stringify(result.result))
      state = result.state
      const rendered = core.processTurn({ state, config, messages, tokenCount }).messages
      const block = state.blocks[0]
      assert(rendered.some((m) => m.id === `acp_summary_${block.blockId}`))
      assert(!rendered.some((m) => m.contentType === "tool-result"))
      assert.deepEqual(
        block.effectiveMessageIds,
        messages.map((m) => m.id),
      )
      return { text: rendered.map((m) => m.text).join("\n"), block: block.blockId, parts: block.effectiveMessageIds }
    },
    name: "decompress",
    description: "Reopen the original messages in a compressed block. Available block: b1.",
    inputSchema: { type: "object", properties: { blockId: { type: "string" } }, required: ["blockId"] },
    async call({ blockId }) {
      const block = core.decompress(blockId, state)
      if (!block) return "Unknown block"
      const ids = new Set(block.effectiveMessageIds)
      return messages
        .filter((m) => ids.has(m.id))
        .map((m) => `${m.role}: ${m.text}`)
        .join("\n")
    },
  }
}

export async function contextMode(home, cwd) {
  const sdk = resolve("packages/core")
  const { Client } = await import(Bun.resolveSync("@modelcontextprotocol/client", sdk))
  const { StdioClientTransport } = await import(Bun.resolveSync("@modelcontextprotocol/client/stdio", sdk))
  const client = new Client({ name: "hcm-bench", version: "1" })
  const transport = new StdioClientTransport({
    command: "node",
    args: [join(home, "node_modules/context-mode/server.mjs"), "--agent", "codex"],
    cwd,
    env: { HOME: cwd, USERPROFILE: cwd, CONTEXT_MODE_DATA_DIR: join(cwd, "index") },
    stderr: "ignore",
  })
  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    const search = tools.find((t) => t.name === "ctx_search")
    assert(search && tools.some((t) => t.name === "ctx_index"))
    async function call(name, args) {
      const r = await client.callTool({ name, arguments: args })
      const text = r.content.map((item) => item.text).join("\n")
      assert(!r.isError, text.slice(0, 300))
      return text
    }
    return {
      prepare: (content, source = "assignment") => call("ctx_index", { source, content }),
      name: search.name,
      inputSchema: search.inputSchema,
      description:
        "Search the archived tool output. Use queries (a list of phrases) and optional offset for later matches.",
      call: (args) => call(search.name, args),
      close: () => client.close(),
    }
  } catch (e) {
    await client.close()
    throw e
  }
}

// Only expose the retrieval function. The model has no access to indexing,
// execution, answer keys, the grading process or other trials.
export function expose(store) {
  const path = "/" + crypto.randomUUID()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== path) return new Response(null, { status: 404 })
      if (req.method !== "POST") return new Response(null, { status: 405 })
      const { id, method, params } = await req.json()
      if (id === undefined) return new Response(null, { status: 202 })
      const reply = (result) => Response.json({ jsonrpc: "2.0", id, result })
      if (method === "initialize")
        return reply({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "bench", version: "1" },
        })
      if (method === "ping") return reply({})
      if (method === "tools/list") {
        const { name, description, inputSchema } = store
        return reply({ tools: [{ name, description, inputSchema }] })
      }
      if (method === "tools/call" && params.name === store.name) {
        try {
          const text = await store.call(params.arguments)
          return reply({ content: [{ type: "text", text }] })
        } catch (err) {
          return reply({ isError: true, content: [{ type: "text", text: err.message.slice(0, 300) }] })
        }
      }
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Not found" } })
    },
  })
  return {
    config: { type: "remote", protocol: "legacy", url: new URL(path, server.url).href, oauth: false, codemode: false },
    close: () => server.stop(true),
  }
}
