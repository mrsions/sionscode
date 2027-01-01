import { Plugin } from "@opencode/plugin/tui"
import { rename } from "node:fs/promises"

async function report(name: string, value: unknown) {
  const target = new URL(`./${name}.json`, import.meta.url)
  const temporary = new URL(`./${name}.tmp`, import.meta.url)
  await Bun.write(temporary, JSON.stringify(value))
  await rename(temporary, target)
}

// Keep namespaces and methods as real plugins do, including across managed reconnects.
export default Plugin.define({
  id: "fixture.client-reads",
  setup(context) {
    const client = context.client
    const list = client.message.list
    const get = client.session.message.get
    const subscribe = client.event.subscribe
    const abort = new AbortController()
    let reads = 0
    async function read() {
      const listed = await list({ sessionID: "ses_plugin_probe" })
      const fetched = await get({ sessionID: "ses_plugin_probe", messageID: "msg_probe" })
      await report(`read-${++reads}`, { listed, fetched })
    }
    const task = (async () => {
      await read()
      while (!abort.signal.aborted) {
        for await (const event of subscribe({ signal: abort.signal })) {
          if (event.type === "server.connected") continue
          await report(`event-${reads}`, {
            event,
            display: context.data.session.message.get("ses_media_refs", "msg_probe"),
          })
        }
        if (!abort.signal.aborted) await read()
      }
    })()
    return async () => {
      abort.abort()
      await task
    }
  },
})
