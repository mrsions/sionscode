import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { useI18n } from "@opencode/ui/context/i18n"
import type { ContextUsageDecision, ContextUsageFold, ModelRef, SessionMessageInfo } from "@opencode/client/promise"
import { createKeyed, createLatest, type MountedSession, usePlugin } from "@opencode/plugin/gui"

type Target = { session: MountedSession; sessionID: string }

function Source(props: Target & { messageID: string }) {
  const ctx = usePlugin()
  const [open, setOpen] = createSignal(false)

  const source = createLatest(open, (_, signal) =>
    props.session.server.client.session.message.get(
      { sessionID: props.sessionID, messageID: props.messageID },
      { signal },
    ),
  )

  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary class="cursor-pointer break-all">{props.messageID}</summary>
      <Show when={open()}>
        <Show when={source.latest} fallback={ctx.t(source.error ? "inspect.failed" : "inspect.loading")}>
          {(message) => (
            <pre class="max-h-96 overflow-auto whitespace-pre-wrap break-all select-text">
              {JSON.stringify(message(), null, 2)}
            </pre>
          )}
        </Show>
      </Show>
    </details>
  )
}

function Fold(props: Target & { fold: ContextUsageFold }) {
  const ctx = usePlugin()
  const [open, setOpen] = createSignal(false)

  return (
    <details
      class="rounded-md border border-border-weak-base p-2"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary class="cursor-pointer break-words">
        <Show when={props.fold.goal}>
          {(goal) => <span class="block text-text-strong">{ctx.t("fold.goal", { goal: goal() })}</span>}
        </Show>
        {ctx.t(`fold.${props.fold.status}`)} · {props.fold.sourceIDs[0]} ·{" "}
        {ctx.t("fold.estimate", {
          before: props.fold.originalTokens,
          after: props.fold.replacementTokens,
        })}
      </summary>
      <Show when={open()}>
        <div class="mt-2 flex flex-col gap-2">
          <strong>{ctx.t("fold.replacement")}</strong>
          <pre class="whitespace-pre-wrap break-all select-text">{props.fold.replacement}</pre>
          <strong>{ctx.t("fold.sources")}</strong>
          <Show when={props.fold.goalID}>
            {(id) => <Source session={props.session} sessionID={props.sessionID} messageID={id()} />}
          </Show>
          <For each={props.fold.sourceIDs}>
            {(id) => <Source session={props.session} sessionID={props.sessionID} messageID={id} />}
          </For>
        </div>
      </Show>
    </details>
  )
}

function Decision(props: { value: ContextUsageDecision }) {
  const ctx = usePlugin()
  const i18n = useI18n()

  const costs = createMemo(() => {
    const { savingsUSD, rewriteUSD } = props.value

    if (savingsUSD === undefined || rewriteUSD === undefined) return

    const usd = new Intl.NumberFormat(i18n.locale(), {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 8,
    })

    return ctx.t("fold.costs", {
      count: props.value.reuseRequests,
      savings: usd.format(savingsUSD),
      cost: usd.format(rewriteUSD),
    })
  })

  return (
    <div class="flex flex-col gap-1 rounded-md border border-border-weak-base p-2">
      <strong class="text-text-strong">
        {ctx.t(props.value.apply ? "fold.apply" : "fold.hold", { tokens: props.value.savedTokens })}
      </strong>
      <div>{ctx.t(`fold.reason.${props.value.reason}`)}</div>
      <Show when={costs()}>{(text) => <div>{text()}</div>}</Show>
      <Show when={props.value.cacheUntil}>
        {(until) => <div>{ctx.t("fold.expiry", { time: new Date(until()).toLocaleTimeString(i18n.locale()) })}</div>}
      </Show>
    </div>
  )
}

