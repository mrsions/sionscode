export * as FallbackRanking from "./fallback-ranking.js"

/** The fields the client and runner need to compute the same ordering. */
interface Order {
  readonly preset: "performance" | "price" | "value" | "custom"
  readonly models: readonly string[]
}
interface Benchmark {
  readonly score?: number
  readonly price?: number
}

/** Keep existing choices in their saved order and append new choices in their catalog order. */
export function ordered<T>(items: readonly T[], saved: readonly string[], key: (item: T) => string): T[] {
  const byKey = new Map(items.map((item) => [key(item), item]))
  const result: T[] = []
  for (const id of saved) {
    const item = byKey.get(id)
    if (item === undefined) continue
    result.push(item)
    byKey.delete(id)
  }
  return [...result, ...byKey.values()]
}

/** Competition ranks: equal measurements have equal weight; missing measurements sort last. */
export function rank(ids: readonly string[], order: Order, benchmarks: Readonly<Record<string, Benchmark>>) {
  const stable = [...new Set(ids)].sort()
  if (order.preset === "custom") return ordered(stable, order.models, (id) => id)
  const ranks = (field: keyof Benchmark, sign: number) => {
    const values = stable
      .flatMap((id) => {
        const value = benchmarks[id]?.[field]
        return value === undefined ? [] : [value]
      })
      .sort((a, b) => sign * (a - b))
    const rank = new Map<number, number>()
    values.forEach((value, i) => {
      if (!rank.has(value)) rank.set(value, i)
    })
    return (id: string) => rank.get(benchmarks[id]?.[field] ?? NaN) ?? Infinity
  }
  const performance = ranks("score", -1)
  const price = ranks("price", 1)
  const weight =
    order.preset === "performance"
      ? performance
      : order.preset === "price"
        ? price
        : (id: string) => performance(id) + price(id)
  return stable.sort((a, b) => weight(a) - weight(b))
}
/** Match a catalog API ID to an exact AA slug; punctuation in numeric versions is the only normalization. */
function benchmarkID(id: string) {
  return id.slice(id.lastIndexOf("/") + 1).replace(/(?<=\d)\.(?=\d)/g, "-")
}

export function measurements(ids: readonly string[], benchmarks: Readonly<Record<string, Benchmark>>) {
  return Object.fromEntries(
    ids.flatMap((id) => {
      const item = benchmarks[benchmarkID(id)]
      return item ? [[id, item]] : []
    }),
  )
}

export interface Layout {
  readonly groups: Readonly<Record<string, { readonly name: string; readonly members: readonly string[] }>>
  readonly labels: Readonly<Record<string, string>>
  readonly excluded: readonly string[]
}

export const emptyLayout: Layout = { groups: {}, labels: {}, excluded: [] }

interface Target {
  id: string
  members: string[]
}

/** Rank concrete offers first. A group occupies its best active member's slot, but keeps its own member order. */
export function targets(
  ids: readonly string[],
  order: Order,
  benchmarks: Readonly<Record<string, Benchmark>>,
  layout = emptyLayout,
) {
  const excluded = new Set(layout.excluded)
  const ranked = rank(
    ids.filter((id) => !excluded.has(id)),
    order,
    benchmarks,
  )
  const active = new Set(ranked)
  const owners = new Map<string, Target>()
  for (const [id, group] of Object.entries(layout.groups)) {
    const target = { id, members: group.members.filter((member) => active.has(member)) }
    for (const member of target.members) owners.set(member, target)
  }
  const result = new Map<string, Target>()
  for (const id of ranked) {
    const target = owners.get(id) ?? { id, members: [id] }
    if (!result.has(target.id)) result.set(target.id, target)
  }
  return [...result.values()]
}

/** Start at the explicitly requested member, wrap its group once, then visit each remaining target. */
export function itinerary(primary: string, ranked: readonly Target[]) {
  const first = ranked.find((target) => target.members.includes(primary))
  if (!first) return [primary, ...ranked.flatMap((target) => target.members)]
  const start = first.members.indexOf(primary)
  return [
    ...first.members.slice(start),
    ...first.members.slice(0, start),
    ...ranked.flatMap((target) => (target !== first ? target.members : [])),
  ]
}

type Edit =
  | { type: "group"; id: string; name: string; members: readonly string[] }
  | { type: "rename"; id: string; name: string }
  | { type: "remove" | "restore" | "ungroup"; id: string }

/** Apply one user's edit to the current layout without replacing another user's unrelated groups or labels. */
export function edit(layout: Layout, change: Edit): { layout: Layout } | { error: string } {
  const groups = { ...layout.groups }
  const labels = { ...layout.labels }
  const excluded = new Set(layout.excluded)
  const group = groups[change.id]
  switch (change.type) {
    case "group": {
      const members = [...new Set(change.members)]
      if (members.length < 2) return { error: "Choose at least two distinct models" }
      if (members.some((id) => excluded.has(id))) return { error: "Restore excluded models before grouping them" }
      const taken = new Set(Object.entries(groups).flatMap(([id, g]) => (id === change.id ? [] : g.members)))
      if (members.some((id) => taken.has(id))) return { error: "A model already belongs to another fallback group" }
      groups[change.id] = { name: change.name.trim(), members }
      break
    }
    case "rename":
      if (group) groups[change.id] = { ...group, name: change.name.trim() }
      else if (change.id.includes("/")) labels[change.id] = change.name.trim()
      else return { error: "Fallback group no longer exists" }
      break
    case "remove":
      if (group) {
        group.members.forEach((id) => excluded.add(id))
        delete groups[change.id]
      } else if (change.id.includes("/")) {
        excluded.add(change.id)
        for (const [id, entry] of Object.entries(groups)) {
          if (!entry.members.includes(change.id)) continue
          const members = entry.members.filter((member) => member !== change.id)
          if (members.length < 2) delete groups[id]
          else groups[id] = { ...entry, members }
        }
      }
      break
    case "restore":
      excluded.delete(change.id)
      break
    case "ungroup":
      delete groups[change.id]
      break
  }
  return { layout: { groups, labels, excluded: [...excluded] } }
}
