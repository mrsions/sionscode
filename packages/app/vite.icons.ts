import { readFileSync } from "node:fs"
import type { Connect, Plugin } from "vite"
import manifest from "./manifest.json" with { type: "json" }
import { WEB_APP_ICONS, webAppIconAssets } from "./src/runtime/platform/web-app-icons.ts"

export function icons(channel: string): Plugin {
  const files = new Map<string, { fileName: string; source: string | Buffer; type: string }>()
  const classic = webAppIconAssets("classic", channel)

  const channelDirectory =
    classic.set === "prod" ? "../ui/src/assets/favicon" : `./src/assets/channel-icons/${classic.set}`

  let base = "/"

  const namedManifest: Connect.NextHandleFunction = (request, response, next) => {
    const url = URL.parse(request.url ?? "", "http://localhost")
    const file = url && files.get(url.pathname)
    const name = url?.searchParams.get("name")?.trim()

    if (!name || file?.type !== "application/manifest+json") return next()

    response.setHeader("Content-Type", file.type)
    response.setHeader("Cache-Control", "no-store")
    response.end(JSON.stringify({ ...JSON.parse(file.source.toString()), name, short_name: name }))
  }

  return {
    name: "opencode-app:icons",
    configResolved(config) {
      base = config.base

      const add = (fileName: string, source: string | Buffer, type: string) =>
        files.set(`${base}${fileName}`, { fileName, source, type })

      const read = (path: string) => readFileSync(new URL(path, import.meta.url))

      add("favicon.ico", read("../ui/src/assets/favicon/favicon.ico"), "image/x-icon")

      for (const icon of WEB_APP_ICONS) {
        const assets = webAppIconAssets(icon, channel)
        const directory = icon === "classic" ? channelDirectory : `./src/assets/web-app-icons/${icon}`
        const prefix = `icons/${assets.set}`
        const favicon = icon === "classic" ? "favicon.ico" : "favicon.png"
        add(`${prefix}/${favicon}`, read(`${directory}/${favicon}`), assets.faviconType)

        for (const name of ["apple-touch-icon.png", "web-app-manifest-192x192.png", "web-app-manifest-512x512.png"]) {
          add(`${prefix}/${name}`, read(`${directory}/${name}`), "image/png")
        }

        add(
          assets.manifest,
          JSON.stringify({
            ...manifest,
            id: base,
            start_url: base,
            scope: base,
            icons: manifest.icons.map((item) => ({ ...item, src: `${base}${prefix}${item.src}` })),
          }),
          "application/manifest+json",
        )
      }
    },
    generateBundle() {
      files.forEach((file) => this.emitFile({ type: "asset", fileName: file.fileName, source: file.source }))
    },
    configureServer(server) {
      server.middlewares.use(namedManifest)
      server.middlewares.use((request, response, next) => {
        const file = files.get(request.url?.split("?")[0] ?? "")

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
          .replace("%OPENCODE_FAVICON%", `${base}${classic.favicon}`)
          .replace("%OPENCODE_APPLE_TOUCH_ICON%", `${base}${classic.appleTouch}`)
      },
    },
  }
}