function CacheCatalog(props: Target & { model?: ModelRef }) {
  const ctx = usePlugin()
  const [selectedProvider, selectProvider] = createSignal("")
  const [selectedModel, selectModel] = createSignal("")
  const location = () => (props.session.directory ? { directory: props.session.directory } : undefined)
  const providers = () => props.session.server.data.location.provider.list(location()) ?? []

  const provider = () =>
    providers().find((p) => p.id === (selectedProvider() || props.model?.providerID)) ?? providers()[0]

  const models = createMemo(
    () =>
      props.session.server.data.location.model
        .list(location())
        ?.filter((item) => item.providerID === provider()?.id && item.status !== "deprecated") ?? [],
  )

  const model = () => models().find((m) => m.id === (selectedModel() || props.model?.id)) ?? models()[0]

  const policy = createLatest(model, async (current, signal) => ({
    current,
    data: await props.session.server.client.experimental.session.cachePolicy(
      {
        sessionID: props.sessionID,
        providerID: current.providerID,
        modelID: current.id,
      },
      { signal },
    ),
  }))

  const currentPolicy = () => {
    const result = policy.latest

    if (result?.current.providerID === model()?.providerID && result?.current.id === model()?.id) return result?.data
  }

  return (
    <div class="flex flex-col gap-2">
      <div class="flex flex-wrap gap-2">
        <label>
          {ctx.t("stats.provider")}{" "}
          <select
            class="max-w-full"
            value={provider()?.id ?? ""}
            onChange={(e) => {
              selectProvider(e.currentTarget.value)
              selectModel("")
            }}
          >
            <For each={providers()}>{(item) => <option value={item.id}>{item.name}</option>}</For>
          </select>
        </label>
        <label>
          {ctx.t("stats.model")}{" "}
          <select class="max-w-full" value={model()?.id ?? ""} onChange={(e) => selectModel(e.currentTarget.value)}>
            <For each={models()}>{(item) => <option value={item.id}>{item.name}</option>}</For>
          </select>
        </label>
      </div>
      <div>
        {ctx.t("cache.providerTTL")}: {provider()?.settings?.cache?.ttl ?? ctx.t("cache.unknown")}
      </div>
      <Show when={currentPolicy()} fallback={ctx.t(policy.loading ? "inspect.loading" : "inspect.failed")}>
        {(p) => (
          <>
            <div>
              {ctx.t("cache.modelTTL")}: {p().ttl ?? ctx.t("cache.unknown")}
            </div>
            <div>{ctx.t(`cache.rule.${p().rule}`)}</div>
            <Show when={p().rule === "Warm"}>
              <div>
                {ctx.t("cache.policy", {
                  interval: (p().intervalMs ?? 0) / 1000,
                  duration: (p().durationMs ?? 0) / 1000,
                  limit: p().maxAttempts ?? ctx.t("cache.unlimited"),
                })}
              </div>
              <div>{ctx.t(`cache.activity.${p().activity ?? "requests"}`)}</div>
            </Show>
          </>
        )}
      </Show>
    </div>
  )
}

