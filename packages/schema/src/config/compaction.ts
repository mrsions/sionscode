export * as ConfigCompaction from "./compaction.js"

import { Schema } from "effect"
import { NonNegativeInt, PositiveInt, optional } from "../schema.js"
import { ConfigModel } from "./model.js"

export class Summary extends Schema.Class<Summary>("Config.Compaction.Summary")({
  model: ConfigModel.Selection.pipe(optional).annotate({
    description: "Preferred Sionscode summary model (provider/model#variant). Overrides the compaction agent.",
  }),
  fallback: Schema.Literals(["agent", "session"])
    .pipe(optional)
    .annotate({
      description:
        "If the preferred model is absent or unavailable, try the compaction agent then the session (agent), or use the session directly.",
    }),
  prompt: Schema.NonEmptyString.pipe(optional).annotate({
    description:
      "Replace the first-checkpoint prompt. Custom prompts accept any nonempty text unless headings are specified.",
  }),
  update_prompt: Schema.NonEmptyString.pipe(optional).annotate({
    description: "Replace the checkpoint update prompt. Defaults to the custom first-checkpoint prompt when set.",
  }),
  headings: Schema.Array(Schema.NonEmptyString)
    .pipe(optional)
    .annotate({
      description:
        "Accept a summary containing any one of these exact heading lines. An empty list accepts any nonempty summary.",
    }),
  retry_prompt: Schema.NonEmptyString.pipe(optional).annotate({
    description: "Reminder sent after a summary fails validation.",
  }),
  max_output_tokens: PositiveInt.pipe(optional).annotate({
    description: "Cap the summary output in tokens, subject to the model window.",
  }),
}) {}

export const ActionLevel = Schema.Struct({
  model: ConfigModel.Selection.pipe(optional),
  instruction: Schema.NonEmptyString.pipe(optional),
  min_saved_tokens: PositiveInt.pipe(optional),
})

export class ActionMemory extends Schema.Class<ActionMemory>("Config.Compaction.ActionMemory")({
  max_depth: PositiveInt.pipe(optional).annotate({
    description: "Maximum action memory level, counting task folds as level 1 (default: 3).",
  }),
  levels: Schema.Record(Schema.String.check(Schema.isPattern(/^[1-9]\d*$/)), ActionLevel).pipe(optional).annotate({
    description: "Override the summary model, instruction or minimum savings by level (1 = task).",
  }),
  group_by_goal: Schema.Boolean.pipe(optional).annotate({
    description:
      "Group completed tool steps by task when known, otherwise by request and target. Keep intervening messages in place (default: on).",
  }),
  apply_when: Schema.Literals(["economic", "cold", "immediate"]).pipe(optional).annotate({
    description:
      "When to replace actions: economic compares reuse savings with cache rewrite cost, cold waits for expiry, immediate skips the cache check. Context pressure takes priority.",
  }),
  idle_minutes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(1440)).pipe(optional).annotate({
    description:
      "HCM v2: minutes without input after a completed turn before preparing older actions in order (default: 4). Zero disables idle staging. Immediate mode and context pressure bypass the wait.",
  }),
  reuse_requests: PositiveInt.check(Schema.isLessThanOrEqualTo(1000)).pipe(optional).annotate({
    description:
      "Number of requests expected to reuse the shortened prefix when comparing estimated costs (default: 3).",
  }),
  precompute: Schema.Boolean.pipe(optional).annotate({
    description:
      "Prepare one model summary per idle turn while the cache is fresh, or with a configured model after expiry if cache-aware compaction is on. Unused drafts are billed (default: off).",
  }),
  model: ConfigModel.Selection.pipe(optional).annotate({
    description:
      "Model for action summaries. A different model receives only the selected actions and a short goal cue.",
  }),
  max_output_tokens: PositiveInt.pipe(optional).annotate({ description: "Maximum output tokens for one prepared action fold (default: 384)." }),
  cache_margin_ms: NonNegativeInt.pipe(optional).annotate({ description: "Minimum estimated cache lifetime remaining to start preparing a fold (default: 30000 ms)." }),
  protect_messages: PositiveInt.pipe(optional).annotate({
    description: "Keep at least this many recent conversation messages verbatim when folding completed tool actions (default: 4). User prompts and unfinished actions are always protected.",
  }),
  range_messages: PositiveInt.check(Schema.isLessThanOrEqualTo(32)).pipe(optional).annotate({
    description: "Maximum completed tool steps per action summary, in chronological order (default: 3).",
  }),
  min_saved_tokens: PositiveInt.pipe(optional).annotate({
    description: "Only fold a range if its replacement saves at least this many estimated tokens (default: 512).",
  }),
  instruction: Schema.NonEmptyString.pipe(optional).annotate({
    description: "How the model groups, prioritizes and describes actions. Used by both Sionscode and Gemini.",
  }),
  sampling: Schema.Literals(["uniform", "recent", "earliest"])
    .pipe(optional)
    .annotate({
      description: "Choose evenly spaced, most recent, or earliest matching messages. Results stay chronological.",
    }),
  kinds: Schema.Array(Schema.Literals(["user", "assistant", "tool", "shell"]))
    .pipe(optional)
    .annotate({ description: "Message categories eligible for lookup cues. Gemini has no standalone shell messages." }),
  keywords: Schema.Array(Schema.NonEmptyString)
    .pipe(optional)
    .annotate({
      description:
        "Only select messages containing at least one of these case-insensitive literal keywords; an empty list matches all.",
    }),
  max_cues: NonNegativeInt.pipe(optional).annotate({
    description: "Maximum lookup cues sent to the model. Zero omits the cue list; originals are retained.",
  }),
  cue_chars: NonNegativeInt.pipe(optional).annotate({
    description: "Maximum preview characters per lookup cue; zero includes only references.",
  }),
  recall_messages: PositiveInt.check(Schema.isLessThanOrEqualTo(50))
    .pipe(optional)
    .annotate({ description: "Number of original messages returned by recall_action (1–50)." }),
}) {}

