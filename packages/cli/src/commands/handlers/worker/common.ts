import path from "node:path"
import { Effect, Option } from "effect"
import { Global } from "@opencode/util/global"
import { EffectFlock } from "@opencode/util/effect-flock"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"

export const layer = LayerNode.compile(LayerNode.group([EffectFlock.node, CrossSpawnSpawner.node]))

export const directory = Effect.fnUntraced(function* (value: Option.Option<string>) {
  const global = yield* Global.Service
  return path.resolve(Option.getOrElse(value, () => path.join(global.state, "worker")))
})

export const lock = Effect.fnUntraced(function* (directory: string) {
  const flock = yield* EffectFlock.Service
  yield* flock
    .acquire("worker", directory, { timeoutMs: 1_000 })
    .pipe(
      Effect.mapError(
        () => new Error("A worker is already using this directory. Stop it before joining or starting another."),
      ),
    )
})
