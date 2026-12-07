import { Option, Predicate, Schema } from "effect"
import { ServerConnection } from "@/runtime/server/registry"

export const SESSION_TABS_REMOVED_EVENT = "opencode:session-tabs-removed"

export type SessionTabsRemovedDetail = {
  server: ServerConnection.Key
  directory: string
  archivedProjectDirectory?: string
  sessionIDs: string[]
}

export function notifySessionTabsRemoved(input: SessionTabsRemovedDetail) {
  window.dispatchEvent(new CustomEvent(SESSION_TABS_REMOVED_EVENT, { detail: input }))
}

const decodeDetail = Schema.decodeUnknownOption(
  Schema.Struct({
    server: ServerConnection.Key,
    directory: Schema.String,
    archivedProjectDirectory: Schema.optionalKey(Schema.String),
    sessionIDs: Schema.Array(Schema.Unknown),
  }),
)

export function readSessionTabsRemovedDetail(event: Event): SessionTabsRemovedDetail | undefined {
  if (!(event instanceof CustomEvent)) return undefined

  const detail = decodeDetail(event.detail)

  if (Option.isNone(detail)) return undefined

  const sessionIDs = detail.value.sessionIDs.filter(Predicate.isString)

  if (sessionIDs.length === 0) return undefined

  return { ...detail.value, sessionIDs }
}
