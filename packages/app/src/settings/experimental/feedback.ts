import { createSimpleContext } from "@opencode/ui/context"
import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { useSettings } from "../model"
import { useSettingsSurface } from "../surface"
import {
  decodeBoard,
  decodeFeature,
  folded,
  request,
  transition,
  view,
  type FeedbackEvent,
  type FeedbackState,
} from "./feedback-machine"

export const dashboard = "https://ai.sions.kr"

const url = `${dashboard}/api/experimental/feedback`

async function send(
  work: NonNullable<ReturnType<typeof request>>,
  preferences: ReturnType<typeof useSettings>["feedback"],
  signal: AbortSignal,
): Promise<FeedbackEvent> {
  const { attempt } = work

  const options: RequestInit = {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  }

  try {
    if (work.type === "loading") {
      const response = await fetch(url, options)

      if (!response.ok) return { type: "error", attempt, problem: "unavailable" }

      return { type: "loaded", attempt, features: decodeBoard(await response.json()).features }
    }

    const response = await fetch(`${url}/vote`, {
      ...options,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...work.vote, voter: preferences.voter(work.vote.key) }),
    })

    if (!response.ok) return { type: "error", attempt, problem: response.status === 429 ? "limited" : "unavailable" }

    return { type: "saved", attempt, feature: decodeFeature(await response.json()) }
  } catch {
    return { type: "error", attempt, problem: "unavailable" }
  }
}

export const { provider: FeedbackProvider, use: useFeedback } = createSimpleContext({
  name: "FeatureFeedback",
  init() {
    const settings = useSettings()
    const surface = useSettingsSurface()
    const preferences = settings.feedback
    const [state, setState] = createSignal<FeedbackState>({ type: "off" })
    const current = createMemo(() => view(state()))

    const active = createMemo(() => {
      if (!settings.ready() || !preferences.ready() || !settings.general.featureFeedback()) return
      const page = surface.view()

      if (page.type !== "root" || !["features", "experimental", "compaction"].includes(page.tab)) return

      return `${page.tab}:${page.server ?? ""}`
    })

    const dispatch = (event: FeedbackEvent) => {
      const previous = state()
      const next = transition(previous, event)

      if (next === previous) return

      batch(() => {
        const work = request(previous)

        if (event.type === "loaded") {
          for (const feature of event.features) preferences.update(feature.key, feature.status === "default")
        }

        if (event.type === "saved" && work?.type === "saving" && event.feature.key === work.vote.key) {
          preferences.record(work.vote.key, work.vote.choice)
          preferences.update(event.feature.key, event.feature.status === "default")
        }

        setState(next)
      })
    }

    createEffect(on(active, (page) => dispatch({ type: page ? "open" : "off" })))
    createEffect(
      on(
        () => request(state()),
        (work) => {
          if (!work) return
          const controller = new AbortController()

          onCleanup(() => controller.abort())
          void send(work, preferences, controller.signal).then(dispatch)
        },
      ),
    )
    onCleanup(() => dispatch({ type: "disposed" }))

    const hasHidden = createMemo(() => Array.from(current().board?.values() ?? []).some((item) => folded(item.status)))
    const target = createMemo(() => surface.view().target)

    return {
      dispatch,
      current,
      hasHidden,
      visible: (key: string, action: string) =>
        !folded(current().board?.get(key)?.status) || current().expanded || target() === action,
    }
  },
})
