// A fresh allocator belongs to one model invocation, never to the cached dictionary.
// Reserve suffixes in every field before issuing the first name: a tool schema or
// later message may already mention an identifier that looks like an alias.
export class NumberedAliases {
  private readonly names = new Map<string, Map<string, string>>()
  private readonly groups = new Map<string, { next: number; reserved: Set<number> }>()

  static identifier(char: string | undefined) {
    return !!char && /[a-z0-9_]/i.test(char)
  }

  // Keep the token distinct even when a literal/regex matched inside an
  // identifier. Otherwise "running" would produce the ambiguous "walk_1ning".
  static render(alias: string, left?: string, right?: string) {
    return this.identifier(right) || (this.identifier(left) && this.identifier(alias[0])) ? `⟦${alias}⟧` : alias
  }

  // A shared final token must use one sequence. Otherwise "angry" + "man_1"
  // and a single replacement of "angry man_1" mean different things on return.
  private series(text: string, end: number) {
    let start = end - 1
    if (NumberedAliases.identifier(text[start])) {
      while (NumberedAliases.identifier(text[start - 1])) start--
    }
    const key = text.slice(start, end)
    let group = this.groups.get(key)
    if (!group) {
      group = { next: 1, reserved: new Set() }
      this.groups.set(key, group)
    }
    return group
  }

  reserve = (text: string) => {
    for (const match of text.matchAll(/_([1-9]\d*)/g)) {
      if (!match.index || NumberedAliases.identifier(text[match.index + match[0].length])) continue
      this.series(text, match.index).reserved.add(Number(match[1]))
    }
    return text
  }

  assign = (original: string, base: string, left?: string, right?: string) => {
    const names = this.names.get(base) ?? new Map<string, string>()
    const known = names.get(original)
    if (known) return NumberedAliases.render(known, left, right)
    const group = this.series(base, base.length)
    while (group.reserved.has(group.next)) group.next++
    const alias = `${base}_${group.next++}`
    names.set(original, alias)
    this.names.set(base, names)
    return NumberedAliases.render(alias, left, right)
  }
}
