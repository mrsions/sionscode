import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { NativePaths } from "@opencode/core/native-paths"
import { AbsolutePath } from "@opencode/schema/schema"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { machinesEnabled } from "./machine"

export const makeNativePaths = Effect.gen(function* () {
  const global = yield* Global.Service
  const locations = yield* LocationServiceMap.Service
  const local = yield* NativePaths.make
  const remote = yield* NativePaths.makeRemote
  const machines = yield* machinesEnabled
  const enabled = Flag.enabled("native_paths").pipe(
    Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(global.config) }))),
    Effect.orElseSucceed(() => false),
  )

  return Effect.fn("NativePathsHandler.open")(
    function* (input: { path: string; reveal?: boolean; machine?: string }) {
      if (!(yield* enabled))
        return yield* new NativePaths.OpenError({
          message: "Enable native_paths in Settings → Experimental → Files & connected computers on this server.",
        })
      if (input.machine === undefined) return yield* local(input)
      if (!(yield* machines))
        return yield* new NativePaths.OpenError({
          message: "Enable machines in Settings → Experimental → Files & connected computers on this server.",
        })
      yield* remote({ ...input, machine: input.machine })
    },
    Effect.mapError((cause) => new ServiceUnavailableError({ service: "native-paths", message: cause.message })),
  )
})
