export * as OpenCode from "./client.js"

import { SharedEvents } from "../shared-events.js"
import { OpenCode } from "./generated/index.js"
import type { ClientOptions, RequestOptions } from "./generated/client.js"
import type { MessageListInput, SessionMessageGetInput } from "./generated/types.js"
import { makeRpc } from "./rpc.js"

export type { ClientOptions, RequestOptions } from "./generated/client.js"

const capability = "experimental-tool-display"

// Only UI clients opt into substituted copies. Exports, SDK consumers and
// permission prompts must see the actual tool arguments and results.
type ReadOptions = RequestOptions & { readonly mediaRefs?: false; readonly toolDisplay?: false }

function displayOptions(options?: ReadOptions) {
  if (options?.mediaRefs === false || options?.toolDisplay === false) return options
  const headers = new Headers(options?.headers)
  headers.append("X-OpenCode-Capabilities", capability)
  return { ...options, headers }
}

export function make(options: ClientOptions & { readonly toolDisplay?: boolean }) {
  const raw = OpenCode.make(options)
  const display = options.toolDisplay
  const events = SharedEvents.make((signal, onActivity) =>
    raw.event.subscribe(undefined, display ? displayOptions({ signal, onActivity }) : { signal, onActivity }),
  )
  return {
    ...raw,
    message: {
      ...raw.message,
      list: (input: MessageListInput, opts?: ReadOptions) =>
        raw.message.list(input, display ? displayOptions(opts) : opts),
    },
    session: {
      ...raw.session,
      message: {
        ...raw.session.message,
        get: (input: SessionMessageGetInput, opts?: ReadOptions) =>
          raw.session.message.get(input, display ? displayOptions(opts) : opts),
      },
    },
    rpc: Object.assign(makeRpc(raw, events), raw.rpc),
    event: events,
  }
}
