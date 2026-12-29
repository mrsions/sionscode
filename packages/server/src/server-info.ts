import { Context, Layer } from "effect"
import { networkInterfaces } from "node:os"
import type { ServerOptions } from "./options"

export class Service extends Context.Service<
  Service,
  {
    readonly urls: () => ReadonlyArray<string>
    readonly app: NonNullable<ServerOptions["app"]>
    readonly serviceUpdate?: ServerOptions["serviceUpdate"]
    readonly serviceBoot?: ServerOptions["serviceBoot"]
    readonly hostSettings?: ServerOptions["hostSettings"]
    readonly paths: { readonly tmp: string }
  }
>()("@opencode/server/ServerInfo") {}

export function layer(
  urls: () => ReadonlyArray<string>,
  tmp: string,
  app: ServerOptions["app"] = {},
  hostSettings?: ServerOptions["hostSettings"],
  serviceBoot?: ServerOptions["serviceBoot"],
  serviceUpdate?: ServerOptions["serviceUpdate"],
) {
  return Layer.succeed(Service, Service.of({ urls, app, paths: { tmp }, hostSettings, serviceBoot, serviceUpdate }))
}

export function connectionURLs(value: string, requestedHostname?: string) {
  const url = new URL(value)
  const hostname = requestedHostname ?? url.hostname
  const family = hostname === "0.0.0.0" ? "IPv4" : hostname === "::" || hostname === "[::]" ? "IPv6" : undefined
  if (family === undefined) return [value]

  const loopback = new URL(value)
  loopback.hostname = family === "IPv6" ? "[::1]" : "127.0.0.1"
  return [
    ...new Set([
      loopback.toString().replace(/\/$/, ""),
      ...Object.values(networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .filter((entry) => !entry.internal && entry.family === family)
        .map((entry) => {
          const result = new URL(value)
          result.hostname = family === "IPv6" ? `[${entry.address}]` : entry.address
          return result.toString().replace(/\/$/, "")
        }),
    ]),
  ]
}

export * as ServerInfo from "./server-info"
