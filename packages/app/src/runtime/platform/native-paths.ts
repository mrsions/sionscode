import type { ServerRef } from "@opencode/plugin/gui"
import { resolveNativePath } from "@opencode/util/native-path"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { usePlatform } from "./platform"

/** One resolver for project menus, settings and plugin file actions. */
export function useNativePaths() {
  const registry = useServers()
  const global = useGlobal()
  const platform = usePlatform()
  const language = useLanguage()

  const resolve = (server: string, path: string) => {
    const source = registry.list.find((conn) => ServerConnection.key(conn) === server)

    if (!source) return
    const launcher = registry.nativePaths.localServer()
    const desktop = platform.platform === "desktop" && !!platform.openPath

    if (!desktop && !launcher) return
    const local = launcher ? ServerConnection.key(launcher) === server : desktop && registry.local(source)
    const target = resolveNativePath(path, registry.nativePaths.mappings(server), local)

    if (!target) return

    return { target, desktop, launcher }
  }

  const forServer = (server: string): NonNullable<ServerRef["nativePaths"]> => ({
    available: (path) => !!resolve(server, path),
    async open(path, options) {
      const resolved = resolve(server, path)

      if (!resolved) throw new Error(language.t("nativePaths.unavailable"))

      if (resolved.desktop && platform.openPath) {
        if (options?.reveal && platform.revealPath) {
          const found = await platform.revealPath(resolved.target)

          if (!found) throw new Error(language.t("nativePaths.missing"))

          return
        }

        return platform.openPath(resolved.target, options?.app)
      }

      const client = resolved.launcher && global.serverCtx(ServerConnection.key(resolved.launcher))?.sdk.api

      if (!client) throw new Error(language.t("nativePaths.disconnected"))
      await client.experimental.nativePaths.open(
        { path: resolved.target, reveal: options?.reveal },
        { signal: AbortSignal.timeout(8_000) },
      )
    },
  })

  return { forServer }
}
