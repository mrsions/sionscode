import { Checkbox } from "@opencode/ui/checkbox"
import { TextField } from "@opencode/ui/text-field"
import { useQuery } from "@tanstack/solid-query"
import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"
import type { McpNotesDraft } from "./machine"

function useToolUsage(directory: () => string | undefined) {
  const sdk = useServerSDK()
  const data = useData()

  return useQuery(() => {
    const location = { directory: directory() ?? data.location.default().directory }

    return {
      queryKey: [sdk.scope, "mcp-tool-usage", location.directory],
      queryFn: ({ signal }) =>
        sdk.api.experimental.mcp.toolUsage({ location }, { signal }).then((result) => result.data),
      retry: false,
    }
  })
}

export function McpPins(props: {
  directory?: string
  value: string
  disabled: boolean
  onChange: (value: string) => void
}) {
  const language = useLanguage()
  const usage = useToolUsage(() => props.directory)
  const [query, setQuery] = createSignal("")

  const selected = createMemo(
    () =>
      new Set(
        props.value
          .split(/\r?\n/)
          .map((id) => id.trim())
          .filter(Boolean),
      ),
  )

  const tools = createMemo(() => {
    const words = query().toLowerCase().trim().split(/\s+/)

    return (usage.data ?? [])
      .filter((tool) => {
        const text = `${tool.id} ${tool.description}`.toLowerCase()

        return words.every((word) => text.includes(word))
      })
      .toSorted((a, b) => Number(b.recommendation !== "none") - Number(a.recommendation !== "none"))
  })

  function toggle(id: string, checked: boolean) {
    const next = new Set(selected())

    if (checked) next.add(id)
    else next.delete(id)
    props.onChange([...next].join("\n"))
  }

  return (
    <div class="configuration-file">
      <p>{language.t("settings.configuration.mcpPinHint")}</p>
      <TextField label={language.t("settings.configuration.mcpToolFilter")} value={query()} onChange={setQuery} />
      <Show when={usage.isError}>
        <p role="status">{language.t("settings.configuration.mcpUsageFailed")}</p>
      </Show>
      <Show when={usage.isSuccess && tools().length === 0}>
        <p>{language.t("settings.configuration.mcpToolEmpty")}</p>
      </Show>
      <ul class="configuration-tool-list" data-focus-scope>
        <For each={tools()}>
          {(tool) => (
            <li>
              <Checkbox
                appearance="compact"
                checked={selected().has(tool.id)}
                disabled={props.disabled}
                onChange={(checked) => toggle(tool.id, checked)}
              >
                <bdi>{tool.id}</bdi>
              </Checkbox>
              <Show when={tool.description}>
                <p class="configuration-tool-description">{tool.description}</p>
              </Show>
              <p>{language.t("settings.configuration.mcpUsageCounts", tool)}</p>
              <Show when={tool.direct}>
                <p>{language.t("settings.configuration.mcpDirect")}</p>
              </Show>
              <Show when={tool.recommendation !== "none"}>
                <strong>
                  {language.t(
                    tool.recommendation === "pin"
                      ? "settings.configuration.mcpSuggestPin"
                      : "settings.configuration.mcpSuggestUnpin",
                  )}
                </strong>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <details>
        <summary>{language.t("settings.configuration.mcpPinIDs")}</summary>
        <TextField
          label={language.t("settings.configuration.value")}
          description={language.t("settings.configuration.listHint")}
          multiline
          value={props.value}
          disabled={props.disabled}
          onChange={props.onChange}
        />
      </details>
    </div>
  )
}

export function McpNotes(props: {
  directory?: string
  value: McpNotesDraft
  disabled: boolean
  onChange: (value: McpNotesDraft) => void
}) {
  const language = useLanguage()
  const usage = useToolUsage(() => props.directory)
  const [target, setTarget] = createSignal("")
  const id = () => target().trim()
  const list = createUniqueId()

  const ids = createMemo(() => {
    const all = new Set(props.value.notes.keys())

    for (const tool of usage.data ?? []) {
      all.add(tool.server)
      all.add(tool.id)
    }

    return [...all].sort((a, b) => a.localeCompare(b))
  })

  const published = () => usage.data?.find((tool) => tool.id === id())?.description

  function edit(note: string) {
    const notes = new Map(props.value.notes)

    if (note) notes.set(id(), note)
    else notes.delete(id())
    props.onChange({ notes })
  }

  return (
    <div class="configuration-file">
      <TextField
        label={language.t("settings.configuration.mcpNoteTarget")}
        description={language.t("settings.configuration.mcpNoteTargetHint")}
        list={list}
        disabled={props.disabled}
        value={target()}
        onChange={setTarget}
      />
      <datalist id={list}>
        <For each={ids()}>{(key) => <option value={key} />}</For>
      </datalist>
      <Show when={published()}>{(text) => <p>{text()}</p>}</Show>
      <TextField
        label={language.t("settings.configuration.mcpNote")}
        description={language.t("settings.configuration.mcpNoteHint")}
        multiline
        disabled={props.disabled || !id()}
        value={props.value.notes.get(id()) ?? ""}
        onChange={edit}
      />
    </div>
  )
}
