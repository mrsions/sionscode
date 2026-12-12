import { createSimpleContext } from "@opencode/ui/context"
import { Option, Schema } from "effect"
import { createMemo, useContext, type ParentProps } from "solid-js"
import { produce, reconcile } from "solid-js/store"
import { Persistence } from "@/runtime/persistence/schema"
import { persisted } from "@/runtime/persistence/storage"

const Values = Persistence.record(Schema.String)

const Cache = Persistence.struct({ cursor: Schema.String, rows: Values })

const Preferences = Persistence.struct({
  enabled: Schema.Boolean,
  selected: Schema.String,
  overrides: Persistence.record(Values),
})

export type ProfileCache = typeof Cache.Type

export type ProfileValues = Record<string, string>

const context = createSimpleContext({
  name: "WebSettingsProfiles",
  init: (props: { server: string }) => {
    const key = `settings.profiles.v1:${props.server}`

    const [state, setState] = persisted({ key, sync: true }, Preferences, {
      enabled: false,
      selected: "",
      overrides: {},
    })

    const [cache, setCache] = persisted(`${key}:cache`, Cache, { cursor: "", rows: {} })

    const names = createMemo(() =>
      Object.entries(cache.rows)
        .filter(([key, name]) => /^[a-z0-9-]+\/name$/.test(key) && name.trim())
        .map(([key, name]) => ({ id: key.split("/")[0], name }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    )

    const selected = () => (state.enabled && cache.rows[`${state.selected}/name`] ? state.selected : "")
    const overrides = () => state.overrides[selected()] ?? {}

    const raw = (key: string) => {
      const id = selected()

      if (!id) return

      return overrides()[key] ?? cache.rows[`${id}/${key}`]
    }

    return {
      server: props.server,
      enabled: () => state.enabled,
      setEnabled: (enabled: boolean) => setState("enabled", enabled),
      selected,
      select: (id: string) => setState("selected", id),
      names,
      cache,
      replaceCache: (next: ProfileCache) => setCache(reconcile(next)),
      overrides,
      clear: () => setState("overrides", selected(), reconcile({})),
      acknowledge(id: string, submitted: ProfileValues) {
        setState(
          "overrides",
          produce((all) => {
            const edits = all[id]

            if (!edits) return

            for (const [key, value] of Object.entries(submitted)) {
              if (edits[key] === value) delete edits[key]
            }
          }),
        )
      },
      read<S extends Schema.ConstraintDecoder<unknown>>(key: string, schema: S): S["Type"] | undefined {
        const value = raw(key)

        if (value === undefined) return

        return Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(schema))(value))
      },
      /** True when the active profile took the edit; otherwise the caller writes its normal browser preference. */
      edit(key: string, value: Schema.Json) {
        const id = selected()

        if (!id) return false
        const encoded = JSON.stringify(value)
        setState("overrides", id, { [key]: encoded })

        return true
      },
    }
  },
})

export function WebSettingsProfileProvider(props: ParentProps<{ server?: string }>) {
  if (!props.server) return props.children

  return <context.provider server={props.server}>{props.children}</context.provider>
}

export const useWebSettingsProfiles = () => useContext(context.context)
