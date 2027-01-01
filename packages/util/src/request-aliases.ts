const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

function randomKey() {
  let key = ""
  // Sample 6 bits at a time and discard 62 and 63 to keep all characters equally likely.
  while (key.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(12))) {
      const char = alphabet[byte & 63]
      if (char) key += char
      if (key.length === 8) break
    }
  }
  return key
}

// A fresh allocator belongs to one model invocation, never to the cached dictionary.
// Reserve suffixes in every field before issuing the first name: a tool schema or
// later message may already mention an identifier that looks like an alias.
export class RequestAliases {
  private readonly reserved = new Set<string>()
  private readonly names = new Map<string | undefined, Map<string, string>>()
  private readonly groups = new Map<string, { next: number; reserved: Set<number> }>()

  constructor(private readonly allowed?: (alias: string) => boolean) {}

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
    if (RequestAliases.identifier(text[start])) {
      while (RequestAliases.identifier(text[start - 1])) start--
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
    for (const match of text.matchAll(/(?:secret|mask)_[a-zA-Z0-9]{8}/g)) this.reserved.add(match[0])
    for (const match of text.matchAll(/_([1-9]\d*)/g)) {
      if (!match.index || RequestAliases.identifier(text[match.index + match[0].length])) continue
      this.series(text, match.index).reserved.add(Number(match[1]))
    }
    return text
  }

  private secret() {
    // A digits-only suffix could also come from a numbered rule. If a private
    // rule protects the word "secret" itself, avoid putting it back on the wire.
    for (let i = 0; i < 16; i++) {
      const key = randomKey()
      if (/^\d+$/.test(key)) continue
      for (const prefix of ["secret_", "mask_"]) {
        const alias = prefix + key
        if (this.reserved.has(alias)) break
        if (this.allowed && !this.allowed(alias)) continue
        this.reserved.add(alias)
        return alias
      }
    }
    throw new Error("No unambiguous alias available")
  }

  private numbered(base: string) {
    const group = this.series(base, base.length)
    while (group.reserved.has(group.next)) group.next++
    return `${base}_${group.next++}`
  }

  assign = (original: string, base: string | undefined, left?: string, right?: string) => {
    const names = this.names.get(base) ?? new Map<string, string>()
    const known = names.get(original)
    if (known) return RequestAliases.render(known, left, right)
    const alias = base === undefined ? this.secret() : this.numbered(base)
    names.set(original, alias)
    this.names.set(base, names)
    return RequestAliases.render(alias, left, right)
  }
}
