import type { IntegrationInfo } from "@opencode/client/promise"
import { FallbackRanking } from "@opencode/util/fallback-ranking"
import { Button } from "@opencode/ui/button"
import { Menu } from "@opencode/ui/menu"
import { createMemo, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { AccountNameInput } from "../providers/account-name"
import type { ProviderAccount } from "../providers/accounts"
import { RowActions } from "./actions"
import { AllowanceGauges } from "./gauges"
import { FallbackOrder } from "./order"
import { useFallbackSettings } from "./state"
import { connectionKey, connectionLabel, useAllowances } from "./usage"

export function FallbackAccounts(props: {
  integration: IntegrationInfo
  directory?: string
  busy: boolean
  renaming?: string
  add: () => void
  rename: (account: ProviderAccount) => void
  saveName: (account: ProviderAccount, name: string) => Promise<boolean>
  closeName: () => void
  remove: (account: ProviderAccount) => void
}) {
  const settings = useFallbackSettings()
  const language = useLanguage()

  const ordered = createMemo(() =>
    FallbackRanking.ordered(
      props.integration.connections,
      settings.query.data?.accounts[props.integration.id] ?? [],
      connectionKey,
    ),
  )

  const byID = createMemo(() => new Map(ordered().map((c) => [connectionKey(c), c])))
  const label = (id: string) => connectionLabel(byID().get(id)!)
  const usage = useAllowances(ordered, () => props.directory)

  return (
    <div class="settings-fallback-accounts">
      <div class="settings-fallback-actions">
        <span class="settings-fallback-detail flex-1">{language.t("settings.fallback.accounts")}</span>
        <Button size="small" variant="ghost-muted" icon="plus" disabled={props.busy} onClick={props.add}>
          {language.t("settings.providers.account.add")}
        </Button>
      </div>
      <Show when={settings.query.isError}>
        <p role="status">{language.t("common.requestFailed")}</p>
      </Show>
      <FallbackOrder
        ids={ordered().map(connectionKey)}
        label={label}
        busy={props.busy || settings.busy() || !settings.query.data}
        change={(ids) => void settings.save({ accounts: { integrationID: props.integration.id, ids } })}
      >
        {(id) => {
          let trigger: HTMLButtonElement | undefined
          const connection = () => byID().get(id)!

          const account = () => {
            const c = connection()

            return c.type === "credential" ? c : undefined
          }

          const editing = () => !!account() && props.renaming === account()?.id

          return (
            <>
              <div class="settings-fallback-name">
                <Show
                  when={editing()}
                  fallback={
                    <span dir="auto" title={label(id)}>
                      {label(id)}
                    </span>
                  }
                >
                  <AccountNameInput
                    trigger={() => trigger}
                    value={label(id)}
                    onSave={(name) => props.saveName(account()!, name)}
                    onClose={props.closeName}
                  />
                </Show>
              </div>
              <AllowanceGauges name={label(id)} sources={[usage(connection())]} />
              <RowActions
                trigger={(el) => {
                  trigger = el
                }}
                name={label(id)}
                disabled={props.busy || !account()}
                rename={() => account() && props.rename(account()!)}
              >
                <Menu.Item onSelect={() => account() && props.remove(account()!)}>
                  {language.t("dialog.provider.accounts.remove")}
                </Menu.Item>
              </RowActions>
            </>
          )
        }}
      </FallbackOrder>
    </div>
  )
}
