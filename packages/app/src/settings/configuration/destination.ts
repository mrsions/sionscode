import { labTarget, serverLabTab } from "../experimental/groups"
import type { SettingsField, SettingsInspection } from "./machine"

const roleKeys = [
  "agents.compaction.model",
  "agents.compaction.system",
  "agents.summary.model",
  "agents.summary.system",
  "agents.title.model",
  "agents.title.system",
  "agents.explore.model",
  "agents.explore.system",
  "catalog.summary_model",
  "catalog.summary_prompt",
]

export function configurationSection(key: string) {
  if (key.startsWith("compaction.")) return "compaction"

  if (roleKeys.includes(key)) return "prompts"
}

/** Only server defaults have the same scope as the controls on these tabs. */
export function configurationDestination(
  scope: SettingsInspection["scope"],
  field: SettingsField,
  switches: ReadonlySet<string> | undefined,
  hasShellControl: boolean,
  modelRoles = false,
) {
  if (scope !== "global") return

  if (field.access === "existing") {
    if (field.key === "service.startOnBoot") return { tab: "servers", target: "settings-service-boot" } as const

    if (field.key === "shell" && hasShellControl) return { tab: "servers", target: "settings-shell" } as const
  }

  if (field.key === "agents.title.model")
    return { tab: modelRoles ? "roles" : "models", target: "settings-title-model" } as const

  if (field.key === "agents.explore.model" && modelRoles)
    return { tab: "roles", target: "settings-subagent-model-explore" } as const

  const tab = configurationSection(field.key)

  if (tab) return { tab, target: `config:${field.key}` } as const

  if (field.access !== "flag" || !field.key.startsWith("experimental.")) return
  const key = field.key.slice("experimental.".length)

  if (key === "native_paths") return { tab: "servers", target: "settings-native-server" } as const

  if (switches?.has(key)) return { tab: serverLabTab(key), target: labTarget(key) } as const
}
