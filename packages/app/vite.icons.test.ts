import { expect, test } from "bun:test"
import { fetch } from "bun"
import { build, createServer } from "vite"
import { icons } from "./vite.icons"
import manifest from "./manifest.json" with { type: "json" }

test.each(["dev", "beta", "prod", "local"])("bundles %s app icons", async (channel) => {
  const result = await build({
    root: import.meta.dirname,
    configFile: false,
    logLevel: "silent",
    plugins: [
      icons(channel),
      {
        name: "icons-only-fixture",
        transformIndexHtml: {
          order: "pre",
          handler: (html) => html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, ""),
        },
      },
    ],
    build: { write: false, copyPublicDir: false },
  })

  if (!("output" in result)) throw new Error("Expected a single build output")

  await check(channel === "local" ? "dev" : channel, async (path) => {
    const file = result.output.find((file) => `/${file.fileName}` === path)

    if (file?.type !== "asset") throw new Error(`Missing asset: ${path}`)

    return new Uint8Array(Buffer.from(file.source))
  })
})

test("bundles app icons under a base path", async () => {
  const result = await build({
    root: import.meta.dirname,
    configFile: false,
    logLevel: "silent",
    base: "/opencode/",
    plugins: [
      icons("prod"),
      {
        name: "icons-only-fixture",
        transformIndexHtml: {
          order: "pre",
          handler: (html) => html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, ""),
        },
      },
    ],
    build: { write: false, copyPublicDir: false },
  })

  if (!("output" in result)) throw new Error("Expected a single build output")

  await check(
    "prod",
    async (path) => {
      const file = result.output.find((file) => `/${file.fileName}` === path)

      if (file?.type !== "asset") throw new Error(`Missing asset: ${path}`)

      return new Uint8Array(Buffer.from(file.source))
    },
    "/opencode/",
  )
})

test.each(["dev", "beta", "prod"])("serves %s app icons", async (channel) => {
  const server = await createServer({
    root: import.meta.dirname,
    configFile: false,
    logLevel: "silent",
    plugins: [icons(channel)],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: "127.0.0.1", port: 0, hmr: false, preTransformRequests: false, watch: null },
  })

  try {
    await server.listen()
    const url = server.resolvedUrls?.local[0]

    if (!url) throw new Error("Expected a local URL")

    const name = "작업 & Dev #1"

    for (const path of ["site.webmanifest", "icons/orbit/site.webmanifest"]) {
      const manifestURL = new URL(path, url)
      const original = await (await fetch(manifestURL)).json()
      manifestURL.searchParams.set("name", name)
      const named = await fetch(manifestURL)
      expect(named.headers.get("content-type")).toBe("application/manifest+json")
      expect(await named.json()).toEqual({ ...original, name, short_name: name })
    }

    await check(channel, async (path) => {
      const response = await fetch(new URL(path, url))
      expect(response.status).toBe(200)

      if (path.endsWith(".webmanifest")) expect(response.headers.get("content-type")).toBe("application/manifest+json")

      if (path.endsWith(".png")) expect(response.headers.get("content-type")).toBe("image/png")

      return new Uint8Array(await response.arrayBuffer())
    })
  } finally {
    await server.close()
  }
})

async function check(channel: string, read: (path: string) => Promise<Uint8Array>, base = "/") {
  const html = new TextDecoder().decode(await read("/index.html"))
  expect(html).toContain(`href="${base}favicon.ico?v=sions"`)
  expect(await read("/favicon.ico")).toEqual(await Bun.file(new URL("../ui/src/assets/favicon/favicon.ico", import.meta.url)).bytes())
  expect(html).toContain(`href="${base}icons/${channel}/apple-touch-icon.png"`)
  expect(html).toContain(`href="${base}site.webmanifest"`)
  expect(html).not.toContain("%OPENCODE_")

  const classic = channel === "prod" ? "../ui/src/assets/favicon" : `./src/assets/channel-icons/${channel}`

  for (const set of [channel, "terminal", "orbit", "sunrise", "prism"]) {
    const directory = set === channel ? classic : `./src/assets/web-app-icons/${set}`
    const path = set === channel ? "/site.webmanifest" : `/icons/${set}/site.webmanifest`
    const actual: typeof manifest = JSON.parse(new TextDecoder().decode(await read(path)))
    expect(actual.icons.some((icon) => icon.purpose === "maskable")).toBe(true)
    expect(actual).toEqual({
      ...manifest,
      id: base,
      start_url: base,
      scope: base,
      icons: manifest.icons.map((icon) => ({ ...icon, src: `${base}icons/${set}${icon.src}` })),
    })

    const files = [
      set === channel ? ["favicon.ico", 0] : ["favicon.png", 64],
      ["apple-touch-icon.png", 180],
      ["web-app-manifest-192x192.png", 192],
      ["web-app-manifest-512x512.png", 512],
    ] as const

    await Promise.all(
      files.map(async ([name, size]) => {
        const bytes = await read(`/icons/${set}/${name}`)
        expect(bytes).toEqual(await Bun.file(new URL(`${directory}/${name}`, import.meta.url)).bytes())

        if (size === 0) return
        const header = new DataView(bytes.buffer, bytes.byteOffset)
        expect(header.getUint32(16)).toBe(size)
        expect(header.getUint32(20)).toBe(size)
      }),
    )
  }
}
