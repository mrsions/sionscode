import { Schema } from "effect"
import { Persistence } from "@/runtime/persistence/schema"
import { persisted } from "@/runtime/persistence/storage"
import { reasons, type Choice } from "./feedback-machine"

const ballot = Persistence.struct({
  voter: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  choice: Schema.Literals(["like", "clear", ...reasons]),
})

const preferences = Persistence.struct({
  ballots: Persistence.record(ballot),
  newTimeline: Persistence.optional(Schema.Boolean),
  modelRoles: Persistence.optional(Schema.Boolean),
})

// Keep the key for retries and retractions, even if a response is lost. Never persist survey text.
export function createFeedbackPreferences() {
  const [store, setStore, , ready] = persisted({ key: "feature-feedback.v1", sync: true }, preferences, { ballots: {} })

  return {
    ready,
    defaults: store,
    choice: (key: string) => store.ballots[key]?.choice,
    voter(key: string) {
      const saved = store.ballots[key]

      if (saved) return saved.voter
      const bytes = crypto.getRandomValues(new Uint8Array(16))
      const voter = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

      setStore("ballots", key, { voter, choice: "clear" })

      return voter
    },
    record(key: string, choice: Choice) {
      setStore("ballots", key, "choice", choice)
    },
    // These are the only eligible browser options that are off by default.
    update(key: string, promoted: boolean) {
      if (key !== "newTimeline" && key !== "modelRoles") return

      if ((store[key] ?? false) !== promoted) setStore(key, promoted)
    },
  }
}