export class Gemini extends Schema.Class<Gemini>("Config.Compaction.Gemini")({
  model: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u))
    .pipe(optional)
    .annotate({ description: "Gemini model ID for compression requests on the same upstream and account." }),
  prompt: Schema.NonEmptyString.pipe(optional).annotate({
    description: "Additional Gemini compression instructions; the CLI's XML checkpoint contract is preserved.",
  }),
  max_edit_bytes: NonNegativeInt.pipe(optional).annotate({
    description: "Maximum request size to inspect. Larger requests stream unchanged, without saving a snapshot.",
  }),
}) {}

export class Keep extends Schema.Class<Keep>("Config.Compaction.Keep")({
  tokens: NonNegativeInt.pipe(optional),
}) {}

export class Precompute extends Schema.Class<Precompute>("Config.Compaction.Precompute")({
  lead_tokens: NonNegativeInt.pipe(optional).annotate({
    description:
      "How far before the automatic threshold a background summary may start (tokens). Never start before halfway through the cycle.",
  }),
  cache_margin_ms: NonNegativeInt.pipe(optional).annotate({
    description: "Minimum remaining prompt cache lifetime for starting a background summary (milliseconds).",
  }),
  tail_percent: NonNegativeInt.check(Schema.isLessThanOrEqualTo(100))
    .pipe(optional)
    .annotate({
      description:
        "Maximum percentage of the input budget a background summary may keep verbatim after its anchor (0–100).",
    }),
  max_failures: PositiveInt.pipe(optional).annotate({
    description: "Stop replacing failed background summaries after this many failures in the same cycle.",
  }),
}) {}

/** A share of the model's window such as "20%" or "12.5%", from 1% up to but not including 100%. */
export const Percent = Schema.String.check(Schema.isPattern(/^([1-9]\d?(\.\d+)?)%$/u)).annotate({
  identifier: "Config.Compaction.Percent",
})
export type Percent = typeof Percent.Type

export class Info extends Schema.Class<Info>("Config.Compaction")({
  summary: Summary.pipe(optional),
  action_memory: ActionMemory.pipe(optional),
  gemini: Gemini.pipe(optional),
  precompute: Precompute.pipe(optional),
  auto: Schema.Boolean.pipe(optional),
  background: Schema.Boolean.pipe(optional).annotate({
    description:
      "Write the summary in the background as the session nears automatic compaction, so it does not wait for one (default: true). A summary that is never used still costs tokens.",
  }),
  keep: Keep.pipe(optional),
  buffer: Schema.Union([Percent, NonNegativeInt]).pipe(optional).annotate({
    description:
      'Room kept free below the model\'s context window before automatic compaction, as a share of the window from "1%" to "99%", such as "20%" to compact at 80% full. A token count is also accepted.',
  }),
}) {}
