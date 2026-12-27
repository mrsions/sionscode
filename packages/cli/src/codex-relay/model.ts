import type { ModelInfo, ModelRef } from "@opencode/client/promise"
import { Model } from "@opencode/schema/model"

type Alias = "astra" | "max"
type Candidate = Pick<ModelInfo, "providerID" | "id" | "name" | "family" | "time" | "variants">

export function splitPrompt(prompt: string): { text: string; alias?: Alias } {
  const match = /^\s*(astra|max)(?:\s*[:,：，]\s*|\s+|$)/i.exec(prompt)
  if (!match) return { text: prompt }
  const text = prompt.slice(match[0].length)
  if (!text.trim()) throw new Error("모델 이름 뒤에 전달할 요청을 입력하세요.")
  return { text, alias: match[1].toLowerCase() === "astra" ? "astra" : "max" }
}

export function selectModel(
  models: readonly Candidate[],
  incoming: string,
  alias?: Alias,
  override?: string,
): ModelRef {
  const requested = override ?? incoming
  const ref = Model.Ref.parse(requested.includes("/") ? requested : `openai/${requested}`)
  const exact = models.find((model) => model.providerID === ref.providerID && model.id === ref.id)
  if (!alias || override) {
    if (!exact || (ref.variant && !exact.variants.some((variant) => variant.id === ref.variant)))
      throw new Error(`scode에서 사용할 수 없는 모델: ${requested}`)
    return ref
  }
  const word = new RegExp(`(?:^|[^a-z0-9])${alias}(?:$|[^a-z0-9])`, "i")
  const matches = (model: Candidate) => [model.id, model.name, model.family ?? ""].some((value) => word.test(value))
  if (exact && matches(exact)) return ref
  const model = models
    .filter(matches)
    .toSorted(
      (a, b) =>
        Number(b.providerID === ref.providerID) - Number(a.providerID === ref.providerID) ||
        b.time.released - a.time.released ||
        a.id.localeCompare(b.id),
    )[0]
  if (!model)
    throw new Error(
      `scode에서 ${alias} 모델을 찾을 수 없습니다. CODEX2SCODE_${alias.toUpperCase()}_MODEL에 scode models의 provider/model을 지정하세요.`,
    )
  return { providerID: model.providerID, id: model.id }
}
