import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Tooltip } from "@opencode/ui/tooltip"
import { createMemo, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { meterPercent, type MeterSource, type MeterWindow } from "./usage"

const periods = ["5h", "week", "month"] as const

function AllowanceDetails(props: { sources: readonly MeterSource[] }) {
  const language = useLanguage()
  const time = (stamp: number) => new Date(stamp).toLocaleString(language.intl())

  const shared = createMemo(() => {
    const first = new Map<string, MeterSource>()

    for (const source of props.sources) {
      for (const window of source.usage?.windows ?? []) {
        if (window.shared && !first.has(window.shared)) first.set(window.shared, source)
      }
    }

    return first
  })

  function amount(w: MeterWindow) {
    const value = w.remaining.toLocaleString(language.intl(), { maximumFractionDigits: 4 })

    if (w.unit === "requests" || w.unit === "credits")
      return language.plural(`settings.fallback.${w.unit}`, w.remaining, { value })

    return w.unit === "percent" ? `${value}%` : `$${value}`
  }

  return (
    <div class="settings-fallback-tooltip">
      <Show when={props.sources.length} fallback={language.t("settings.fallback.unsupported")}>
        <For each={props.sources}>
          {(source) => (
            <div>
              <strong dir="auto">{source.label}</strong>
              <For each={periods}>
                {(period) => {
                  const windows = () => source.usage?.windows.filter((w) => w.name === period)

                  const empty = () => {
                    if (source.pending) return language.t("common.loading")

                    if (source.failed) return language.t("settings.fallback.failed")

                    return language.t("settings.fallback.unsupported")
                  }

                  return (
                    <div class="settings-fallback-reading">
                      <span>{language.t(`settings.fallback.window.${period}`)}</span>
                      <span>
                        <Show when={windows()?.length} fallback={empty()}>
                          <For each={windows()}>
                            {(w) => (
                              <span class="block">
                                <Show
                                  when={w.shared && shared().get(w.shared)?.key !== source.key}
                                  fallback={
                                    <>
                                      {w.providerID && `${w.providerID}: `}
                                      {w.category && `${language.t(`settings.fallback.category.${w.category}`)}: `}
                                      {language.t("settings.fallback.remaining", { amount: amount(w) })}
                                      <Show when={w.shared}> · {language.t("settings.fallback.shared")}</Show>
                                      <span class="block">
                                        {w.resetsAt === undefined
                                          ? language.t("settings.fallback.noReset")
                                          : language.t("settings.fallback.resets", { time: time(w.resetsAt) })}
                                      </span>
                                    </>
                                  }
                                >
                                  {language.t("settings.fallback.sharedWith", {
                                    name: shared().get(w.shared ?? "")?.label ?? "",
                                  })}
                                </Show>
                              </span>
                            )}
                          </For>
                        </Show>
                      </span>
                    </div>
                  )
                }}
              </For>
              <Show when={source.usage?.updatedAt}>
                {(stamp) => <small>{language.t("settings.fallback.updated", { time: time(stamp()) })}</small>}
              </Show>
              <Show when={source.failed && source.usage?.windows.length}>
                <small>{language.t("settings.fallback.stale")}</small>
              </Show>
            </div>
          )}
        </For>
      </Show>
    </div>
  )
}

/** The rings describe the leading account, never a sum across providers. The details include every reporting source. */
export function AllowanceGauges(props: { name: string; sources: readonly MeterSource[] }) {
  const language = useLanguage()
  const dialog = useDialog()
  const title = () => language.t("settings.fallback.usage", { name: props.name })
  const details = () => <AllowanceDetails sources={props.sources} />

  const description = () =>
    props.sources.length > 1 ? language.t("settings.fallback.leading", { name: props.sources[0].label }) : undefined

  const values = createMemo(() =>
    periods.map((period) => {
      const windows = props.sources[0]?.usage?.windows.filter((w) => w.name === period) ?? []
      const base = windows.filter((w) => w.category !== "premium")

      const known = (base.length ? base : windows).flatMap((w) => {
        const percent = meterPercent(w)

        return percent === undefined ? [] : [percent]
      })

      return known.length ? Math.max(0, Math.min(100, ...known)) : undefined
    }),
  )

  return (
    <Tooltip
      placement="top"
      openDelay={180}
      triggerTabIndex={-1}
      contentClass="settings-fallback-meter-popover"
      value={
        <>
          <strong>{title()}</strong>
          <AllowanceDetails sources={props.sources.slice(0, 1)} />
          <Show when={props.sources.length > 1}>
            <small>{language.t("settings.fallback.openAll")}</small>
          </Show>
        </>
      }
    >
      <button
        type="button"
        class="settings-fallback-gauges"
        aria-label={title()}
        onClick={() =>
          void dialog.show(() => (
            <Dialog fit>
              <DialogHeader>
                <DialogTitleGroup title={title()} description={description()} />
              </DialogHeader>
              <DialogBody>
                <div class="settings-fallback-dialog-scroll">{details()}</div>
              </DialogBody>
            </Dialog>
          ))
        }
      >
        <For each={periods}>
          {(period, index) => {
            const value = () => values()[index()]

            return (
              <span
                class="settings-fallback-gauge"
                data-unknown={value() === undefined || undefined}
                data-empty={value() === 0 || undefined}
                data-stale={props.sources[0]?.failed || undefined}
                aria-hidden="true"
              >
                <svg viewBox="0 0 28 28">
                  <circle class="settings-fallback-track" cx="14" cy="14" r="11" fill="none" stroke-width="2.5" />
                  <Show when={value() !== undefined && value()! > 0}>
                    <circle
                      class="settings-fallback-arc"
                      cx="14"
                      cy="14"
                      r="11"
                      pathLength="100"
                      fill="none"
                      stroke-width="2.5"
                      stroke-dasharray={`${value()} 100`}
                      transform="rotate(-90 14 14)"
                    />
                  </Show>
                </svg>
                <span>{language.t(`settings.fallback.short.${period}`)}</span>
              </span>
            )
          }}
        </For>
      </button>
    </Tooltip>
  )
}
