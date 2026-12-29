import { createKeyed, type SetupContext } from "@opencode/plugin/gui"
import { showToast, toaster } from "@opencode/ui/toast"
import { onCleanup } from "solid-js"
import type definition from "./index"
import { transitionService, type ServiceEvent, type ServiceState } from "./service-machine"

/** Follow only the server hosting this web app. The registry and the install command stay on that host. */
export function serviceUpdates(ctx: SetupContext<typeof definition>) {
  const host = () =>
    ctx.servers
      .list()
      .map((id) => ctx.servers.get(id))
      .find((server) => {
        if (!server || !URL.canParse(server.url)) return false

        const url = new URL(server.url)

        return url.origin === location.origin && location.pathname.startsWith(url.pathname.replace(/\/?$/, "/"))
      })

  let current: ((version: string) => boolean) | undefined

  createKeyed(
    () => host()?.client,
    (client) => {
      let state: ServiceState = { status: "idle", offer: null }
      const lifetime = new AbortController()
      const signal = lifetime.signal
      const options = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
      const api = client.experimental.settings
      let toast: number | undefined
      let attempt = 0

      const dismiss = () => {
        if (toast !== undefined) toaster.dismiss(toast)
        toast = undefined
      }

      const show = (version: string) => {
        if (state.status === "disposed" || state.offer?.version !== version) return false

        dismiss()

        const offer = state.offer

        if (offer.state === "available") {
          toast = showToast({
            title: ctx.t("web.upgrade.title", { version }),
            description: ctx.t(offer.automatic ? "service.auto" : "service.notify"),
            persistent: true,
            actions: [
              {
                label: ctx.t("service.install"),
                variant: "primary",
                onClick: () => dispatch({ type: "install", version }),
              },
              {
                label: ctx.t(offer.automatic ? "service.keepSchedule" : "dialog.later"),
                variant: "secondary",
                onClick: "dismiss",
              },
            ],
          })
        } else {
          toast = showToast({
            title: ctx.t(`service.${offer.state}`, { version }),
          })
        }

        return true
      }

      const dispatch = (event: ServiceEvent) => {
        const step = transitionService(state, event)
        state = step.state

        for (const action of step.actions) {
          if (action === "dismiss") dismiss()

          if (action === "failed") showToast({ title: ctx.t("service.requestFailed") })

          if (action === "show" && state.status !== "disposed" && state.offer) show(state.offer.version)

          if (action === "read") {
            const id = ++attempt
            void api.update(options()).then(
              (offer) => id === attempt && dispatch({ type: "read", offer }),
              () => id === attempt && dispatch({ type: "read.failed" }),
            )
          }

          if (action === "install" && state.status === "requesting") {
            attempt++
            void api.requestUpdate({ version: state.offer.version }, options()).then(
              (offer) => dispatch({ type: "requested", offer }),
              () => dispatch({ type: "request.failed" }),
            )
          }
        }
      }

      const refresh = () => {
        if (document.visibilityState === "visible") dispatch({ type: "refresh" })
      }

      async function follow() {
        for await (const _event of client.event.subscribe({
          types: ["installation.update-available", "installation.updated", "config.updated"],
          signal,
        })) {
          if (signal.aborted) return
          refresh()
        }
      }

      current = show
      refresh()
      void follow().catch(refresh)
      document.addEventListener("visibilitychange", refresh, { signal })
      const interval = setInterval(refresh, 60_000)

      onCleanup(() => {
        current = undefined
        dispatch({ type: "dispose" })
        lifetime.abort()
        clearInterval(interval)
      })
    },
  )

  return (version: string) => current?.(version)
}
