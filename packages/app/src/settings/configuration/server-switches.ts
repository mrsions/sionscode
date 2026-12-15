import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query"
import { createEffect, onCleanup } from "solid-js"
import type { ServerSDK } from "@/runtime/server/client"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import { errorMessage } from "@/shell/layout/helpers"
import { configurationCatalog, serverLabsQuery } from "./catalog"

// Graduated switches retain their stored values and revision checks on older servers.
export function useServerSwitches(server: () => ServerSDK | undefined) {
  const language = useLanguage()
  const cache = useQueryClient()
  const query = useQuery(() => serverLabsQuery(server()))

  createEffect(() => {
    const sdk = server()

    if (!sdk) return
    onCleanup(
      sdk.event.on("config.updated", () => {
        void cache.invalidateQueries({ queryKey: serverLabsQuery(sdk).queryKey })
      }),
    )
  })

  const change = useMutation(() => ({
    mutationFn: (input: { sdk: ServerSDK; key: string; enabled: boolean; revision: string }) =>
      input.sdk.api.experimental.settings.setLab(
        { key: input.key, enabled: input.enabled, revision: input.revision },
        { signal: AbortSignal.timeout(15_000) },
      ),
    onSuccess: (data, input) => {
      cache.setQueryData(serverLabsQuery(input.sdk).queryKey, data)
      void cache.invalidateQueries({ queryKey: configurationCatalog(input.sdk).queryKey })
    },
    onError: (error, input) => {
      showToast({ variant: "error", title: language.t("common.requestFailed"), description: errorMessage(error, "") })
      void cache.invalidateQueries({ queryKey: serverLabsQuery(input.sdk).queryKey })
    },
  }))

  return { query, change }
}
