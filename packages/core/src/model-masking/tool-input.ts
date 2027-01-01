type Part = { text: string; pending: boolean }
type Reader = (text: string, final: boolean) => Part

// A tool's JSON arrives in arbitrary fragments. Only rewrite decoded string
// values, never property names, delimiters or numeric literals. Keep the raw
// token spelling when possible (including numbers beyond JS integer precision).
export function toolInputReader(create: () => Reader) {
  const containers: string[] = []
  let key = false
  let quoted: Reader | "key" | undefined
  let escape = ""

  return (chunk: string, final: boolean) => {
    const input = escape + chunk
    escape = ""
    let output = ""
    let start = 0
    let pending = false

    function append(end: number, close: boolean) {
      const raw = input.slice(start, end)
      if (!quoted || quoted === "key") {
        output += raw
        return
      }
      let value = raw
      if (raw.includes("\\")) {
        try {
          value = JSON.parse(`"${raw}"`)
        } catch {
          // Preserve malformed arguments for the provider's input-error path.
          output += quoted("", true).text + raw
          return
        }
      }
      const part = quoted(value, close)
      pending = part.pending
      output += part.text === value ? raw : JSON.stringify(part.text).slice(1, -1)
    }

    for (let i = 0; i < input.length; i++) {
      const char = input[i]
      if (!quoted) {
        if (char === "{" || char === "[") containers.push(char)
        if (char === "}" || char === "]") containers.pop()
        if (char === "{" || char === "," || char === ":") key = char !== ":" && containers.at(-1) === "{"
        if (char !== '"') continue
        output += input.slice(start, i + 1)
        start = i + 1
        quoted = key ? "key" : create()
        continue
      }
      if (char === "\\") {
        // Never split a JSON escape, including \uXXXX, across the decoder.
        const width = input[i + 1] === "u" ? 6 : 2
        if (i + width > input.length) {
          escape = input.slice(i)
          break
        }
        i += width - 1
        continue
      }
      if (char !== '"') continue
      append(i, true)
      quoted = undefined
      start = i
    }
    append(input.length - escape.length, final)
    if (final) output += escape
    return { text: output, pending: pending || !!escape, keep: true }
  }
}

export function toolInput(text: string, rewrite: (value: string) => string) {
  const read = toolInputReader(() => (value) => ({ text: rewrite(value), pending: false }))
  return read(text, true).text
}
