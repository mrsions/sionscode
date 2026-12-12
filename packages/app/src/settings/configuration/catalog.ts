import { queryOptions, skipToken, useQuery, useQueryClient } from "@tanstack/solid-query"
import { createEffect, createMemo, onCleanup, type Accessor } from "solid-js"
import type { ServerSDK } from "@/runtime/server/client"

export function serverLabsQuery(sdk?: ServerSDK) {
  return queryOptions({
    queryKey: [sdk?.scope, "server-labs"],
    queryFn: sdk
      ? ({ signal }) =>
          sdk.api.experimental.settings.labs({}, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
      : skipToken,
    staleTime: 30_000,
    retry: false,
  })
}

export function useServerLabKeys(server: Accessor<ServerSDK | undefined>) {
  const query = useQuery(() => serverLabsQuery(server()))

  return createMemo(() => (query.isSuccess ? new Set(query.data.switches.map((item) => item.key)) : undefined))
}

// The global endpoint resolves the flag at the server's config directory; the current project can override it.
export function configurationCatalog(sdk?: ServerSDK) {
  return queryOptions({
    queryKey: [sdk?.scope, "settings-configuration-catalog"],
    queryFn: sdk
      ? ({ signal }) =>
          sdk.api.experimental.settings.catalog({}, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
      : skipToken,
    retry: false,
    staleTime: 30_000,
  })
}

export function useConfigurationFields(server: Accessor<ServerSDK | undefined>) {
  const client = useQueryClient()
  const query = useQuery(() => configurationCatalog(server()))
  createEffect(() => {
    const sdk = server()

    if (!sdk) return
    onCleanup(
      sdk.event.on("config.updated", () => {
        void client.invalidateQueries({ queryKey: configurationCatalog(sdk).queryKey }, { cancelRefetch: false })
      }),
    )
  })

  return () => (query.isSuccess ? query.data : undefined)
}
