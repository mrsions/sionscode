import { expect, test } from "../../lab/playwright/test"
import { readFile } from "node:fs/promises"

test.describe("touch diagrams", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test("pinches a maximized diagram without zooming the page", async ({ mount, page }) => {
    const root = await mount("current-session-mermaid--state-graph")
    await root.getByRole("button", { name: "Maximize diagram" }).tap()
    const preview = page.locator('[data-component="diagram-preview"]')
    const level = preview.locator('[data-slot="diagram-preview-zoom-level"]')
    const diagram = preview.locator('[data-slot="diagram-preview-canvas"] > svg')
    await expect(diagram).toContainText("Boundary")
    const fit = Number.parseInt((await level.textContent())!)
    const box = (await diagram.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    const cdp = await page.context().newCDPSession(page)

    const touchPoints = (distance: number) => [
      { x: x - distance, y, id: 0 },
      { x: x + distance, y, id: 1 },
    ]

    const pageScale = await page.evaluate(() => visualViewport?.scale)

    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: touchPoints(30) })
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: touchPoints(90) })
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })

    await expect.poll(async () => Number.parseInt((await level.textContent())!)).toBeGreaterThan(fit)
    expect(await page.evaluate(() => visualViewport?.scale)).toBe(pageScale)
    await expect(page.getByRole("menu", { name: "Diagram actions" })).toHaveCount(0)
  })

  test("opens the four actions by holding the preview", async ({ mount, page }) => {
    const root = await mount("current-session-mermaid--state-graph", { globals: { theme: "dark" } })
    await root.getByRole("button", { name: "Maximize diagram" }).tap()
    const preview = page.locator('[data-component="diagram-preview"]')
    const diagram = preview.locator('[data-slot="diagram-preview-canvas"] > svg')
    await expect(diagram).toContainText("Boundary")
    const box = (await diagram.boundingBox())!
    const cdp = await page.context().newCDPSession(page)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    })
    const menu = page.getByRole("menu", { name: "Diagram actions" })
    await expect(menu.getByRole("menuitem")).toHaveText(["Copy text", "Download text", "Copy image", "Save image"])
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    await expect(menu).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(menu).toHaveCount(0)
    await expect(preview).toBeVisible()
  })
})

test("copies and downloads the Mermaid source and the rendered PNG", async ({ mount, page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const root = await mount("current-session-mermaid--state-graph")
  const diagram = root.locator('[data-component="markdown-mermaid"] > svg')
  await expect(diagram).toContainText("Boundary")
  const menu = page.getByRole("menu", { name: "Diagram actions" })
  const clipboardText = () => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n"))

  await diagram.click({ button: "right" })
  await menu.getByRole("menuitem", { name: "Copy text" }).click()
  await expect.poll(clipboardText).toMatch(/^stateDiagram-v2\n  direction LR\n/)

  await diagram.click({ button: "right" })

  const [text] = await Promise.all([
    page.waitForEvent("download"),
    menu.getByRole("menuitem", { name: "Download text" }).click(),
  ])

  expect(text.suggestedFilename()).toBe("diagram.mmd")
  expect(await readFile((await text.path())!, "utf8")).toBe(await clipboardText())

  await diagram.click({ button: "right" })
  await menu.getByRole("menuitem", { name: "Copy image" }).click()
  await expect
    .poll(() => page.evaluate(async () => (await navigator.clipboard.read()).flatMap((item) => item.types)))
    .toContain("image/png")

  await diagram.click({ button: "right" })

  const [image] = await Promise.all([
    page.waitForEvent("download"),
    menu.getByRole("menuitem", { name: "Save image" }).click(),
  ])

  expect(image.suggestedFilename()).toBe("diagram.png")
  const png = await readFile((await image.path())!)
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a")
  expect(png.readUInt32BE(16)).toBeGreaterThan((await diagram.boundingBox())!.width)
})

test("maximizes a Mermaid diagram to zoom into and move around", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  const root = await mount("current-session-mermaid--state-graph")
  const inline = root.locator('[data-component="markdown-mermaid"] > svg')
  await expect(inline).toContainText("Boundary")
  await root.locator('[data-component="markdown-code"]').hover()
  await root.getByRole("button", { name: "Maximize diagram" }).click()

  const preview = page.locator('[data-component="diagram-preview"]')
  const diagram = preview.locator('[data-slot="diagram-preview-canvas"] > svg')
  const level = preview.locator('[data-slot="diagram-preview-zoom-level"]')
  await expect(diagram).toContainText("Boundary")
  expect((await diagram.boundingBox())!.width).toBeGreaterThan((await inline.boundingBox())!.width)
  const fit = (await level.textContent())!
  const close = preview.getByRole("button", { name: "Close" })
  const menu = page.getByRole("menu", { name: "Diagram actions" })

  await close.press("Shift+F10")
  await expect(menu.getByRole("menuitem", { name: "Copy text" })).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(menu.getByRole("menuitem", { name: "Download text" })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(menu).toHaveCount(0)
  await expect(close).toBeFocused()

  await preview.getByRole("button", { name: "Zoom in" }).click()
  await expect(level).not.toHaveText(fit)
  await expect(preview.locator('[data-slot="diagram-preview-body"]')).toHaveAttribute("data-zoomed", "")

  // An arrow key moves the view right, so the diagram moves left.
  const x = (await diagram.boundingBox())!.x
  await page.keyboard.press("ArrowRight")
  await expect.poll(async () => (await diagram.boundingBox())!.x).toBeLessThan(x - 10)

  // The first Escape zooms back to fit, the second closes, and the diagram is still in the message.
  await page.keyboard.press("Escape")
  await expect(level).toHaveText(fit)
  await page.keyboard.press("Escape")
  await expect(preview).toHaveCount(0)
  await expect(inline).toBeVisible()
})

test("opens a small diagram at its drawn size", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  const root = await mount("current-session-mermaid--diagrams")
  await root.locator('[data-component="markdown-code"]').first().hover()
  await root.getByRole("button", { name: "Maximize diagram" }).first().click()
  const preview = page.locator('[data-component="diagram-preview"]')
  await expect(preview.locator('[data-slot="diagram-preview-canvas"] > svg')).toContainText("Client")
  await expect(preview.locator('[data-slot="diagram-preview-zoom-level"]')).toHaveText("100%")
})
