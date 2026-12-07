import { Schema } from "effect"
import { Persistence } from "@/runtime/persistence/schema"

// Device-local storage, separate from server-owned settings: the same server has different mounts on each client.
export const NativePathsState = Persistence.struct({
  localServer: Schema.String,
  mappings: Persistence.record(
    Persistence.array(
      Persistence.struct({
        source: Schema.String,
        target: Schema.String,
      }),
    ),
  ),
})
