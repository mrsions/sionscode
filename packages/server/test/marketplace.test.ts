import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

it.live("only installs server recommendations, preserving existing skills, settings and private metadata", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("marketplace-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    const file = path.join(global, "globalconfig.json")
    const source = path.join(global, "catalog", "guide")
    const destination = path.join(global, "skills", "guide")
    const metadata = { title: "Example", description: "Example description" }
    const catalog = [
      { ...metadata, type: "skill", id: "guide", path: "catalog/guide" },
      { ...metadata, type: "plugin", id: "extra", package: "./extra.js" },
      {
        ...metadata,
        type: "mcp",
        id: "docs",
        config: { type: "remote", url: "https://example.org", disabled: true, headers: { private: "hidden" } },
      },
    ] as const
    yield* Effect.promise(async () => {
      await fs.mkdir(project)
      await fs.mkdir(path.join(source, "references"), { recursive: true })
      await fs.writeFile(path.join(source, "SKILL.md"), "---\nname: guide\n---\nHello")
      await fs.writeFile(path.join(source, "references", "example.md"), "example")
      await fs.writeFile(path.join(global, "extra.js"), "export default async () => ({})")
      await fs.writeFile(path.join(global, "marketplace.json"), JSON.stringify(catalog))
      await fs.writeFile(file, '{\n // preserve\n "experimental":{"marketplace":true}, "plugins": []\n}')
      await fs.writeFile(path.join(project, "marketplace.json"), JSON.stringify([{ ...catalog[0], id: "untrusted" }]))
    })
    const server = yield* startServer(global)
    const request = (id?: string) =>
      Effect.promise(() => {
        const url = new URL("/api/experimental/marketplace" + (id ? "/install" : ""), server.base)
        url.searchParams.set("location[directory]", project)
        return fetch(url, {
          method: id ? "POST" : "GET",
          headers: { ...server.headers, "content-type": "application/json" },
          body: id ? JSON.stringify({ id }) : undefined,
        })
      })
    const list = (installed: boolean) =>
      Effect.gen(function* () {
        const response = yield* request()
        expect(response.status).toBe(200)
        expect(yield* Effect.promise(() => response.json())).toEqual(
          catalog.map(({ id, type }) => ({ id, type, ...metadata, installed })),
        )
      })
    yield* list(false)
    expect((yield* request("untrusted")).status).toBe(400)
    for (const item of catalog) expect((yield* request(item.id)).status).toBe(204)
    yield* list(true)
    yield* Effect.promise(() => fs.writeFile(path.join(destination, "SKILL.md"), "local edit"))
    for (const item of catalog) expect((yield* request(item.id)).status).toBe(409)
    yield* Effect.promise(async () => {
      expect(await fs.readFile(path.join(destination, "SKILL.md"), "utf8")).toBe("local edit")
      expect(await fs.readFile(path.join(destination, "references", "example.md"), "utf8")).toBe("example")
      const text = await fs.readFile(file, "utf8")
      expect(text).toContain("// preserve")
      expect(JSON.parse(text.replace("// preserve", ""))).toMatchObject({
        plugins: ["./extra.js"],
        mcp: { servers: { docs: catalog[2].config } },
      })
    })
  }),
)
