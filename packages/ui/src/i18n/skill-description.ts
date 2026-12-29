import { dict } from "./en"

const descriptionKey = "ui.skill.codemodeAgents.description"

export function skillDescription(
  skill: { readonly path: string; readonly description?: string },
  tDynamic: (key: typeof descriptionKey, source: string) => string,
) {
  // User overrides and servers with a different version supply their own descriptions.
  if (skill.path !== "skill://codemode-agents/SKILL.md" || skill.description !== dict[descriptionKey]) {
    return skill.description
  }

  return tDynamic(descriptionKey, skill.description)
}
