import type { ConnectionInfo, ModelFallbackAllowance } from "@opencode/client/promise"
import { useQueries } from "@tanstack/solid-query"
import { createMemo, type Accessor } from "solid-js"
import { useServerSDK } from "@/runtime/server/client"

export const connectionKey = (c: ConnectionInfo) => (c.type === "env" ? `env:${c.name}` : `credential:${c.id}`)

export const connectionLabel = (c: ConnectionInfo) => (c.type === "env" ? c.name : c.label)

export interface MeterSource {
  key: string
  label: string
  usage?: ModelFallbackAllowance
  pending?: boolean
  failed?: boolean
}

export type MeterWindow = ModelFallbackAllowance["windows"][number]

/** Fetch each credential once, even when many models use it, and keep provider-specific budgets in scope. */
export function useAllowances(
  connections: Accessor<readonly ConnectionInfo[]>,
  directory: Accessor<string | undefined>,
) {
  const sdk = useServerSDK()
  const ids = createMemo(() => [...new Set(connections().flatMap((c) => (c.type === "credential" ? [c.id] : [])))])

  const queries = useQueries(() => ({
    queries: ids().map((id) => {
      const path = directory()

      return {
        queryKey: [sdk.scope, "fallback-account-usage", path, id],
        queryFn: async ({ signal }: { signal: AbortSignal }) =>
          (
            await sdk.api.experimental.fallback.usage(
              { credentialID: id, location: path ? { directory: path } : undefined },
              { signal },
            )
          ).data,
        retry: false,
        staleTime: 60_000,
        refetchInterval: 60_000,
      }
    }),
  }))

  const byID = createMemo(() => new Map(ids().map((id, i) => [id, queries[i]])))

  return (connection: ConnectionInfo, provider?: { id: string; name: string }): MeterSource => {
    const query = connection.type === "credential" ? byID().get(connection.id) : undefined
    const data = query?.data

    return {
      key: `${provider?.id ?? ""}/${connectionKey(connection)}`,
      label: provider ? `${provider.name} / ${connectionLabel(connection)}` : connectionLabel(connection),
      usage:
        data && provider
          ? { ...data, windows: data.windows.filter((w) => !w.providerID || w.providerID === provider.id) }
          : data,
      pending: query?.isPending,
      failed: query?.isError || data?.status === "failed",
    }
  }
}

export const meterPercent = (w: MeterWindow) => (w.unit === "percent" ? w.remaining : w.percentRemaining)
