import { ConfigPolicy } from "@opencode/schema/config/policy"
import { Button } from "@opencode/ui/button"
import { TextField } from "@opencode/ui/text-field"
import { For, Show, createSignal, onCleanup } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { transitionRule, type RuleEvent, type RuleState } from "./rule-machine"

export function RulePreview(props: { policy: boolean; directory?: string }) {
  const language = useLanguage()
  const sdk = useServerSDK()
  const abort = new AbortController()

  const [state, setState] = createSignal<RuleState>({
    status: "editing",
    example: props.policy
      ? { type: "policy", action: "provider.use", resource: "" }
      : { type: "permission", action: "read", resource: "" },
  })

  const result = () => {
    const current = state()

    return current.status === "checked" ? current.result : undefined
  }

  function dispatch(event: RuleEvent) {
    const previous = state()
    const next = transitionRule(previous, event)

    if (next === previous) return
    setState(next)

    if (next.status === "disposed") return abort.abort()

    if (next.status !== "checking") return
    const example = next.example
    void sdk.api.experimental.settings
      .checkRule(
        { location: props.directory ? { directory: props.directory } : undefined, payload: example },
        { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) },
      )
      .then(
        (result) => dispatch({ type: "checked", example, result }),
        () => dispatch({ type: "failed", example }),
      )
  }

  onCleanup(() => dispatch({ type: "dispose" }))

  return (
    <form
      class="configuration-preview"
      onSubmit={(event) => {
        event.preventDefault()
        dispatch({ type: "check" })
      }}
    >
      <strong>{language.t("settings.configuration.checkRule")}</strong>
      <p>
        {language.t(props.policy ? "settings.configuration.policyScope" : "settings.configuration.permissionScope")}
      </p>
      <Show
        when={props.policy}
        fallback={
          <TextField
            label={language.t("settings.configuration.ruleAction")}
            value={state().example.action}
            disabled={state().status === "checking"}
            onChange={(action) =>
              dispatch({ type: "edit", example: { type: "permission", action, resource: state().example.resource } })
            }
          />
        }
      >
        <label class="configuration-scope">
          {language.t("settings.configuration.ruleAction")}
          <select
            value={state().example.action}
            disabled={state().status === "checking"}
            onChange={(event) => {
              const action = ConfigPolicy.Action.literals.find((item) => item === event.currentTarget.value)

              if (action)
                dispatch({ type: "edit", example: { type: "policy", action, resource: state().example.resource } })
            }}
          >
            <For each={ConfigPolicy.Action.literals}>{(action) => <option value={action}>{action}</option>}</For>
          </select>
        </label>
      </Show>
      <TextField
        label={language.t("settings.configuration.ruleResource")}
        value={state().example.resource}
        disabled={state().status === "checking"}
        onChange={(resource) => dispatch({ type: "edit", example: { ...state().example, resource } })}
      />
      <div>
        <Button
          type="submit"
          variant="neutral"
          disabled={state().status === "checking" || !state().example.action.trim() || !state().example.resource.trim()}
        >
          {language.t("settings.configuration.checkRule")}
        </Button>
      </div>
      <div aria-live="polite">
        <Show when={state().status === "checking"}>{language.t("common.loading")}</Show>
        <Show when={state().status === "failed"}>{language.t("settings.configuration.requestFailed")}</Show>
        <Show when={result()}>
          {(value) => (
            <>
              <strong>{language.t(`settings.configuration.ruleEffect.${value().effect}`)}</strong>
              <Show when={value().match} fallback={<p>{language.t("settings.configuration.ruleFallback")}</p>}>
                {(match) => (
                  <p>
                    {language.t("settings.configuration.ruleOrigin", {
                      rule: match().ordinal,
                      source: language.t(`settings.configuration.source.${match().kind}`),
                    })}
                    <Show when={match().path}>{(path) => <code dir="ltr">{path()}</code>}</Show>
                  </p>
                )}
              </Show>
            </>
          )}
        </Show>
      </div>
    </form>
  )
}
