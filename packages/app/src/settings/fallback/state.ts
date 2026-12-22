import { useQuery, useQueryClient } from "@tanstack/solid-query"
import { createSignal, onCleanup } from "solid-js"
import type { ExperimentalFallbackConfigureInput } from "@opencode/client/promise"
import { useServerSDK } from "@/runtime/server/client"
import { useLanguage } from "@/runtime/i18n/language"
import { formatServerError } from "@/runtime/server/errors"
import { showToast } from "@/shell/notifications/toast"

import { saving, transition, writable, type State } from "./machine"

export function useFallbackSettings() {
  const sdk = useServerSDK()
  const language = useLanguage()
  const cache = useQueryClient()
  const key = [sdk.scope, "fallback-settings"]

  const query = useQuery(() => ({
    queryKey: key,
    queryFn: async ({ signal }) => (await sdk.api.experimental.fallback.settings({}, { signal })).data,
    staleTime: 15_000,
    refetchInterval: 60_000,
    retry: false,
  }))

  const [state, setState] = createSignal<State>("ready")
  const dispatch = (event: Parameters<typeof transition>[1]) => setState((current) => transition(current, event))
  const busy = () => saving(state())
  onCleanup(() => dispatch("dispose"))

  // In particular, keep write-only key inputs out of the query/mutation cache.
  async function save(input?: ExperimentalFallbackConfigureInput) {
    if (!writable(state())) return false
    dispatch("save")

    try {
      await cache.cancelQueries({ queryKey: key })
      const options = { signal: AbortSignal.timeout(45_000) }

      const response = input
        ? await sdk.api.experimental.fallback.configure(input, options)
        : await sdk.api.experimental.fallback.refresh({}, options)

      if (busy()) cache.setQueryData(key, response.data)
      else await cache.invalidateQueries({ queryKey: key })

      return busy()
    } catch (error) {
      if (busy())
        showToast({ title: language.t("common.requestFailed"), description: formatServerError(error, language.t) })

      return false
    } finally {
      dispatch("settled")
    }
  }

  return { query, busy, save }
}
