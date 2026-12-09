import type { ModelFallbackSettings } from "@opencode/client/promise"
import { FallbackRanking } from "@opencode/util/fallback-ranking"
import { uuid } from "@opencode/util/uuid"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Menu } from "@opencode/ui/menu"
import { createMemo, createSignal, For, Show } from "solid-js"
import { useIntegrations } from "@/providers/catalog/integrations"
import { useModels } from "@/providers/models/models"
import { useLanguage } from "@/runtime/i18n/language"
import { AccountNameInput } from "../providers/account-name"
import { RowActions } from "./actions"
import { AllowanceGauges } from "./gauges"
import { GroupEditor } from "./group-editor"
import { FallbackOrder } from "./order"
import type { useFallbackSettings } from "./state"
import { connectionKey, useAllowances, type MeterSource } from "./usage"

export function ModelTargets(props: {
  data: ModelFallbackSettings
  settings: ReturnType<typeof useFallbackSettings>
  directory?: string
}) {
  const language = useLanguage()
  const models = useModels()
  const dialog = useDialog()
  const integrations = useIntegrations(() => props.directory)
  const [renaming, setRenaming] = createSignal<string>()
  const layout = () => props.data.layout ?? FallbackRanking.emptyLayout
  const active = createMemo(() => models.activeIDs())
  const catalog = createMemo(() => new Map(models.list().map((m) => [`${m.provider.id}/${m.id}`, m])))
  const measurements = createMemo(() => FallbackRanking.measurements(active(), props.data.benchmarks))
  const targets = createMemo(() => FallbackRanking.targets(active(), props.data.order, measurements(), layout()))
  const byID = createMemo(() => new Map(targets().map((target) => [target.id, target.members])))
  const ids = createMemo(() => targets().map((target) => target.id))
  const groups = () => layout().groups

  const sourceName = (id: string) => {
    const model = catalog().get(id)

    return model ? `${model.provider.name} / ${model.name}` : id
  }

  const label = (id: string) => groups()[id]?.name ?? layout().labels[id] ?? sourceName(id)
  const concrete = (order: readonly string[]) => order.flatMap((id) => byID().get(id) ?? [])

  const orderedConnections = createMemo(
    () =>
      new Map(
        integrations
          .list()
          .map((group) => [
            group.id,
            FallbackRanking.ordered(group.connections, props.data.accounts[group.id] ?? [], connectionKey),
          ]),
      ),
  )

  const usage = useAllowances(
    () => [...orderedConnections().values()].flat(),
    () => props.directory,
  )

  const sources = (id: string) => {
    const result = new Map<string, MeterSource>()

    for (const member of byID().get(id) ?? []) {
      const provider = catalog().get(member)?.provider

      if (!provider) continue
      const connections = orderedConnections().get(provider.integrationID ?? provider.id) ?? []

      for (const connection of connections) {
        const source = usage(connection, provider)
        result.set(source.key, source)
      }

      if (!connections.length) result.set(provider.id, { key: provider.id, label: provider.name })
    }

    return [...result.values()]
  }

  const candidates = (groupID?: string) => {
    const taken = new Set(Object.entries(groups()).flatMap(([id, group]) => (id === groupID ? [] : group.members)))

    return active().filter((id) => !layout().excluded.includes(id) && !taken.has(id))
  }

  function editGroup(target?: string) {
    const group = target && groups()[target]
    const id = group && target ? target : `group:${uuid()}`
    void dialog.show(() => (
      <GroupEditor
        title={language.t(group ? "settings.fallback.group.edit" : "settings.fallback.group.new")}
        initial={group || { name: catalog().get(target ?? "")?.name ?? "", members: target ? [target] : [] }}
        available={candidates(id)}
        label={sourceName}
        busy={props.settings.busy()}
        save={(name, members) => props.settings.save({ edit: { type: "group", id, name, members } })}
      />
    ))
  }

  return (
    <section class="settings-section">
      <div class="settings-fallback-actions">
        <h3 class="settings-section-title flex-1">{language.t("settings.fallback.modelOrder")}</h3>
        <Button
          size="small"
          variant="ghost-muted"
          icon="plus"
          disabled={props.settings.busy() || candidates().length < 2}
          onClick={() => editGroup()}
        >
          {language.t("settings.fallback.group.new")}
        </Button>
      </div>
      <p>{language.t("settings.fallback.description")}</p>
      <div class="settings-fallback-actions" role="group" aria-label={language.t("settings.fallback.modelOrder")}>
        <For each={["performance", "price", "value", "custom"] as const}>
          {(preset) => (
            <Button
              variant={props.data.order.preset === preset ? "neutral" : "ghost-muted"}
              aria-pressed={props.data.order.preset === preset}
              disabled={props.settings.busy()}
              onClick={() =>
                void props.settings.save({ order: { preset, models: preset === "custom" ? concrete(ids()) : [] } })
              }
            >
              {language.t(`settings.fallback.preset.${preset}`)}
            </Button>
          )}
        </For>
      </div>
      <FallbackOrder
        ids={ids()}
        label={label}
        busy={props.settings.busy()}
        change={(ordered) => void props.settings.save({ order: { preset: "custom", models: concrete(ordered) } })}
      >
        {(id) => {
          let trigger: HTMLButtonElement | undefined
          const group = () => groups()[id]

          const detail = () => {
            if (group()) return (byID().get(id) ?? []).map(sourceName).join(" → ")
            const m = measurements()[id]

            const metrics = language.t("settings.fallback.metrics", {
              score: m?.score ?? "—",
              price: m?.price?.toLocaleString(language.intl(), { maximumFractionDigits: 4 }) ?? "—",
            })

            return layout().labels[id] ? `${sourceName(id)} · ${metrics}` : metrics
          }

          return (
            <>
              <div class="settings-fallback-name">
                <Show
                  when={renaming() === id}
                  fallback={
                    <span dir="auto" title={label(id)}>
                      {label(id)}
                    </span>
                  }
                >
                  <AccountNameInput
                    trigger={() => trigger}
                    ariaLabel={language.t("settings.fallback.targetName")}
                    value={label(id)}
                    onSave={(name) => props.settings.save({ edit: { type: "rename", id, name } })}
                    onClose={() => setRenaming(undefined)}
                  />
                </Show>
                <small title={detail()}>{detail()}</small>
              </div>
              <AllowanceGauges name={label(id)} sources={sources(id)} />
              <RowActions
                trigger={(el) => {
                  trigger = el
                }}
                name={label(id)}
                disabled={props.settings.busy()}
                rename={() => setRenaming(id)}
              >
                <Menu.Item disabled={!group() && candidates().length < 2} onSelect={() => editGroup(id)}>
                  {language.t(group() ? "settings.fallback.group.edit" : "settings.fallback.group.new")}
                </Menu.Item>
                <Show when={group()}>
                  <Menu.Item onSelect={() => void props.settings.save({ edit: { type: "ungroup", id } })}>
                    {language.t("settings.fallback.group.ungroup")}
                  </Menu.Item>
                </Show>
                <Menu.Item onSelect={() => void props.settings.save({ edit: { type: "remove", id } })}>
                  {language.t("settings.fallback.exclude")}
                </Menu.Item>
              </RowActions>
            </>
          )
        }}
      </FallbackOrder>
      <Show when={layout().excluded.length}>
        <details class="settings-fallback-excluded">
          <summary>{language.t("settings.fallback.excluded")}</summary>
          <For each={layout().excluded}>
            {(id) => (
              <div class="settings-fallback-actions">
                <span class="settings-fallback-name">{label(id)}</span>
                <Button
                  size="small"
                  variant="ghost-muted"
                  disabled={props.settings.busy()}
                  onClick={() => void props.settings.save({ edit: { type: "restore", id } })}
                >
                  {language.t("settings.fallback.restore")}
                </Button>
              </div>
            )}
          </For>
        </details>
      </Show>
    </section>
  )
}
