export * as ConfigWarming from "./warming.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "../schema.js"

export const Activity = Schema.Literals(["requests", "session", "location"])

export class Info extends Schema.Class<Info>("Config.Warming")({
  prompt: Schema.String.pipe(optional).annotate({
    description: "Prompt sent for keep-alive requests",
  }),
  interval: Schema.Union([Schema.Literal("auto"), Schema.DurationFromString])
    .pipe(optional)
    .annotate({
      description:
        'Idle time between keep-alive requests (default: "auto"). "auto" uses 90% of the model\'s cache.ttl, or 4 minutes when it has none.',
    }),
  duration: Schema.DurationFromString.pipe(optional).annotate({
    description: 'Time after the last active request to keep a session warm (default: "30 minutes")',
  }),
  max_attempts: NonNegativeInt.pipe(optional).annotate({
    description: "Maximum keep-alive requests after one real model request. Zero disables pings; unset has no count cap.",
  }),
  activity: Activity.pipe(optional).annotate({
    description: "Extend a live warming window on model requests (default), session views and writes, or views and writes across its location. Activity never resets the attempt count.",
  }),
}) {}

export const Warming = Schema.Union([Schema.Boolean, Info])
