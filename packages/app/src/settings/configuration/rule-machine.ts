import type { ExperimentalSettingsCheckRuleInput, ExperimentalSettingsCheckRuleOutput } from "@opencode/client/promise"

export type RuleExample = ExperimentalSettingsCheckRuleInput["payload"]

type Result = ExperimentalSettingsCheckRuleOutput

export type RuleState =
  | { status: "editing" | "checking" | "failed"; example: RuleExample }
  | { status: "checked"; example: RuleExample; result: Result }
  | { status: "disposed"; example: RuleExample }

export type RuleEvent =
  | { type: "edit"; example: RuleExample }
  | { type: "check" | "dispose" }
  | { type: "checked"; example: RuleExample; result: Result }
  | { type: "failed"; example: RuleExample }

export function transitionRule(state: RuleState, event: RuleEvent): RuleState {
  if (state.status === "disposed") return state

  if (event.type === "dispose") return { status: "disposed", example: state.example }

  if (state.status === "checking") {
    if (event.type === "checked" && event.example === state.example)
      return { status: "checked", example: state.example, result: event.result }

    if (event.type === "failed" && event.example === state.example) return { status: "failed", example: state.example }

    return state
  }

  if (event.type === "edit") return { status: "editing", example: event.example }

  if (event.type === "check" && state.example.action.trim() && state.example.resource.trim())
    return { status: "checking", example: state.example }

  return state
}
