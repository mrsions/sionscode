import { createMediaQuery } from "@solid-primitives/media"
import type { ServerRef } from "@opencode/plugin/gui"
import { resolveNativeSource } from "@opencode/util/native-path"
import { isMachinePath } from "@opencode/util/path"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { usePlatform } from "@/runtime/platform/platform"

export function useNativePathsSupported() {
  const platform = usePlatform()
  const narrow = createMediaQuery("(max-width: 767px)")

  const handheld =
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)

  return () => platform.platform === "desktop" || (!handheld && !narrow())
}

/** One resolver for project menus, settings and plugin file actions. */
export function useNativePaths() {
  const registry = useServers()
  const global = useGlobal()
  const platform = usePlatform()
  const language = useLanguage()

  const supported = useNativePathsSupported()
  const visible = () => supported() && registry.nativePaths.enabled()

  const resolve = (server: string, path: string, workspaceID?: string) => {
    const source = registry.list.find((conn) => ServerConnection.key(conn) === server)

    if (!source) return
    const launcher = registry.nativePaths.localServer()
    const desktop = platform.platform === "desktop" && !!platform.openPath

    if (!visible()) return

    if (!desktop && !launcher) return

    const local = launcher
      ? ServerConnection.key(launcher) === server
        ? registry.nativePaths.localMachine()
        : undefined
      : desktop && registry.local(source)
        ? "local"
        : undefined

    const target = resolveNativeSource(
      workspaceID && !isMachinePath(path) ? `${workspaceID}:${path}` : path,
      registry.nativePaths.mappings(server),
      local,
    )

    if (!target) return

    return { target, desktop, launcher, machine: registry.nativePaths.localMachine() }
  }

  const forServer = (server: string): NonNullable<ServerRef["nativePaths"]> => ({
    available: visible,
    async open(path, options) {
      const resolved = resolve(server, path, options?.workspaceID)

      if (!resolved) {
        const missingLauncher = platform.platform === "web" && !registry.nativePaths.localServer()
        throw new Error(language.t(missingLauncher ? "nativePaths.noLauncher" : "nativePaths.unavailable"))
      }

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
        {
          path: resolved.target,
          reveal: options?.reveal,
          machine: resolved.machine === "local" ? undefined : resolved.machine,
        },
        { signal: AbortSignal.timeout(8_000) },
      )
    },
  })

  return { forServer }
}
