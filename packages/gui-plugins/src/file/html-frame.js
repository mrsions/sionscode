// A classic script: the web UI's CSP permits this bundled asset, not an inline script in a blob frame.
// Hand the parent a private port before author scripts run. The document never gets a server URL or credentials.
;(() => {
  const script = document.currentScript
  const token = script.dataset.preview
  script.remove()
  const { port1, port2 } = new MessageChannel()
  parent.postMessage(token, "*", [port2])
  const send = port1.postMessage.bind(port1)

  const relative = (href) => href && !/^(?:[a-z][\w+.-]*:|[\\/#?])/i.test(href) && !document.querySelector("base[href]")

  document.addEventListener("DOMContentLoaded", () => {
    const images = new Map()
    port1.onmessage = ({ data }) => {
      const url = URL.createObjectURL(data.blob)
      for (const image of images.get(data.href)) {
        if (image.getAttribute("src")?.trim() === data.href) image.src = url
      }
      images.delete(data.href)
    }

    for (const image of document.images) {
      const href = image.getAttribute("src")?.trim()
      if (!relative(href)) continue
      const group = images.get(href)
      if (group) {
        group.push(image)
        continue
      }

      images.set(href, [image])
      send({ op: "image", href })
    }
  })

  document.addEventListener("click", (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return
    const anchor = event.target instanceof Element && event.target.closest("a[href]")
    if (!anchor) return
    const href = anchor.getAttribute("href").trim()
    if (!relative(href) && !/^https?:\/\//i.test(href)) return
    event.preventDefault()
    send({ op: "open", href })
  })
})()
