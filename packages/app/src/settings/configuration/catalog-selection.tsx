import { Checkbox } from "@opencode/ui/checkbox"
import { createEffect, createMemo, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"

export function CatalogSelection(props: {
  kind: "mcp" | "skill"
  directory?: string
  value: string
  disabled: boolean
  onChange: (value: string) => void
}) {
  const data = useData()
  const sdk = useServerSDK()
  const language = useLanguage()
  const location = () => (props.directory ? { directory: props.directory } : data.location.default())

  createEffect(() => {
    if (sdk.connection.status() !== "connected") return
    const source = props.kind === "mcp" ? data.location.mcp.server : data.location.skill
    void source.sync(location()).catch(() => undefined)
  })

  const ids = createMemo(() => {
    const names =
      props.kind === "mcp"
        ? data.location.mcp.server.list(location())?.map((server) => server.name)
        : data.location.skill
            .list(location())
            ?.filter((skill) => skill.autoinvoke !== false && skill.description !== undefined)
            .map((skill) => skill.id)

    return (names ?? []).toSorted((a, b) => a.localeCompare(b))
  })

  const selected = createMemo(
    () =>
      new Set(
        props.value
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      ),
  )

  function toggle(id: string, checked: boolean) {
    const next = new Set(selected())

    if (checked) next.add(id)
    else next.delete(id)
    props.onChange([...next].join("\n"))
  }

  return (
    <Show when={ids().length}>
      <fieldset class="configuration-file" data-focus-scope>
        <legend>{language.t("settings.configuration.catalogFullHint")}</legend>
        <For each={ids()}>
          {(id) => (
            <Checkbox
              appearance="compact"
              checked={selected().has(id)}
              disabled={props.disabled}
              onChange={(on) => toggle(id, on)}
            >
              {id}
            </Checkbox>
          )}
        </For>
      </fieldset>
    </Show>
  )
}
