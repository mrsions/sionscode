export * as FoldPolicy from "./fold-policy.js"

import { Effect } from "effect"
import type { Config } from "../config.js"
import type { Flag } from "../flag.js"
import { ActionMode } from "./action-mode.js"
import type { FoldPlan } from "./fold-plan.js"
import type { SessionCompaction } from "./compaction.js"

export const read = Effect.fnUntraced(function* (
  config: Config.Interface,
  flags: Flag.Interface,
  mode?: ActionMode.Mode,
) {
  let base: FoldPlan.Policy = {}
  let summary: FoldPlan.Policy["model"]
  let buffer: SessionCompaction.Settings["buffer"]
  for (const entry of yield* config.entries()) {
    if (entry.type !== "document" || !entry.info.compaction) continue
    base = { ...base, ...entry.info.compaction.action_memory }
    summary = entry.info.compaction.summary?.model ?? summary
    buffer = entry.info.compaction.buffer ?? buffer
  }
  const active = mode ?? (yield* ActionMode.read(flags))
  const task = active === "task"
  const hcm = active !== "off" && (yield* flags.enabled("hcm_v2"))
  const route = base.precompute && (yield* flags.enabled("cache_aware_compaction"))
  const requested = yield* flags.enabled("hierarchical_action_memory")
  const tree = requested && task && base.group_by_goal !== false && base.cue_chars !== 0
  const { max_depth, levels, ...defaults } = base
  const depth = tree ? (max_depth ?? 3) : 1
  const level = (n: number): FoldPlan.Policy => ({
    ...defaults,
    ...(route ? { cache_aware_compaction: true, model: defaults.model ?? summary } : {}),
    ...(hcm ? { hcm: true } : {}),
    ...(task ? { todo_memory: true } : {}),
    ...(tree && levels?.[n]),
  })
  return { policy: level(1), buffer, depth, level, inactive: requested && depth < 2 }
})
export type Settings = Effect.Success<ReturnType<typeof read>>
