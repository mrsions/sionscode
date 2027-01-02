import { Schema } from "effect"

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const Feature = Schema.Struct({
  key: Schema.String,
  likes: count,
  dislikes: count,
  status: Schema.Literals(["option", "default", "review", "removed"]),
})

export const decodeFeature = Schema.decodeUnknownSync(Feature)

export const decodeBoard = Schema.decodeUnknownSync(Schema.Struct({ features: Schema.Array(Feature) }))

export const reasons = ["improve", "optional", "remove", "other"] as const

type Reason = (typeof reasons)[number]

export type Choice = Reason | "like" | "clear"

type Feature = typeof Feature.Type

type Board = ReadonlyMap<string, Feature>

type Survey = { key: string; choice: Reason; note: string }

type Vote = { key: string; choice: Choice; note: string }

type Problem = "unavailable" | "limited"

type Page = { board: Board; expanded: boolean; survey?: Survey }

export type FeedbackState =
  | { type: "off" | "unavailable" | "disposed" }
  | { type: "loading"; attempt: symbol }
  | (Page & { type: "ready"; message?: { key: string; value: Problem | "saved" | "cleared" } })
  | (Page & { type: "saving"; attempt: symbol; vote: Vote })

export type FeedbackEvent =
  | { type: "open" | "off" | "disposed" | "retry" | "cancel" | "submit" }
  | { type: "loaded"; attempt: symbol; features: readonly Feature[] }
  | { type: "saved"; attempt: symbol; feature: Feature }
  | { type: "error"; attempt: symbol; problem: Problem }
  | { type: "expand"; value: boolean }
  | { type: "survey"; key: string; choice?: Reason }
  | { type: "vote"; key: string; choice: "like" | "clear" }
  | { type: "reason"; choice: Reason }
  | { type: "note"; note: string }

function valid(survey: Survey) {
  return survey.note.length <= 500 && (survey.choice !== "other" || !!survey.note.trim())
}

export function transition(state: FeedbackState, event: FeedbackEvent): FeedbackState {
  if (state.type === "disposed") return state

  if (event.type === "disposed" || event.type === "off") return { type: event.type }

  if (event.type === "open" || (event.type === "retry" && state.type === "unavailable"))
    return { type: "loading", attempt: Symbol() }

  if (state.type === "loading") {
    if (event.type === "error" && event.attempt === state.attempt) return { type: "unavailable" }

    if (event.type !== "loaded" || event.attempt !== state.attempt) return state

    return { type: "ready", board: new Map(event.features.map((item) => [item.key, item])), expanded: false }
  }

  if (state.type === "saving") {
    if (event.type !== "saved" && event.type !== "error") return state

    if (event.attempt !== state.attempt) return state

    const { board, expanded, survey, vote } = state
    const key = vote.key

    if (event.type === "error" || event.feature.key !== key)
      return {
        type: "ready",
        board,
        expanded,
        survey,
        message: { key, value: event.type === "error" ? event.problem : "unavailable" },
      }

    return {
      type: "ready",
      board: new Map(board).set(key, event.feature),
      expanded,
      message: { key, value: vote.choice === "clear" ? "cleared" : "saved" },
    }
  }

  if (state.type !== "ready") return state

  const { board, expanded, survey } = state

  if (event.type === "expand" && !survey) return { type: "ready", board, expanded: event.value }

  if (event.type === "cancel" && survey) return { type: "ready", board, expanded }

  if (event.type === "survey" && !survey && board.has(event.key))
    return { type: "ready", board, expanded, survey: { key: event.key, choice: event.choice ?? "improve", note: "" } }

  if (event.type === "reason" && survey)
    return { type: "ready", board, expanded, survey: { ...survey, choice: event.choice } }

  if (event.type === "note" && survey)
    return { type: "ready", board, expanded, survey: { ...survey, note: event.note } }

  if (event.type === "submit" && survey && valid(survey))
    return { type: "saving", board, expanded, survey, attempt: Symbol(), vote: { ...survey, note: survey.note.trim() } }

  if (event.type === "vote" && !survey && board.has(event.key))
    return {
      type: "saving",
      board,
      expanded,
      attempt: Symbol(),
      vote: { key: event.key, choice: event.choice, note: "" },
    }

  return state
}

export function request(state: FeedbackState) {
  if (state.type === "loading" || state.type === "saving") return state
}

export function view(state: FeedbackState) {
  const page = state.type === "ready" || state.type === "saving" ? state : undefined
  const survey = page?.survey
  const saving = state.type === "saving"

  return {
    board: page?.board,
    loading: state.type === "loading",
    unavailable: state.type === "unavailable",
    expanded: page?.expanded ?? false,
    survey,
    saving,
    locked: saving || !!survey,
    canSubmit: !saving && !!survey && valid(survey),
    message: state.type === "ready" ? state.message : undefined,
    pending: state.type === "saving" ? state.vote.key : undefined,
  }
}

export function folded(status?: Feature["status"]) {
  return status === "default" || status === "removed"
}
