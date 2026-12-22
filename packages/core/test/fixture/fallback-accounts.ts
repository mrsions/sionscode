import { Integration } from "@opencode/core/integration"
import { Effect, Layer } from "effect"

/** Only reading and resolving connections is permitted in these request-local routing tests. */
export function fallbackAccounts(
  integration: Integration.Info,
  resolve: Integration.Interface["connection"]["resolve"],
) {
  const unused = () => Effect.die("Unexpected change to the integration or its active account")
  return Layer.mock(Integration.Service, {
    revision: () => 0,
    get: () => Effect.succeed(integration),
    list: () => Effect.succeed([integration]),
    connection: {
      active: () => Effect.succeed(integration.connections[0]),
      resolve,
      key: unused,
      external: unused,
      activate: unused,
      remove: unused,
      status: unused,
    },
    oauth: { connect: unused, status: unused, complete: unused, cancel: unused },
    command: { connect: unused, status: unused, cancel: unused },
  })
}
