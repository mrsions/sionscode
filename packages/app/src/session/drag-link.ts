import { Option, Schema } from "effect"
import { Session } from "@opencode/schema/session"
import { parseSessionMention } from "@opencode/util/session-mention"
import { ServerConnection } from "@/runtime/server/registry"
import { sessionURL } from "@/shell/routes/session"
import { useWebInteractions } from "@/settings/web-interactions"
import type { ComposerPrompt } from "@/composer/types"

export const sessionDragType = "application/x-sions-session"

const Payload = Schema.fromJsonString(Schema.Struct({ server: Schema.String, id: Schema.String, title: Schema.String }))

const decode = Schema.decodeUnknownOption(Payload)

export function createSessionDragSource(
  server: () => ServerConnection.Key,
  session: () => { id: string; title?: string } | undefined,
) {
  const enabled = useWebInteractions()

  return {
    get "data-session-href"() {
      if (!enabled("linkTooltips") && !enabled("linkMenu")) return
      const item = session()

      return item ? sessionURL(server(), item.id) : undefined
    },
    get draggable() {
      return enabled("sessionDrag") && !!session()
    },
    onDragStart(event: DragEvent) {
      const item = session()

      if (!enabled("sessionDrag") || !item || !event.dataTransfer) return
      event.stopPropagation()
      const href = sessionURL(server(), item.id)
      event.dataTransfer.effectAllowed = "copy"
      event.dataTransfer.setData(
        sessionDragType,
        JSON.stringify({ server: server(), id: item.id, title: item.title || item.id }),
      )
      event.dataTransfer.setData("text/uri-list", href)
      event.dataTransfer.setData("text/plain", href)
    },
  }
}

/** A same-server reference uses the existing mention format. Other servers retain their routable address. */
export function droppedSession(raw: string, server: ServerConnection.Key): ComposerPrompt[number] | undefined {
  const result = decode(raw)

  if (Option.isNone(result)) return
  const item = result.value

  if (!/^ses_[a-zA-Z0-9_-]+$/.test(item.id)) return
  const mention = parseSessionMention(item.id)

  if (item.server === server && mention) {
    return { type: "session", id: Session.ID.make(mention.id), content: `@${item.title}`, start: 0, end: 0 }
  }

  const href = sessionURL(ServerConnection.Key.make(item.server), item.id)

  return { type: "text", content: href, start: 0, end: 0 }
}
