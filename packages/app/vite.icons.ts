import { readFileSync } from "node:fs"
import type { Connect, Plugin } from "vite"
import manifest from "./manifest.json" with { type: "json" }

export function icons(channel: string): Plugin {
  const selected = channel === "beta" || channel === "prod" ? channel : "dev"
  const prefix = `icons/${selected}`

  const directory = selected === "prod" ? "../ui/src/assets/favicon" : `./src/assets/channel-icons/${selected}`

  const favicon = {
    fileName: "favicon.ico",
    source: readFileSync(new URL("../ui/src/assets/favicon/favicon.ico", import.meta.url)),
    type: "image/x-icon",
  }

  const iconFiles = [
    "favicon.ico",
    "apple-touch-icon.png",
    "web-app-manifest-192x192.png",
    "web-app-manifest-512x512.png",
  ].map((name) => ({
    fileName: `${prefix}/${name}`,
    source: readFileSync(new URL(`${directory}/${name}`, import.meta.url)),
    type: name.endsWith(".ico") ? "image/x-icon" : "image/png",
  }))

  // Vite's resolved `base`, such as `/opencode/` for `vite build --base=/opencode/`.
  let base = "/"

  const webManifest = (name?: string) => ({
    fileName: "site.webmanifest",
    source: JSON.stringify({
      ...manifest,
      ...(name && { name, short_name: name }),
      id: base,
      start_url: base,
      scope: base,
      icons: manifest.icons.map((icon) => ({ ...icon, src: `${base}${prefix}${icon.src}` })),
    }),
    type: "application/manifest+json",
  })

  const files = () => [favicon, ...iconFiles, webManifest()]

  const namedManifest: Connect.NextHandleFunction = (request, response, next) => {
    const url = URL.parse(request.url ?? "", "http://localhost")

    if (url?.pathname !== `${base}site.webmanifest`) return next()

    const name = url.searchParams.get("name")?.trim()

    if (!name) return next()

    const file = webManifest(name)
    response.setHeader("Content-Type", file.type)
    response.setHeader("Cache-Control", "no-store")
    response.end(file.source)
  }

  return {
    name: "opencode-app:icons",
    configResolved(config) {
      base = config.base
    },
    generateBundle() {
      files().forEach((file) => this.emitFile({ type: "asset", fileName: file.fileName, source: file.source }))
    },
    configureServer(server) {
      server.middlewares.use(namedManifest)
      server.middlewares.use((request, response, next) => {
        const file = files().find((file) => `${base}${file.fileName}` === request.url?.split("?")[0])

        if (!file) return next()
        response.setHeader("Content-Type", file.type)
        response.end(file.source)
      })
    },
    configurePreviewServer(server) {
      server.middlewares.use(namedManifest)
    },
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        return html
          .replace("%OPENCODE_FAVICON%", `${base}${favicon.fileName}?v=sions`)
          .replace("%OPENCODE_APPLE_TOUCH_ICON%", `${base}${prefix}/apple-touch-icon.png`)
      },
    },
  }
}
