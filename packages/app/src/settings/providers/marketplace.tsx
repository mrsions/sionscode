import type { MarketplaceItem } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { Key } from "@solid-primitives/keyed"
import { Show, createMemo, createSignal, createUniqueId, onCleanup, onMount } from "solid-js"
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

  const [filter, setFilter] = createStore({ query: "", contextHeight: "" })
  let context: HTMLDivElement | undefined

  const items = createMemo(() => {
    const view = catalog.view()

    return view.status === "ready" ? view.value : []
  })

  // Use the full catalog so a search that leaves just one match keeps its identifying ID.
  const titleKey = (item: MarketplaceItem) => item.title.normalize().trim().replace(/\s+/g, " ").toLowerCase()
  const byTitle = createMemo(() => Map.groupBy(items(), titleKey))

  const label = (item: MarketplaceItem) => {
    const group = byTitle().get(titleKey(item))

    if (!group || group.length === 1) return item.title

    return language.t("settings.marketplace.titleWithId", { title: item.title, id: item.id })
  }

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

  const progressId = createUniqueId()

  const pending = createMemo(() => {
    const id = active()

    if (!id || results().some((item) => item.id === id)) return

    const item = items().find((item) => item.id === id)

    return item ? label(item) : id
  })

  const install = async (item: MarketplaceItem) => {
    const previous = state()
    const next = transition(previous, { type: "install", id: item.id })

    if (next === previous || next.status !== "installing") return
    setState(next)
    const title = label(item)
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)])

    const success = await sdk.api.experimental.marketplace.install({ id: item.id }, { signal }).then(
      () => true,
      () => false,
    )

    const current = state()
    const done = transition(current, { type: "finished", attempt: next.issued })

    if (done === current) return

    // Keep the wrapped message's space until the user changes the search results.
    if (pending() && context) setFilter("contextHeight", getComputedStyle(context).height)

    setState(done)
    catalog.invalidate()
    showToast({
      className: "marketplace-result",
      variant: success ? "success" : "error",
      title: language.t(success ? "settings.marketplace.success" : "settings.marketplace.error"),
      description: success ? title : language.t("settings.marketplace.errorDetail", { title }),
    })
  }

  onCleanup(() => {
    setState((current) => transition(current, { type: "disposed" }))
    lifetime.abort()
  })

  return (
    <section class="settings-section settings-marketplace" data-focus-scope>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div ref={context} class="settings-marketplace-context" style={{ "min-height": filter.contextHeight }}>
          <Show when={!pending()}>
            <h3 class="settings-extension-heading text-13-medium">{language.t("settings.marketplace.scope")}</h3>
          </Show>
          <div id={progressId} role="status" aria-atomic="true">
            <Show when={pending()}>
              {(title) => (
                <div class="flex items-center gap-2">
                  <Loader />
                  <div class="min-w-0 [overflow-wrap:anywhere]">
                    <div class="text-13-medium">{language.t("settings.marketplace.progress", { title: title() })}</div>
                    <div class="text-12-regular text-v2-text-text-muted">{language.t("settings.marketplace.wait")}</div>
                  </div>
                </div>
              )}
            </Show>
          </div>
        </div>
        <SettingsSearchField
          active
          value={filter.query}
          placeholder={language.t("settings.marketplace.search")}
          onInput={(query) => setFilter({ query, contextHeight: "" })}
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
        <Key each={results()} by="id">
          {(item) => {
            let button: HTMLButtonElement | undefined

            const busy = () => active() === item().id

            const retainFocus = (status: HTMLSpanElement) => {
              // Only replace focus that is still on this install button when the catalog refreshes.
              if (button === document.activeElement) onMount(() => status.focus({ preventScroll: true }))
            }

            return (
              <div class="settings-extension-row">
                <div class="settings-marketplace-copy flex flex-col min-w-0 gap-1 [overflow-wrap:anywhere]">
                  <div class="flex gap-2 items-center text-11-regular text-v2-text-text-muted">
                    <Icon name={categories[item().type].icon} size="small" class="shrink-0" />
                    <span class="shrink-0">{language.t(categories[item().type].label)}</span>
                    <code dir="ltr">{item().id}</code>
                  </div>
                  <span dir="auto" class="text-13-medium">
                    {item().title}
                  </span>
                  <span dir="auto" class="settings-marketplace-description text-13-regular text-v2-text-text-muted">
                    {item().description}
                  </span>
                </div>
                <Show
                  when={!item().installed}
                  fallback={
                    <span
                      ref={retainFocus}
                      tabIndex={-1}
                      class="settings-marketplace-installed inline-flex shrink-0 items-center gap-1 text-13-regular"
                      role="status"
                    >
                      <Icon name="check" size="small" />
                      {language.t("settings.marketplace.installed")}
                    </span>
                  }
                >
                  <Button
                    ref={button}
                    variant="outline"
                    size="small"
                    class="settings-marketplace-install shrink-0"
                    disabled={!!active() && !busy()}
                    aria-disabled={!!active()}
                    aria-busy={busy()}
                    aria-describedby={pending() ? progressId : undefined}
                    aria-label={language.t("settings.marketplace.action", { title: label(item()) })}
                    onKeyDown={(event: KeyboardEvent) => {
                      if (event.key === "Enter" && event.repeat) event.preventDefault()
                    }}
                    onClick={() => void install(item())}
                  >
                    <Show when={busy()} fallback={language.t("settings.marketplace.install")}>
                      <Loader />
                      {language.t("settings.marketplace.installing")}
                    </Show>
                  </Button>
                </Show>
              </div>
            )
          }}
        </Key>
      </SettingsList>
    </section>
  )
}
