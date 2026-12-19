import type { MarketplaceItem } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { createExtensionLoad, ExtensionLoadFailed } from "@/settings/extension-load"
import { SettingsList } from "@/settings/list"
import { SettingsSearchField } from "@/settings/search-field"
import { showToast } from "@/shell/notifications/toast"
import { installing, transition, type InstallState } from "./marketplace-machine"

const categories = {
  skill: { label: "settings.extensions.tab.skills", icon: "post-skill" },
  plugin: { label: "settings.extensions.tab.plugins", icon: "extensions" },
  mcp: { label: "settings.extensions.tab.mcps", icon: "mcp" },
} as const

export function Marketplace(props: { scope: string }) {
  const sdk = useServerSDK()
  const language = useLanguage()

  const catalog = createExtensionLoad({
    key: () => props.scope,
    task: (_, signal) => sdk.api.experimental.marketplace.list(undefined, { signal }),
  })

  const [filter, setFilter] = createStore({ query: "" })

  const items = createMemo(() => {
    const view = catalog.view()

    return view.status === "ready" ? view.value : []
  })

  const results = createMemo(() => {
    const query = filter.query.trim().toLowerCase()

    return items().filter((item) =>
      [item.title, item.id, item.description, item.type, language.t(categories[item.type].label)].some((text) =>
        text.toLowerCase().includes(query),
      ),
    )
  })

  const lifetime = new AbortController()
  const [state, setState] = createSignal<InstallState>({ status: "idle", issued: 0 })
  const active = () => installing(state())

  const install = async (item: MarketplaceItem) => {
    const previous = state()
    const next = transition(previous, { type: "install", id: item.id })

    if (next === previous || next.status !== "installing") return
    setState(next)
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)])

    const success = await sdk.api.experimental.marketplace.install({ id: item.id }, { signal }).then(
      () => true,
      () => false,
    )

    const current = state()
    const done = transition(current, { type: "finished", attempt: next.issued })

    if (done === current) return
    setState(done)
    catalog.invalidate()
    showToast({
      title: language.t(success ? "settings.marketplace.success" : "settings.marketplace.error", { title: item.title }),
    })
  }

  onCleanup(() => {
    setState((current) => transition(current, { type: "disposed" }))
    lifetime.abort()
  })

  return (
    <section class="settings-section" data-focus-scope>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h3 class="settings-extension-heading text-13-medium">{language.t("settings.marketplace.scope")}</h3>
        <SettingsSearchField
          active
          value={filter.query}
          placeholder={language.t("settings.marketplace.search")}
          onInput={(query) => setFilter("query", query)}
        />
      </div>
      <Show when={catalog.view().status === "loading"}>
        <Loader />
      </Show>
      <Show when={catalog.view().status === "error"}>
        <ExtensionLoadFailed
          message={language.t("settings.marketplace.failed")}
          retry={language.t("common.retry")}
          onRetry={catalog.retry}
        />
      </Show>
      <Show when={catalog.view().status === "ready" && !results().length}>
        <p class="text-13-regular text-v2-text-text-muted" role="status">
          {language.t(items().length ? "settings.marketplace.noResults" : "settings.marketplace.empty")}
        </p>
      </Show>
      <SettingsList variant="catalog">
        <For each={results()}>
          {(item) => (
            <div class="settings-extension-row">
              <div class="flex flex-col min-w-0 gap-1 [overflow-wrap:anywhere]">
                <div class="flex gap-2 items-center text-11-regular text-v2-text-text-muted">
                  <Icon name={categories[item.type].icon} size="small" class="shrink-0" />
                  {language.t(categories[item.type].label)}
                  <code dir="ltr">{item.id}</code>
                </div>
                <span dir="auto" class="text-13-medium">
                  {item.title}
                </span>
                <span dir="auto" class="text-13-regular text-v2-text-text-muted">
                  {item.description}
                </span>
              </div>
              <Show
                when={!item.installed}
                fallback={
                  <span class="inline-flex shrink-0 items-center gap-1 text-13-regular" role="status">
                    <Icon name="check" size="small" />
                    {language.t("settings.marketplace.installed")}
                  </span>
                }
              >
                <Button
                  variant="outline"
                  size="small"
                  class="shrink-0"
                  disabled={!!active()}
                  aria-busy={active() === item.id}
                  aria-label={language.t("settings.marketplace.action", { title: item.title })}
                  onClick={() => void install(item)}
                >
                  <Show when={active() === item.id} fallback={language.t("settings.marketplace.install")}>
                    <Loader />
                    {language.t("settings.marketplace.installing")}
                  </Show>
                </Button>
              </Show>
            </div>
          )}
        </For>
      </SettingsList>
    </section>
  )
}
