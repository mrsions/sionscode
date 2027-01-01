import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client"
import { createClientConnection, createPersistentPtyClient } from "@opencode/client/solid"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { onCleanup } from "solid-js"
import { createSimpleContext } from "./helper"
import { createMediaCache } from "../util/media"
import { useLog } from "./log"

type ManagedService = {
  reconnect: (signal: AbortSignal) => Promise<{
    api: OpenCodeClient
    pluginApi?: OpenCodeClient
    url?: string
    headers?: Record<string, string>
  }>
  restart: () => Promise<void>
}

type ClientEventMap = { [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }

export const {
  use: useClient,
  provider: ClientProvider,
  context: ClientContext,
} = createSimpleContext({
  name: "Client",
  init: (props: {
    api: OpenCodeClient
    pluginApi?: OpenCodeClient
    url?: string
    headers?: Record<string, string>
    service?: ManagedService
    reconnectDelay?: number
  }) => {
    const log = useLog({ component: "client" })
    const service = props.service
    const events = createGlobalEmitter<ClientEventMap>()
    let api = props.api
    let raw = props.pluginApi ?? api
    // Plugins may retain the client, a namespace, or a method across a managed reconnect.
    // Resolve each call against the current raw client without opening another event stream.
    function follow<T extends object>(current: () => T): T {
      const cache = new Map<PropertyKey, unknown>()
      return new Proxy(current(), {
        get(_, key) {
          // eslint-disable-next-line no-restricted-globals -- Proxy reflection forwards arbitrary SDK namespaces without widening their public types.
          const value = Reflect.get(current(), key)
          if (typeof value !== "function" && (typeof value !== "object" || value === null)) return value
          if (!cache.has(key))
            // SAFETY: this property was checked above and SDK namespace/method types are stable across reconnects.
            cache.set(
              key,
              // eslint-disable-next-line no-restricted-globals -- Resolve the property again so retained methods use the current client.
              follow(() => Reflect.get(current(), key) as object),
            )
          return cache.get(key)
        },
        apply(_, receiver, args) {
          const fn = current()
          if (typeof fn !== "function") throw new TypeError("Client method is not callable")
          // eslint-disable-next-line no-restricted-globals -- Invoke the current callable target of this forwarding Proxy.
          return Reflect.apply(fn, receiver, args)
        },
      })
    }
    const pluginApi = follow(() => raw)
    let url = props.url
    let headers = props.headers
    let persistentPty = url ? createPersistentPtyClient(api, { url }) : undefined
    const media = createMediaCache(() => api)

    const connection = createClientConnection(api, {
      reconnectDelay: props.reconnectDelay,
      reconnect: service
        ? async (signal) => {
            const next = await service.reconnect(signal)
            api = next.api
            raw = next.pluginApi ?? next.api
            if (next.url) url = next.url
            headers = next.headers
            if (url) persistentPty = createPersistentPtyClient(api, { url })
            return api
          }
        : undefined,
      onEvent(event) {
        events.emit(event.type, event)
      },
      log,
    })

    onCleanup(() => {
      events.clear()
    })

    return {
      get api() {
        return api
      },
      pluginApi,
      get url() {
        return url
      },
      get headers() {
        return headers
      },
      get persistentPty() {
        if (!persistentPty) throw new Error("Persistent terminal server endpoint is unavailable")
        return persistentPty
      },
      event: {
        on: events.on,
        listen: events.listen,
      },
      connection,
      media,
      restart: service?.restart,
    }
  },
})
