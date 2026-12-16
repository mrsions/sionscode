import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query"
import { Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { Switch } from "@opencode/ui/switch"
import { useLanguage } from "@/runtime/i18n/language"
import type { ServerSDK } from "@/runtime/server/client"
import { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { SettingsRow } from "@/settings/row"
import { showToast } from "@/shell/notifications/toast"

export function ServerBoot(props: { server: ServerConnection.Any; action?: string }) {
  const global = useGlobal()

  return (
    <Show when={global.serverCtx(ServerConnection.key(props.server))?.sdk} keyed>
      {(sdk) => <BootSwitch sdk={sdk} action={props.action} />}
    </Show>
  )
}

function BootSwitch(props: { sdk: ServerSDK; action?: string }) {
  const language = useLanguage()
  const cache = useQueryClient()
  const queryKey = [props.sdk.scope, "service-boot"]
  const settings = props.sdk.api.experimental.settings

  const query = useQuery(() => ({
    queryKey,
    queryFn: ({ signal }) => settings.boot({ signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }),
    retry: false,
  }))

  const change = useMutation(() => ({
    mutationFn: (enabled: boolean) => settings.setBoot({ enabled }, { signal: AbortSignal.timeout(100_000) }),
    onSuccess: (data) => cache.setQueryData(queryKey, data),
    onError: (_, enabled) => {
      showToast({
        variant: "error",
        title: language.t("settings.server.boot.failed"),
        description: language.t("settings.server.boot.command", { value: String(enabled) }),
      })
      void cache.invalidateQueries({ queryKey })
    },
  }))

  return (
    <Show
      when={query.data}
      fallback={
        <Show when={query.isError}>
          <SettingsRow
            title={language.t("settings.server.boot.title")}
            description={language.t("settings.server.boot.unavailable")}
          >
            <Button size="small" variant="neutral" disabled={query.isFetching} onClick={() => void query.refetch()}>
              {language.t("common.retry")}
            </Button>
          </SettingsRow>
        </Show>
      }
    >
      {(status) => (
        <SettingsRow
          title={language.t("settings.server.boot.title")}
          description={language.t(
            status().disabled ? "settings.server.boot.disabled" : "settings.server.boot.description",
          )}
        >
          <Switch
            hideLabel
            data-action={props.action ?? "settings-service-boot"}
            checked={status().enabled}
            disabled={change.isPending || (status().disabled && !status().enabled)}
            onChange={(enabled) => change.mutate(enabled)}
          >
            {language.t("settings.server.boot.title")}
          </Switch>
        </SettingsRow>
      )}
    </Show>
  )
}
