export function downloadDiagram(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function diagramPNG(svg: SVGSVGElement) {
  const width = svg.width.baseVal.value
  const height = svg.height.baseVal.value
  const clone = svg.cloneNode(true)

  if (!(clone instanceof SVGSVGElement)) throw new Error()
  const style = getComputedStyle(svg)

  // The standalone image must carry the theme values it normally inherits from the Markdown or preview.
  for (const property of style) {
    if (property.startsWith("--pele-")) clone.style.setProperty(property, style.getPropertyValue(property))
  }

  clone.style.width = `${width}px`
  clone.style.height = `${height}px`
  const xml = new XMLSerializer().serializeToString(clone)
  const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }))
  const image = new Image()
  image.src = url

  try {
    await image.decode()
    // Bound pixel allocation for large diagrams, preserving the aspect ratio and the entire drawing.
    const scale = Math.min(2, 4096 / Math.max(width, height))
    const canvas = document.createElement("canvas")
    canvas.width = Math.max(1, Math.ceil(width * scale))
    canvas.height = Math.max(1, Math.ceil(height * scale))
    const context = canvas.getContext("2d")

    if (!context) throw new Error()
    context.fillStyle = clone.style.getPropertyValue("--pele-bg")
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)

    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error())), "image/png"),
    )
  } finally {
    URL.revokeObjectURL(url)
  }
}
