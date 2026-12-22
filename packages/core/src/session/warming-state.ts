export * as WarmingState from "./warming-state.js"

import type { ContextUsage } from "@opencode/schema/context-usage"
import type { Session } from "@opencode/schema/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer } from "effect"
import type { PromptCache } from "./prompt-cache.js"

export type Window = { -readonly [P in keyof ContextUsage.Warming]: ContextUsage.Warming[P] }
type Entry = {
  owner: symbol
  location: Session.Info["location"]
  duration: number
  window: Window
  agent?: string
  variant?: string
}

/** One registry per host. Plugin instances own their timers; HTTP reads can inspect them without starting one. */
export const make = () => {
  const entries = new Map<Session.ID, Entry>()
  return {
    get(id: Session.ID, target?: PromptCache.Target) {
      const entry = entries.get(id)
      if (!entry) return null
      if (target && (entry.variant !== target.model.ref.variant || (target.agent && entry.agent !== target.agent)))
        return null
      return entry.window
    },
    set: (id: Session.ID, entry: Entry) => entries.set(id, entry),
    remove(id: Session.ID, owner: symbol) {
      if (entries.get(id)?.owner === owner) entries.delete(id)
    },
    close(owner: symbol) {
      for (const [id, entry] of entries) if (entry.owner === owner) entries.delete(id)
    },
    touch(session: Pick<Session.Info, "id" | "location">, now: number) {
      for (const [id, entry] of entries) {
        const w = entry.window
        if (w.activity === "requests" || now >= w.until) continue
        if (w.status !== "scheduled" && w.status !== "waiting" && w.status !== "sending") continue
        if (w.activity === "session" && session.id !== id) continue
        if (
          entry.location.directory !== session.location.directory ||
          entry.location.workspaceID !== session.location.workspaceID
        )
          continue
        w.until = Math.max(w.until, now + entry.duration)
      }
    },
  }
}

export class Service extends Context.Service<Service, ReturnType<typeof make>>()("@sions/WarmingState") {}
export const node = makeGlobalNode({ service: Service, layer: Layer.effect(Service, Effect.sync(make)), deps: [] })