/** The usage tab mounts this for a single connected session. Inspector calls never count as warming activity. */
export function FoldInspector(props: Target & { last?: SessionMessageInfo; model?: ModelRef }) {
  const ctx = usePlugin()
  const i18n = useI18n()
  const [refresh, setRefresh] = createSignal(0)
  const [tick, setTick] = createSignal(1)
  const [catalog, setCatalog] = createSignal(false)

  const warming = createLatest(tick, (_, signal) =>
    props.session.server.client.experimental.session.warming({ sessionID: props.sessionID }, { signal }),
  )

  const revision = () => {
    const last = props.last
    const completed = last?.type === "assistant" ? last.time.completed : ""

    const ping = warming.latest?.attempts ? warming.latest.cacheUntil : ""

    return `${refresh()}:${ping}:${last?.id}:${completed}:${props.session.server.data.session.status(props.sessionID)}:${props.model?.providerID}:${props.model?.id}`
  }

  const folds = createLatest(revision, (_, signal) =>
    props.session.server.client.experimental.session.folds({ sessionID: props.sessionID }, { signal }),
  )

  // A quiet session can become cheap to fold without a history event. Check the server again at expiry.
  createKeyed(
    () => folds.latest?.decision?.cacheUntil,
    (until) => {
      const timeout = setTimeout(() => setRefresh((value) => value + 1), Math.max(0, until - Date.now()))

      onCleanup(() => clearTimeout(timeout))
    },
  )

  // Drafts can start and finish while the session stays idle. Reuse the server's shared event connection.
  createKeyed(
    () => props.session.server.client,
    (client) => {
      const controller = new AbortController()
      const { signal } = controller
      onCleanup(() => controller.abort())

      async function follow() {
        for await (const event of client.event.subscribe({
          types: ["session.folds.updated", "config.updated"],
          signal,
        })) {
          if (signal.aborted) return

          if (event.type === "session.folds.updated" && event.data.sessionID !== props.sessionID) continue

          setRefresh((value) => value + 1)
        }
      }

      void follow().catch((cause: unknown) => {
        if (!signal.aborted) console.error("[context] fold updates", cause)
      })
    },
  )

  // Preserve each open range and source while a draft or refresh replaces the server response.
  const byRange = createMemo(
    () =>
      new Map(
        folds.latest?.folds.map((fold) => [
          `${fold.status === "archived" ? "archived" : "active"}:${fold.sourceIDs[0]}`,
          fold,
        ]),
      ),
  )

  // A different session can extend this window without changing this session's transcript.
  const timer = setInterval(() => {
    if (document.hidden) return

    if (!warming.loading) setTick((value) => value + 1)
  }, 5000)

  onCleanup(() => clearInterval(timer))

  const time = (ms: number | null) => (ms === null ? "—" : new Date(ms).toLocaleTimeString(i18n.locale()))

  return (
    <section class="flex flex-col gap-3 text-12-regular text-text-base">
      <div class="flex items-center justify-between">
        <h3 class="text-14-medium text-text-strong">{ctx.t("fold.title")}</h3>
        <Button
          size="small"
          variant="ghost"
          onClick={() => {
            setRefresh((value) => value + 1)
            setTick((value) => value + 1)
          }}
        >
          {ctx.t("inspect.refresh")}
        </Button>
      </div>
      <Show when={!folds.error && folds.latest} fallback={ctx.t(folds.error ? "inspect.failed" : "inspect.loading")}>
        {(info) => (
          <>
            <Show when={!info().enabled}>
              <div>{ctx.t("fold.disabled")}</div>
            </Show>
            <div class="break-all">
              {ctx.t("fold.boundary", {
                count: info().messageCount,
                last: info().lastMessageID ?? "—",
                first: info().protectedFrom ?? "—",
              })}
            </div>
            <Show when={info().decision}>{(value) => <Decision value={value()} />}</Show>
            <Show when={info().preparing}>
              <div>{ctx.t("fold.preparing")}</div>
            </Show>
            <For each={Array.from(byRange().keys())} fallback={<div>{ctx.t("fold.empty")}</div>}>
              {(key) => <Fold fold={byRange().get(key)!} session={props.session} sessionID={props.sessionID} />}
            </For>
          </>
        )}
      </Show>
      <h3 class="text-14-medium text-text-strong">{ctx.t("cache.title")}</h3>
      <Show
        when={!warming.error && warming.latest}
        fallback={ctx.t(
          warming.error
            ? "inspect.failed"
            : warming.loading && warming.latest === undefined
              ? "inspect.loading"
              : "cache.idle",
        )}
      >
        {(w) => (
          <>
            <div>
              {w().providerID} / {w().modelID} · {ctx.t(`cache.status.${w().status}`)}
            </div>
            <div>
              {ctx.t("cache.live", { ttl: w().ttlMs / 1000, until: time(w().cacheUntil), next: time(w().nextAt) })}{" "}
              {ctx.t(w().ttlKnown ? "cache.declared" : "cache.assumed")}
            </div>
            <div>
              {ctx.t("cache.budget", {
                count: w().attempts,
                limit: w().maxAttempts ?? ctx.t("cache.unlimited"),
                until: time(w().until),
              })}
            </div>
            <div>{ctx.t(`cache.activity.${w().activity}`)}</div>
          </>
        )}
      </Show>
      <details onToggle={(event) => setCatalog(event.currentTarget.open)}>
        <summary class="cursor-pointer">{ctx.t("cache.catalog")}</summary>
        <Show when={catalog()}>
          <CacheCatalog session={props.session} sessionID={props.sessionID} model={props.model} />
        </Show>
      </details>
    </section>
  )
}
