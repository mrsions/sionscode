import { createSimpleContext } from "@opencode/ui/context"
import { useQuery, useMutation, useQueryClient } from "@tanstack/solid-query"
import { batch, createEffect, on, onCleanup, useContext, type ParentProps } from "solid-js"
import { useServers } from "@/runtime/server/registry"
import { useServerCtx } from "@/runtime/server/runtime"
import { useWebSettingsProfiles, type ProfileValues } from "./state"
import { profileSpace, readProfiles } from "./sync"

type Write = { id: string; values: ProfileValues; name?: string; previous: string }

const transport = createSimpleContext({
  name: "WebSettingsProfileSync",
  init: (props: { profiles: NonNullable<ReturnType<typeof useWebSettingsProfiles>> }) => {
    const profiles = props.profiles
    const servers = useServers()
    const host = useServerCtx(() => servers.list.find(servers.current))
    const client = useQueryClient()
    const key = [profiles.server, "web-settings-profiles"]
    const lifetime = new AbortController()
    onCleanup(() => lifetime.abort())

    const query = useQuery(() => ({
      queryKey: key,
      enabled: profiles.enabled() && !!host(),
      refetchInterval: 10_000,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      refetchOnMount: true,
      retry: false,
      networkMode: "always",
      queryFn: ({ signal }) => {
        const sdk = host()?.sdk

        if (!sdk) throw new Error("Settings profile server unavailable")
        const deadline = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(15_000)])

        return readProfiles(profiles.cache, async (cursor) => {
          const { pages } = await sdk.api.experimental.space.sync(
            { spaces: [{ space: profileSpace, cursor }] },
            { signal: deadline },
          )

          if (!pages[0]) throw new Error("Missing settings profile page")

          return pages[0]
        })
      },
    }))

    createEffect(
      on(
        () => query.data,
        (next) => {
          if (next) profiles.replaceCache(next)
        },
      ),
    )

    const write = useMutation(() => ({
      retry: false,
      networkMode: "always",
      mutationFn: async (input: Write) => {
        const sdk = host()?.sdk

        if (!sdk || !profiles.enabled()) throw new Error("Settings profile server unavailable")
        const cursor = profiles.cache.cursor
        const fields = input.name ? { ...input.values, name: input.name } : input.values
        const rows = Object.fromEntries(Object.entries(fields).map(([key, value]) => [`${input.id}/${key}`, value]))
        await sdk.api.experimental.space.write(
          { changes: Object.entries(rows).map(([key, value]) => ({ space: profileSpace, key, value })) },
          { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]) },
        )

        return { cursor, rows }
      },
      onSuccess: async ({ cursor, rows }, input) => {
        if (lifetime.signal.aborted) return
        // A read started before this commit may still return the old rows.
        await client.cancelQueries({ queryKey: key })

        if (lifetime.signal.aborted) return
        // Replay from before the write: a poll may already have seen another device's later save to the same field.
        const next = { cursor, rows: { ...profiles.cache.rows, ...rows } }
        batch(() => {
          profiles.replaceCache(next)
          client.setQueryData(key, next)

          if (!input.name) profiles.acknowledge(input.id, input.values)

          if (input.name && profiles.enabled() && profiles.selected() === input.previous) profiles.select(input.id)
        })
        void client.invalidateQueries({ queryKey: key })
      },
    }))

    return {
      writable: () => !!host() && query.isSuccess && !write.isPending,
      failed: () => !host() || query.isError,
      loading: () => query.isPending && !!host(),
      saveFailed: () => write.isError,
      refresh: () => {
        if (host()) void query.refetch()
      },
      write: (id: string, values: ProfileValues, name?: string) =>
        write.mutateAsync({ id, values: { ...values }, name, previous: profiles.selected() }),
    }
  },
})

export function WebSettingsProfileSync(props: ParentProps) {
  const profiles = useWebSettingsProfiles()

  if (!profiles) return props.children

  return <transport.provider profiles={profiles}>{props.children}</transport.provider>
}

export const useProfileSync = () => useContext(transport.context)
