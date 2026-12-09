import { expect, test } from "bun:test"
import { ExecutionProxy } from "@opencode/util/execution-proxy"
import { GeminiActionMemory } from "../src/services/gemini-action-memory"
import { tmpdir } from "../../core/test/fixture/tmpdir"

test.each(["api-key", "code-assist"])(
  "%s: proxied compression keeps a local reference to original evidence",
  async (mode) => {
    await using tmp = await tmpdir("gemini-action-")
    using upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) =>
        Response.json({
          path: new URL(request.url).pathname,
          auth: request.headers.get("authorization"),
          body: await request.json(),
        }),
    })
    const dir = GeminiActionMemory.directory(tmp.path, "project")
    const proxy = await ExecutionProxy.start(
      `${upstream.url}provider`,
      GeminiActionMemory.editor(dir, "scode", {
        action_memory: { keywords: ["MOVE"], max_cues: 1, cue_chars: 10 },
        gemini: { model: "summary-only", prompt: "Preserve fixes" },
        max_output_tokens: 400,
      }),
    )
    try {
      const endpoint = mode === "api-key" ? "/v1beta/models/gemini:generateContent" : "/v1internal:generateContent"
      const exchange = { role: "model", parts: [{ text: "Fixed PlayerMove.Move" }] }
      const contents = [exchange, { role: "user", parts: [{ text: "Generate the updated <state_snapshot>." }] }]
      const input = {
        contents,
        systemInstruction: { parts: [{ text: "distilling chat history into a structured XML <state_snapshot>" }] },
      }
      const reply = await fetch(proxy.baseURL + endpoint, {
        method: "POST",
        headers: { authorization: "Bearer fixture" },
        body: JSON.stringify(mode === "api-key" ? input : { request: input }),
      })
      expect(reply.status).toBe(200)
      const echo = await reply.json()
      expect(echo.auth).toBe("Bearer fixture")
      expect(echo.path).toBe(
        "/provider" + (mode === "api-key" ? endpoint.replace("/gemini:", "/summary-only:") : endpoint),
      )
      if (mode === "code-assist") expect(echo.body.model).toBe("summary-only")
      const body = echo.body.request ?? echo.body
      expect(body.contents[0]).toEqual(exchange)
      expect(body.generationConfig.maxOutputTokens).toBe(400)
      expect(body.systemInstruction.parts[1].text).toContain("Preserve fixes")
      expect(body.contents[1].parts[1].text).toBe('Message lookup cues:\n1: "Fixed Play"')
      const reference = /scode recall ([0-9a-f]{64}) NUMBER/.exec(body.systemInstruction.parts[1].text)
      expect(reference).toBeTruthy()
      expect(JSON.parse(await GeminiActionMemory.recall(dir, reference![1], 1))).toEqual(exchange)
      const ordinary = { contents: [exchange] }
      const passthrough = await fetch(proxy.baseURL + endpoint, { method: "POST", body: JSON.stringify(ordinary) })
      const unchanged = await passthrough.json()
      expect(unchanged.path).toBe("/provider" + endpoint)
      expect(unchanged.body).toEqual(ordinary)
      const call = { role: "model", parts: [{ functionCall: { name: "read", args: { path: "Move.cs" } }, thoughtSignature: "preserve" }] }
      const result = { role: "user", parts: [{ functionResponse: { name: "read", response: { output: "Move() ".repeat(1500) } } }] }
      const tail = [exchange, { role: "user", parts: [{ text: "Check that fix" }] }, call, result]
      const step = { contents: [call, result, ...tail] }
      const stream = endpoint.replace(":generateContent", ":streamGenerateContent")
      const send = () => fetch(proxy.baseURL + stream + "?alt=sse", {
        method: "POST", body: JSON.stringify(mode === "api-key" ? step : { model: "original", request: step }),
      }).then((res) => res.json())
      const folded = await send()
      expect(folded.path).toBe("/provider" + stream)
      const projected = (folded.body.request ?? folded.body).contents
      expect(projected[0]).toEqual(call)
      expect(projected.slice(2)).toEqual(tail)
      const source = /scode recall ([0-9a-f]{64}) 2/.exec(projected[1].parts[0].functionResponse.response.output)
      expect(source).toBeTruthy()
      expect(JSON.parse(await GeminiActionMemory.recall(dir, source![1], 2))).toEqual(result)
      expect((await send()).body).toEqual(folded.body)
      expect((await fetch(new URL(endpoint, proxy.baseURL))).status).toBe(404)
    } finally {
      await proxy.close()
    }
  },
)
