import { Settings } from "@opencode/schema/settings"
import { ConfigFields } from "@opencode/util/config-fields"
import { TuiKeybind } from "@opencode/tui/config/keybind"
import { Schema } from "effect"
import { ServiceConfig } from "../services/service-config"
import { Info } from "./schema"

let catalog: readonly Settings.Field[] | undefined

/** Describe the host's actual schemas without reading cli.json or service credentials. */
export function hostSettings() {
  if (catalog) return catalog
  // Every named binding accepts the same shape. Publish its fields once, followed by the actual binding names.
  const cli = Schema.Struct({ ...Info.fields, keybinds: Schema.Record(Schema.String, TuiKeybind.BindingValueSchema) })
  catalog = [
    { schema: cli, prefix: "cli" },
    { schema: ServiceConfig.Info, prefix: "service" },
  ].flatMap(({ schema, prefix }) => {
    const fields = ConfigFields.inventory(schema)
    return Object.keys(schema.fields).map((key) => {
      const nested = fields.children(key, prefix + ".")
      return new Settings.Field({
        key: prefix + "." + key,
        access: prefix === "cli" ? "terminal" : "operator",
        description: fields.description(key),
        pathDescriptions: nested.pathDescriptions,
        paths:
          key === "keybinds"
            ? [
                ...nested.paths,
                ...Object.keys(TuiKeybind.KeybindOverrides.fields).map((name) => "cli.keybinds." + name),
              ]
            : nested.paths,
      })
    })
  })
  return catalog
}
