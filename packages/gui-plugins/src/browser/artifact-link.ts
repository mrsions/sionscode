import { remotePath } from "./remote-address"

const route = "/api/experimental/artifacts/"

export function artifactViewPath(item: { id: string; path: string }) {
  return `${route}${item.id}/view/${item.path}`
}

/** Parse the path as written, before URL normalization could erase a traversal or repair an authority. */
function parts(value: string) {
  const match = /^(art_[a-zA-Z0-9]+)\/(.*)$/u.exec(value)

  if (!match || /[?#\s\x00-\x1f]/u.test(value)) return
  const path = match[2] ? remotePath(match[2], "", true) : ""

  if (path === undefined) return

  return { id: match[1], path: path.split("/").map(encodeURIComponent).join("/") }
}

/** Only the view route on this exact server (never its metadata, or a look-alike origin). */
export function artifactLink(href: string, server: string) {
  const authority = /^(https?:\/\/[^/?#\\\s@]+)(\/.*)$/iu.exec(href)
  // Compare origins as URLs, but compare paths as written: a URL parser would erase dot segments.
  const base = authority && URL.canParse(server) && URL.canParse(authority[1]) ? new URL(server) : undefined
  const prefix = `${base?.pathname.replace(/\/+$/, "") ?? ""}${route}`

  const rest = href.startsWith(route)
    ? href.slice(route.length)
    : base &&
        authority &&
        !base.username &&
        !base.password &&
        new URL(authority[1]).origin === base.origin &&
        authority[2].startsWith(prefix)
      ? authority[2].slice(prefix.length)
      : undefined

  const match = rest && /^(art_[a-zA-Z0-9]+)\/view(?:\/(.*))?$/u.exec(rest)
  const item = match && parts(`${match[1]}/${match[2] ?? ""}`)

  return item ? `artifact://${item.id}/${item.path}` : undefined
}

export function artifactAddress(address: string) {
  return address.startsWith("artifact://") ? parts(address.slice(11)) : undefined
}

/** A grant translates only its own origin. No page-supplied query, fragment or path becomes an API selector. */
export function artifactResource(url: string, host: string, id: string) {
  const prefix = `oc-preview://${host}/`

  if (!url.startsWith(prefix)) return
  const item = parts(`${id}/${url.slice(prefix.length).split(/[?#]/, 1)[0]}`)

  return item && { display: `artifact://${id}/${item.path}`, route: artifactViewPath(item) }
}

/** Keep the document query and fragment out of both the artifact address and the ticket request. */
export function artifactPreview(href: string, server: string) {
  const path = href.split(/[?#]/, 1)[0]
  const address = artifactLink(path, server)
  const item = address && artifactAddress(address)

  if (!item || !URL.canParse(server)) return
  const base = new URL(server)

  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.search || base.hash) return

  const suffix = href.slice(path.length)
  const query = new URLSearchParams(suffix.split("#", 1)[0])

  for (const name of query.keys()) {
    if (name === "auth_token" || name === "location" || name.startsWith("location[")) return
  }

  const root = `${base.href.replace(/\/+$/, "")}${route}${item.id}/preview/`

  return {
    id: item.id,
    url: (ticket: string) => `${root}${encodeURIComponent(ticket)}/${item.path}${suffix}`,
  }
}
