export * as ExecutionProxy from "./execution-proxy.js"

import { randomUUID } from "node:crypto"
import http from "node:http"
import https from "node:https"
import { Transform } from "node:stream"

type BodyEditor = (body: Buffer) => Promise<Buffer | { body: Buffer; model: string }>

// A chunked upload can cross the limit halfway through. Flush it and stream the rest verbatim.
function editableBody(edit: BodyEditor, limit: number, selectModel: (model: string) => void) {
  const chunks: Buffer[] = []
  let size = 0
  return new Transform({
    transform(chunk: Buffer, _, done) {
      size += chunk.length
      if (size <= limit) chunks.push(chunk)
      else {
        for (const held of chunks) this.push(held)
        chunks.length = 0
        this.push(chunk)
      }
      done()
    },
    flush(done) {
      if (size > limit) return done()
      const original = Buffer.concat(chunks)
      edit(original).then(
        (result) => {
          if (Buffer.isBuffer(result)) return done(null, result)
          selectModel(result.model)
          done(null, result.body)
        },
        () => done(null, original),
      )
    },
  })
}

function headers(input: http.IncomingHttpHeaders) {
  const result = { ...input }
  for (const name of [
    ...(input.connection ?? "").split(","),
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "proxy-connection",
    "proxy-authorization",
    "proxy-authenticate",
    "host",
  ])
    delete result[name.trim().toLowerCase()]
  return result
}

/** One child-facing route with a fixed upstream. Pipe bytes without decoding JSON, compression, or SSE. */
export async function start(
  base: string,
  editor?: (path: string) => BodyEditor | undefined,
  maxEditBytes = 8 * 1024 * 1024,
) {
  const upstream = new URL(base)
  if (
    !["https:", "http:"].includes(upstream.protocol) ||
    upstream.username ||
    upstream.password ||
    upstream.search ||
    upstream.hash
  )
    throw new Error("Expected an HTTP(S) provider base URL without credentials, query, or fragment")
  const prefix = `/${randomUUID()}`
  const transport = upstream.protocol === "https:" ? https : http
  const server = http.createServer((incoming, outgoing) => {
    const path = incoming.url ?? ""
    if (!path.startsWith(prefix + "/") || incoming.headers.origin) {
      outgoing.writeHead(404).end()
      return
    }
    const forwarded = headers(incoming.headers)
    const edit =
      incoming.method === "POST" && !forwarded["content-encoding"] ? editor?.(path.slice(prefix.length)) : undefined
    if (edit) delete forwarded["content-length"]
    let target = path.slice(prefix.length)
    const forward = (source: NodeJS.ReadableStream) => {
      if (outgoing.destroyed) return
      const request = transport.request(
        upstream,
        {
          method: incoming.method,
          path: upstream.pathname.replace(/\/$/, "") + target,
          headers: forwarded,
        },
        (response) => {
          outgoing.writeHead(response.statusCode ?? 502, headers(response.headers))
          outgoing.flushHeaders()
          response.on("error", () => outgoing.destroy())
          response.pipe(outgoing)
        },
      )
      outgoing.on("close", () => request.destroy())
      incoming.on("error", () => request.destroy())
      request.on("error", () => {
        if (outgoing.headersSent) outgoing.destroy()
        else outgoing.writeHead(502).end("Provider connection failed")
      })
      source.pipe(request)
    }
    if (!edit) return forward(incoming)
    const body = editableBody(edit, maxEditBytes, (model) => {
      target = target.replace(
        /\/models\/[^/?]+:generateContent(?=\?|$)/u,
        `/models/${encodeURIComponent(model)}:generateContent`,
      )
    })
    // The model in a Gemini API URL is known only after inspecting a small compression body.
    // On overflow the transform starts forwarding immediately, preserving stream backpressure.
    body.once("readable", () => forward(body))
    incoming.on("error", () => body.destroy())
    outgoing.on("close", () => body.destroy())
    incoming.pipe(body)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Execution proxy has no TCP address")
  return {
    baseURL: `http://127.0.0.1:${address.port}${prefix}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
