import { expect, test, type Locator, type Page, type Request } from "@playwright/test"
import { holdRoute, sessionHref } from "../utils/app"
import { fixture, mockStressTimeline } from "../utils/session-fixture"
import { fileNode, openSession } from "../utils/workspace"

test.use({ viewport: { width: 390, height: 844 } })

// An accessible name can still be complete when the end of the visible label is clipped.
async function expectLabelEndVisible(label: Locator) {
  await expect
    .poll(() =>
      label.evaluate((el) => {
        const range = document.createRange()
        const tree = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        let last: Node | undefined

        while (tree.nextNode()) {
          if (tree.currentNode.textContent?.trim()) last = tree.currentNode
        }

        if (!last) return false

        range.selectNodeContents(last)
        const text = range.getBoundingClientRect()

        for (let node = last.parentElement; node; node = node.parentElement) {
          if (getComputedStyle(node).overflowX === "visible") continue

          const box = node.getBoundingClientRect()

          if (text.right > box.right + 1 || text.left < box.left - 1) return false
        }

        return true
      }),
    )
    .toBe(true)
}

async function openFiles(page: Page) {
  await page
    .getByRole("tablist", { name: "Session view", exact: true })
    .getByRole("tab", { name: "More...", exact: true })
    .click()
  await page
    .getByRole("dialog", { name: "More options", exact: true })
    .getByRole("button", { name: "Files", exact: true })
    .click()
}

test("clearing a file search returns to the same place in an expanded folder", async ({ page }) => {
  await page.clock.install()
  const directory = "C:/OpenCode/Invoices"
  const paths = Array.from({ length: 100 }, (_, i) => `src/invoice-${String(i).padStart(2, "0")}.ts`)
  await openSession(page, {
    name: "Invoices",
    directory,
    fileList: (path) =>
      path === "src" ? paths.map((file) => fileNode(directory, file)) : [fileNode(directory, "src", "directory")],
    findFiles: () => [fileNode(directory, "src/invoice-01.ts")],
    fileContent: (path) => `contents:${path}`,
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const filter = files.getByRole("combobox", { name: "Filter files", exact: true })
  await expect(page.getByRole("tab", { name: "More...", exact: true })).toBeFocused()
  await files.getByRole("treeitem", { name: "src", exact: true }).click()
  await expect(files.getByRole("treeitem", { name: "invoice-00.ts", exact: true })).toBeInViewport()
  const invoice = files.getByRole("treeitem", { name: "invoice-99.ts", exact: true })
  await files.locator("[data-file-tree-virtualized-scroll]").evaluate((tree) => (tree.scrollTop = tree.scrollHeight))
  await expect(invoice).toBeInViewport({ ratio: 1 })

  await filter.fill("invoice-01")
  await expect(files.getByRole("option", { name: "src/invoice-01.ts", exact: true })).toBeInViewport()
  // Keep the scroll guard's timer from expiring before we can test the first tap.
  const now = await page.evaluate(() => Date.now())
  await page.clock.pauseAt(now + 1_000)
  await filter.press("Escape")
  await expect(filter).toHaveValue("")
  await expect(invoice).toBeInViewport({ ratio: 1 })
  await expect(filter).toBeFocused()
  // A locator click would wait for the row to accept input, masking a dropped tap.
  const box = (await invoice.boundingBox())!
  const touch = await page.context().newCDPSession(page)
  await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true })
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
  })
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  await page.clock.resume()
  await expect(files.getByText("contents:src/invoice-99.ts", { exact: true })).toBeVisible()
})

test("mobile file results show names and distinguishing folders without sideways scrolling", async ({ page }) => {
  const directory = "C:/OpenCode/Orders"
  const prefix = "workspaces/customer-portal/packages/components/integrations/generated"
  const paths = ["billing", "shipping"].map((folder) => `${prefix}/${folder}/src/pages/shared/orders.ts`)
  await openSession(page, {
    name: "Orders",
    directory,
    fileList: () => [],
    findFiles: () => paths.map((path) => fileNode(directory, path)),
    fileContent: (path) => (path === paths[1] ? "Shipping orders" : "Billing orders"),
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  await expect(page.getByRole("tab", { name: "More...", exact: true })).toBeFocused()
  await files.getByRole("combobox", { name: "Filter files", exact: true }).fill("orders")
  const options = files.getByRole("option")
  await expect(options).toHaveCount(2)

  for (const folder of ["billing", "shipping"]) {
    const option = options.filter({ hasText: folder })
    await expect(option.getByText("orders.ts", { exact: true })).toBeInViewport({ ratio: 1 })
    await expect(option.getByText(folder, { exact: true })).toBeInViewport({ ratio: 1 })
  }

  await options.filter({ hasText: "shipping" }).click()
  await expect(files.getByText("Shipping orders", { exact: true })).toBeInViewport()
})

test("mobile tabs and preview distinguish same-name files even when their folders share a long prefix", async ({ page }) => {
  const directory = "C:/OpenCode/Regions"
  const folders = ["east", "west"].map((region) => "customer-international-transaction-report-" + region)
  const paths = folders.map((folder) => folder + "/src/orders.ts")
  await openSession(page, {
    name: "Regions",
    directory,
    fileList: () => [],
    findFiles: () => paths.map((path) => fileNode(directory, path)),
    fileContent: (path) => "contents:" + path,
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const filter = files.getByRole("combobox", { name: "Filter files", exact: true })
  const tabs = files.getByRole("tablist", { name: "Open files", exact: true })
  const tab = (folder: string) => tabs.getByRole("tab", { name: "orders.ts · " + folder, exact: true })
  await expect(page.getByRole("tab", { name: "More...", exact: true })).toBeFocused()

  for (const path of paths) {
    await filter.fill("orders")
    await files.getByRole("option", { name: path, exact: true }).click()
    await expect(files.getByText("contents:" + path, { exact: true })).toBeVisible()

    if (path === paths[0]) await files.getByRole("button", { name: "All files", exact: true }).click()
  }

  const previewFolder = files.locator('[data-slot="artifact-filename-directory"]')
  const west = tab(folders[1])
  await expect(west).toHaveAttribute("aria-selected", "true")
  await expectLabelEndVisible(west)
  await expect(previewFolder).toHaveText(folders[1])
  await expectLabelEndVisible(previewFolder)

  const east = tab(folders[0])
  await east.click()
  await expect(east).toHaveAttribute("aria-selected", "true")
  await expectLabelEndVisible(east)
  await expect(previewFolder).toHaveText(folders[0])
  await expectLabelEndVisible(previewFolder)
})

test("mobile file tabs and the preview keep the distinguishing end of long file names visible", async ({ page }) => {
  const directory = "C:/OpenCode/Reports"
  const names = ["02481.ts", "02482.ts"].map((end) => "orders-international-customer-transaction-history-" + end)
  await openSession(page, {
    name: "Reports",
    directory,
    fileList: () => [],
    findFiles: () => names.map((name) => fileNode(directory, "reports/" + name)),
    fileContent: (path) => "contents:" + path,
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const filter = files.getByRole("combobox", { name: "Filter files", exact: true })
  const tabs = files.getByRole("tablist", { name: "Open files", exact: true })
  await expect(page.getByRole("tab", { name: "More...", exact: true })).toBeFocused()

  for (const name of names) {
    await filter.fill("orders")
    await files.getByRole("option", { name: "reports/" + name, exact: true }).click()
    await expect(tabs.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true")

    if (name === names[0]) await files.getByRole("button", { name: "All files", exact: true }).click()
  }

  const selected = tabs.getByRole("tab", { name: names[1], exact: true })
  const title = files.locator('[data-slot="artifact-filename-name"]')

  for (const label of [selected, title]) {
    await expect(label).toHaveText(names[1])
    await expectLabelEndVisible(label)
  }
})

test("an expanded folder distinguishes loading, failure and an empty retry", async ({ page }) => {
  const directory = "C:/OpenCode/Archive"
  const north = "InternationalCustomerSupportReports2026North"
  const south = "InternationalCustomerSupportReports2026South"
  const pending = Promise.withResolvers<void>()
  await openSession(page, {
    name: "Archive",
    directory,
    fileList: (path) => (path ? [] : [fileNode(directory, north, "directory"), fileNode(directory, south, "directory")]),
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const folder = files.getByRole("treeitem", { name: north, exact: true })
  const other = files.getByRole("treeitem", { name: south, exact: true })
  await expect(folder).toHaveAttribute("aria-expanded", "false")
  await page.route(
    "**/api/fs/list?*",
    async (route) => {
      await pending.promise
      await route.fulfill({ status: 503, json: { name: "UnknownError", data: { message: "Archive unavailable" } } })
    },
    { times: 2 },
  )

  try {
    await folder.click()
    await expect(folder).toContainText("Loading")
  } finally {
    pending.resolve()
  }

  const alerts = files.getByRole("alert")
  await expect(alerts).toContainText("Archive unavailable")
  await other.click()
  await expect(alerts).toHaveCount(2)

  // A shared prefix is not enough to identify which folder the adjacent button retries.
  for (const name of [north, south]) {
    const path = alerts.getByText(name, { exact: true })
    await expect(path).toBeInViewport({ ratio: 1 })
    await expect.poll(() => path.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  }

  // The remaining retry button moves under the finger as soon as the first request starts.
  const retry = alerts.filter({ hasText: north }).getByRole("button", { name: "Try again" })
  const box = (await retry.boundingBox())!
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const touch = await page.context().newCDPSession(page)
  await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true })
  const start = Date.now() / 1000

  for (const timestamp of [start, start + 0.1]) {
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point], timestamp })
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: timestamp + 0.04 })
  }

  await expect(folder).toContainText("Empty folder")
  await expect(folder).toHaveAttribute("aria-expanded", "true")
  await expect(alerts).toHaveCount(1)
  await expect(alerts).toContainText(south)
  await alerts.getByRole("button", { name: "Try again" }).click()
  await expect(other).toContainText("Empty folder")
  await expect(alerts).toHaveCount(0)
})

test("a scrolled-off folder ignores blank clicks but arrow navigation reveals its name", async ({ page }) => {
  const directory = "C:/OpenCode/Reports"
  const name = "transactions-".repeat(10) + "summary.ts"
  await openSession(page, {
    name: "Reports",
    directory,
    fileList: (path) =>
      path ? [fileNode(directory, "archive/" + name)] : [fileNode(directory, "archive", "directory")],
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const folder = files.getByRole("treeitem", { name: "archive", exact: true })
  await folder.click()
  const file = files.getByRole("treeitem", { name, exact: true })
  await expect(file).toBeInViewport()
  await folder.press("ArrowDown")
  await expect(file).toBeFocused()
  const pane = files.locator("[data-file-tree-virtualized-scroll]")
  await pane.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true })
        el.scrollLeft = el.scrollWidth
      }),
  )

  // The button spans the widest row, so it intersects the pane even when its text is entirely offscreen.
  const labelPosition = () =>
    folder.getByText("archive", { exact: true }).evaluate((label) => {
      const range = document.createRange()
      range.selectNodeContents(label)
      const text = range.getBoundingClientRect()
      const view = label.closest("[data-file-tree-virtualized-scroll]")!.getBoundingClientRect()

      if (text.right <= view.left) return "hidden"

      return text.left >= view.left && text.right <= view.right ? "visible" : "partial"
    })

  await expect.poll(labelPosition).toBe("hidden")
  // Wait out the scroll guard, then click the blank area without a locator scrolling the name back into view.
  await expect(folder).toHaveCSS("pointer-events", "auto")
  const view = (await pane.boundingBox())!
  const row = (await folder.boundingBox())!
  await page.mouse.click(view.x + view.width / 2, row.y + row.height / 2)
  await expect(folder).toHaveAttribute("aria-expanded", "true")
  await expect(file).toBeFocused()
  await expect.poll(labelPosition).toBe("hidden")

  await page.keyboard.press("ArrowUp")
  await expect(folder).toBeFocused()
  await expect.poll(labelPosition).toBe("visible")
})

test("keyboard folder retry keeps focus on failure and returns it to the recovered folder", async ({ page }) => {
  const directory = "C:/OpenCode/Reports"
  await openSession(page, {
    name: "Reports",
    directory,
    fileList: (path) =>
      path
        ? [fileNode(directory, "archive/summary.ts")]
        : [fileNode(directory, "archive", "directory"), fileNode(directory, "team", "directory")],
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const folder = files.getByRole("treeitem", { name: "archive", exact: true })
  await expect(folder).toHaveAttribute("aria-expanded", "false")
  await page.route(
    "**/api/fs/list?*",
    (route) => route.fulfill({ status: 503, json: { name: "UnknownError", data: { message: "Unavailable" } } }),
    { times: 2 },
  )
  await folder.click()
  const retry = files.getByRole("button", { name: "Try again" })
  await expect(retry).toBeVisible()
  await files.getByRole("combobox").focus()
  await page.keyboard.press("Tab")
  await expect(retry).toBeFocused()
  const pending = await holdRoute(page, "**/api/fs/list?*")

  try {
    await page.keyboard.press("Enter")
    await pending.arrived
    await expect(retry).toBeFocused()
    await expect(retry).toBeDisabled()
  } finally {
    pending.release()
  }

  await expect(retry).toBeEnabled()
  await expect(retry).toBeFocused()
  await page.keyboard.press("Space")
  const summary = files.getByRole("treeitem", { name: "summary.ts", exact: true })
  await expect(summary).toBeInViewport()
  await expect(folder).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(summary).toBeFocused()
})

test("late folder contents cannot take a tap from the file they move", async ({ page }) => {
  const directory = "C:/OpenCode/Invoices"
  const children = Promise.withResolvers<void>()
  await openSession(page, {
    name: "Invoices",
    directory,
    fileList: async (path) => {
      if (path !== "archive") return [fileNode(directory, "archive", "directory"), fileNode(directory, "invoice.ts")]
      await children.promise

      return [fileNode(directory, "archive/summary.ts")]
    },
    fileContent: (path) => `contents:${path}`,
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const archive = files.getByRole("treeitem", { name: "archive", exact: true })
  const invoice = files.getByRole("treeitem", { name: "invoice.ts", exact: true })
  await archive.click()
  await expect(archive).toHaveAttribute("aria-expanded", "true")
  await expect(invoice).toBeInViewport({ ratio: 1 })
  const box = (await invoice.boundingBox())!
  const touch = await page.context().newCDPSession(page)
  await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true })

  try {
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    })
  } finally {
    children.resolve()
  }

  const summary = files.getByRole("treeitem", { name: "summary.ts", exact: true })
  await expect(summary).toBeInViewport({ ratio: 1 })
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  await expect(invoice).toBeInViewport({ ratio: 1 })
  await invoice.click()
  await expect(files.getByText("contents:invoice.ts", { exact: true })).toBeVisible()
})

test("a new file result cannot take a tap that started on the previous search", async ({ page }) => {
  const directory = "C:/OpenCode/Reports"
  await openSession(page, {
    name: "Reports",
    directory,
    fileList: () => [],
    findFiles: ({ query }) => [fileNode(directory, `${query}.ts`)],
    fileContent: (path) => `contents:${path}`,
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const filter = files.getByRole("combobox", { name: "Filter files", exact: true })
  await expect(page.getByRole("tab", { name: "More...", exact: true })).toBeFocused()
  await filter.fill("report")
  const old = files.getByRole("option", { name: "report.ts", exact: true })
  await expect(old).toHaveAttribute("aria-selected", "true")
  const box = (await old.boundingBox())!
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const pending = await holdRoute(page, "**/api/fs/find?*")
  const touch = await page.context().newCDPSession(page)
  await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true })

  try {
    await filter.fill("report-new")
    await pending.arrived
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] })
  } finally {
    pending.release()
  }

  const current = files.getByRole("option", { name: "report-new.ts", exact: true })
  await expect(current).toHaveAttribute("aria-selected", "true")
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  await expect(filter).toBeFocused()
  await expect(filter).toHaveValue("report-new")
  await expect(current).toBeInViewport()
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] })
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  await expect(files.getByText("contents:report-new.ts", { exact: true })).toBeVisible()
})

test("refining a file search reveals the choice and clearing it forgets that choice", async ({ page }) => {
  const directory = "C:/OpenCode/Reports"
  await openSession(page, {
    name: "Reports",
    directory,
    fileList: () => [],
    findFiles: ({ query }) => Array.from({ length: 40 }, (_, i) => fileNode(directory, `${query}-${i + 1}.ts`)),
    fileContent: (path) => `contents:${path}`,
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const filter = files.getByRole("combobox", { name: "Filter files", exact: true })
  await expect(page.getByRole("tab", { name: "More...", exact: true })).toBeFocused()
  await filter.fill("report")
  const first = files.getByRole("option", { name: "report-1.ts", exact: true })
  await expect(first).toBeInViewport({ ratio: 1 })
  await first.evaluate((row) => row.closest("[data-scrollable]")!.scrollBy(0, row.clientHeight / 2))
  await expect(first).toBeInViewport()
  await expect(first).not.toBeInViewport({ ratio: 1 })

  await filter.fill("report-new")
  const result = files.getByRole("option", { name: "report-new-1.ts", exact: true })
  await expect(result).toBeInViewport({ ratio: 1 })
  await filter.press("ArrowDown")
  await expect(files.getByRole("option", { selected: true })).toHaveAccessibleName("report-new-2.ts")
  await filter.press("Escape")
  await expect(filter).toHaveValue("")
  await filter.fill("report-new")
  await expect(result).toHaveAttribute("aria-selected", "true")
  await expect(filter).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(files.getByText("contents:report-new-1.ts", { exact: true })).toBeVisible()
})

test("a scrolled file filter reveals a hidden keyboard choice before opening it", async ({ page }) => {
  const directory = "C:/OpenCode/Reports"
  const paths = Array.from({ length: 100 }, (_, index) => `report-${index + 1}.ts`)
  await openSession(page, {
    name: "Reports",
    directory,
    fileList: () => [],
    findFiles: () => paths.map((path) => fileNode(directory, path)),
    fileContent: (path) => `contents:${path}`,
  })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  const filter = files.getByRole("combobox", { name: "Filter files", exact: true })
  const first = files.getByRole("option", { name: "report-1.ts", exact: true })
  const last = files.getByRole("option", { name: "report-100.ts", exact: true })
  // The closing More dialog returns focus to its trigger before we start typing.
  await expect(page.getByRole("tab", { name: "More...", exact: true })).toBeFocused()
  await filter.fill("report")
  await expect(first).toHaveAttribute("aria-selected", "true")

  const scrollToEnd = async () => {
    await files.getByRole("listbox").evaluate((list) => list.scrollIntoView({ block: "end" }))
    await expect(last).toBeInViewport({ ratio: 1 })
    await expect(first).not.toBeInViewport()
    await expect(filter).toBeFocused()
  }

  await scrollToEnd()
  await page.keyboard.press("ArrowUp")
  await expect(first).toBeInViewport({ ratio: 1 })

  await scrollToEnd()
  await page.keyboard.down("Enter")
  await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")
  await expect(first).toBeInViewport({ ratio: 1 })
  await expect(filter).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(files.getByText("contents:report-1.ts", { exact: true })).toBeVisible()
})

test("retrying a mobile file filter keeps the query ready for keyboard selection", async ({ page }) => {
  const directory = "C:/OpenCode/Filter"
  await openSession(page, {
    name: "Filter",
    directory,
    fileList: () => [],
    findFiles: ({ query }) => (query === "target" ? [fileNode(directory, "target.ts")] : []),
    fileContent: (path) => `contents:${path}`,
  })
  await openFiles(page)
  // The closing More drawer returns focus before the filter can own keyboard input.
  await expect(page.getByRole("tab", { name: "More...", exact: true })).toBeFocused()
  const files = page.locator('[data-slot="session-mobile-files"]')
  const filter = files.getByRole("combobox", { name: "Filter files", exact: true })
  await page.route("**/api/fs/find?*", (route) => route.fulfill({ status: 503, json: { message: "Unavailable" } }), {
    times: 1,
  })
  await filter.fill("target")
  const retry = files.getByRole("button", { name: "Try again", exact: true })
  await expect(retry).toBeVisible()
  await retry.focus()
  await page.keyboard.down("Enter")
  await expect(files.getByRole("option", { name: "target.ts", exact: true })).toBeVisible()
  await expect(filter).toHaveValue("target")
  await expect(filter).toBeFocused()

  // Holding the key that retried the search must not also open its first result.
  await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")
  await expect(filter).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(files.getByText("contents:target.ts", { exact: true })).toBeVisible()
})

test("mobile files browse, comment, search, and close tabs", async ({ page }) => {
  await mockStressTimeline(page, {
    fileList: (path) => (path ? [] : ["first.ts", "second.ts"].map((name) => fileNode(fixture.directory, name))),
    fileContent: (path) => `contents:${path}`,
    findFiles: ({ query }) =>
      ["first.ts", "second.ts"].flatMap((path) => (path.includes(query) ? [fileNode(fixture.directory, path)] : [])),
  })
  await page.goto(sessionHref(fixture.targetID))
  const navigation = page.getByRole("tablist", { name: "Session view", exact: true })
  await openFiles(page)
  const files = page.locator('[data-slot="session-mobile-files"]')
  await files.getByRole("treeitem", { name: "first.ts", exact: true }).click()
  await expect(files.getByText("contents:first.ts", { exact: true })).toBeVisible()
  await files.locator('[data-column-number="1"]').click()
  const editor = files.locator('[data-component="line-comment-v2"][data-variant="editor"]')
  await expect(editor.getByRole("textbox")).toBeVisible()

  const fullWidth = async (card: typeof editor) => {
    const panel = (await files.boundingBox())!
    const box = await card.boundingBox()

    return !!box && Math.abs(box.x - panel.x - 12) < 2 && Math.abs(box.width - panel.width + 24) < 2
  }

  for (const width of [390, 700]) {
    await page.setViewportSize({ width, height: 844 })
    await expect.poll(() => fullWidth(editor)).toBe(true)
  }

  await editor.getByRole("textbox").fill("Full-width file comment")
  await editor.getByRole("button", { name: "Comment", exact: true }).click()
  const comment = files.locator('[data-component="line-comment-v2"][data-variant="display"]')
  await expect(comment).toContainText("Full-width file comment")
  await expect.poll(() => fullWidth(comment)).toBe(true)
  // A click on the card itself opens its editor.
  await comment.getByText("Full-width file comment", { exact: true }).click()
  await expect(editor.getByRole("textbox", { name: "Comment", exact: true })).toHaveValue("Full-width file comment")
  await editor.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(editor).toHaveCount(0)
  await expect(comment).toContainText("Full-width file comment")

  await page.setViewportSize({ width: 390, height: 844 })
  // Its composer chip reveals the comment without leaving the conversation.
  const session = navigation.getByRole("tab", { name: "Session", exact: true })
  await session.click()
  await page
    .locator('[data-component="composer-attachments"]')
    .getByText("Full-width file comment", { exact: true })
    .click()
  await expect(session).toHaveAttribute("aria-selected", "true")
  await expect(page.getByRole("textbox", { name: "Prompt", exact: true })).toBeVisible()
  await openFiles(page)
  await expect(files.getByText("contents:first.ts", { exact: true })).toBeVisible()
  const filter = files.getByRole("combobox", { name: "Filter files", exact: true })
  await expect(filter).toBeHidden()
  await files.getByRole("button", { name: "All files", exact: true }).click()
  await filter.fill("second")
  await files.getByRole("option", { name: "second.ts", exact: true }).click()
  await expect(files.getByText("contents:second.ts", { exact: true })).toBeVisible()
  const openTabs = files.getByRole("tablist", { name: "Open files", exact: true })
  await expect(openTabs.getByRole("tab")).toHaveText(["first.ts", "second.ts"])
  await openTabs.getByRole("tab", { name: "first.ts", exact: true }).click()
  await expect(files.getByText("contents:first.ts", { exact: true })).toBeVisible()
  await navigation.getByRole("tab", { name: "Session", exact: true }).click()
  await openFiles(page)
  await expect(files.getByText("contents:first.ts", { exact: true })).toBeVisible()
  await files
    .locator('[data-slot="tabs-v2-trigger-wrapper"]')
    .filter({ has: page.getByRole("tab", { name: "first.ts", exact: true }) })
    .getByRole("button", { name: "Close tab", exact: true })
    .click()
  await expect(openTabs.getByRole("tab")).toHaveText(["second.ts"])
  await expect(files.getByText("contents:second.ts", { exact: true })).toBeVisible()
  await files.getByRole("button", { name: "Close tab", exact: true }).click()
  await expect(filter).toBeVisible()
  await expect(openTabs.getByRole("tab")).toHaveCount(0)
})

test("mobile changes summarize expanded diffs, stage comments, wrap by setting, and open files", async ({ page }) => {
  const held = Promise.withResolvers<void>()
  await mockStressTimeline(page, {
    vcsDiff: [
      {
        file: "added.ts",
        status: "added",
        additions: 1,
        deletions: 0,
        patch:
          "diff --git a/added.ts b/added.ts\n--- /dev/null\n+++ b/added.ts\n@@ -0,0 +1 @@\n+export const added = 1\n",
      },
      {
        file: "removed.ts",
        status: "deleted",
        additions: 0,
        deletions: 1,
        patch:
          "diff --git a/removed.ts b/removed.ts\n--- a/removed.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const removed = 1\n",
      },
      {
        file: "modified.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: `diff --git a/modified.ts b/modified.ts\n--- a/modified.ts\n+++ b/modified.ts\n@@ -1 +1 @@\n-export const value = 1\n+export const value = "${"long content ".repeat(30)}"\n`,
      },
      {
        file: "src/review.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch:
          "diff --git a/src/review.ts b/src/review.ts\n--- a/src/review.ts\n+++ b/src/review.ts\n@@ -1,3 +1,3 @@\n export const first = 1\n-export const value = 'before'\n+export const value = 'after'\n export const last = 3\n",
      },
    ],
    fileContent: async (path) => {
      if (path === "modified.ts") await held.promise

      return `contents:${path}`
    },
  })
  await page.goto(sessionHref(fixture.targetID))
  const navigation = page.getByRole("tablist", { name: "Session view", exact: true })
  const files = page.locator('[data-slot="session-mobile-files"]')
  await navigation.getByRole("tab", { name: "Changes", exact: true }).click()
  const review = page.locator('[data-component="session-review"]')
  await expect(review.getByRole("button", { name: "Expand all", exact: true })).toBeVisible()
  await page.evaluate(() => (document.documentElement.dir = "rtl"))

  for (const change of [
    { file: "added.ts", status: "Added", additions: "+1", deletions: "-0" },
    { file: "removed.ts", status: "Removed", additions: "+0", deletions: "-1" },
    { file: "modified.ts", status: undefined, additions: "+1", deletions: "-1" },
  ]) {
    const item = review.locator(`[data-file="${change.file}"]`)
    const trigger = item.getByRole("button", { name: change.file, exact: true })
    const summary = item.locator('[data-slot="session-review-change-summary"]')
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger.locator('[data-component="diff-changes"]')).toHaveCount(0)
    await expect(trigger.locator('[data-slot="session-review-change"]')).toHaveCount(0)
    await expect(summary).toHaveCount(0)
    await trigger.click()
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await expect(summary.getByRole("button", { name: "Open file", exact: true })).toBeVisible()
    await expect(summary.locator('[data-slot="diff-changes-additions"]')).toHaveText(change.additions)
    await expect(summary.locator('[data-slot="diff-changes-deletions"]')).toHaveText(change.deletions)

    if (change.status) await expect(summary.getByText(change.status, { exact: true })).toBeVisible()
    await trigger.click()
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(summary).toHaveCount(0)
  }

  await expect(review.locator('[data-slot="session-review-view-button"]')).toHaveCount(0)
  const modified = review.locator('[data-file="modified.ts"]')
  await modified.getByRole("button", { name: "modified.ts", exact: true }).click()
  await expect(modified.locator("[data-line-number-content]")).toHaveText(["1", "1"])
  await expect(modified.locator("[data-diff]")).not.toHaveAttribute("data-disable-line-numbers")
  await expect(modified.locator("[data-diff]")).toHaveAttribute("data-overflow", "wrap")
  await expect(review.getByRole("button", { name: "Diff options", exact: true })).toHaveCount(0)

  // A line comment is staged into the composer context without writing anything to the server.
  const writes: string[] = []

  const recordWrite = (request: Request) => {
    if (request.method() !== "GET") writes.push(`${request.method()} ${new URL(request.url()).pathname}`)
  }

  page.on("request", recordWrite)
  const note = "Use the existing value instead"
  const commented = review.locator('[data-file="src/review.ts"]')
  await commented.getByRole("button", { expanded: false }).click()
  await commented.getByText("export const value = 'after'", { exact: true }).hover()
  await commented.getByRole("button", { name: "Comment", exact: true, includeHidden: true }).dispatchEvent("click")
  await expect(commented.locator('[data-slot="line-comment-editor-label"]')).toHaveText("Commenting on line 2")
  await commented.getByRole("textbox").fill(note)
  await commented.locator('[data-slot="line-comment-action"][data-variant="primary"]').click()
  await expect(commented.getByText(note, { exact: true })).toBeVisible()
  await navigation.getByRole("tab", { name: "Session", exact: true }).click()
  const attachments = page.locator('[data-component="composer-attachments"]')
  await expect(attachments.getByText(note, { exact: true })).toBeVisible()
  await expect(attachments).toContainText("review.ts:2")
  page.off("request", recordWrite)
  expect(writes).toEqual([])

  await page.keyboard.press("Control+,")
  const settings = page.getByTestId("settings-screen")
  const wrap = settings.getByRole("switch", { name: "Wrap lines", exact: true })
  const wrapControl = settings.locator('[data-action="settings-mobile-diff-wrap"] [data-slot="switch-control"]')

  const storedWrap = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem("opencode.global.dat:plugin.review.mobileDiff") ?? "{}").wrap)

  await expect(wrap).toBeChecked()
  await wrapControl.click()
  await expect(wrap).not.toBeChecked()
  await expect.poll(storedWrap).toBe(false)
  await settings.getByRole("button", { name: "Back to app", exact: true }).click()
  await expect(page).toHaveURL(sessionHref(fixture.targetID))
  await navigation.getByRole("tab", { name: "Changes", exact: true }).click()
  await expect(modified.locator("[data-diff]")).toHaveAttribute("data-overflow", "scroll")
  await expect
    .poll(() => modified.locator("[data-code]").evaluate((element) => element.scrollWidth > element.clientWidth))
    .toBe(true)
  await modified.locator("[data-code]").evaluate((element) => {
    element.scrollLeft = 100
  })
  await expect
    .poll(() => modified.locator("[data-code]").evaluate((element) => Math.abs(element.scrollLeft)))
    .toBeGreaterThan(0)
  await navigation.getByRole("tab", { name: "Session", exact: true }).click()
  await navigation.getByRole("tab", { name: "Changes", exact: true }).click()
  await expect(modified.locator("[data-diff]")).toHaveAttribute("data-overflow", "scroll")
  await page.keyboard.press("Control+,")
  await expect(wrap).not.toBeChecked()
  await wrapControl.click()
  await expect(wrap).toBeChecked()
  await expect.poll(storedWrap).toBe(true)
  await settings.getByRole("button", { name: "Back to app", exact: true }).click()
  await expect(page).toHaveURL(sessionHref(fixture.targetID))
  await navigation.getByRole("tab", { name: "Changes", exact: true }).click()
  await expect(modified.locator("[data-diff]")).toHaveAttribute("data-overflow", "wrap")

  const openFile = modified.getByRole("button", { name: "Open file", exact: true })
  await expect
    .poll(async () => {
      const button = (await openFile.boundingBox())!
      const summary = (await modified.locator('[data-slot="session-review-change-summary"]').boundingBox())!

      return button.x + button.width < summary.x + summary.width / 2
    })
    .toBe(true)

  // Opening a changed file selects its tab at once, before a slower file finishes loading; reopening switches back.
  await review.locator('[data-file="added.ts"]').getByRole("button", { name: "added.ts", exact: true }).click()
  const selected = files.getByRole("tablist", { name: "Open files", exact: true }).getByRole("tab", { selected: true })

  for (const file of ["added.ts", "modified.ts", "added.ts", "modified.ts"]) {
    await navigation.getByRole("tab", { name: "Changes", exact: true }).click()
    await review.locator(`[data-file="${file}"]`).getByRole("button", { name: "Open file", exact: true }).click()
    await expect(navigation.getByRole("tab", { name: "More...", exact: true })).toHaveAttribute("aria-selected", "true")
    await expect(selected).toHaveText([file])
    await expect(files).toHaveAttribute("data-browsing", "false")

    if (file === "modified.ts") held.resolve()
    await expect(files.getByText(`contents:${file}`, { exact: true })).toBeVisible()
  }
})

test("summary drawer dismisses by backdrop, Escape, and drag", async ({ page }) => {
  await mockStressTimeline(page)
  await page.goto(sessionHref(fixture.targetID))

  const more = page
    .getByRole("tablist", { name: "Session view", exact: true })
    .getByRole("tab", { name: "More...", exact: true })

  const drawer = page.getByRole("dialog", { name: "Session details", exact: true })
  const overlay = page.locator('[data-slot="mobile-drawer-overlay"]')

  for (const dismissal of ["backdrop", "escape", "drag"] as const) {
    await more.click()
    await page
      .getByRole("dialog", { name: "More options", exact: true })
      .getByRole("button", { name: "Session details", exact: true })
      .click()
    await expect(drawer.getByRole("button", { name: "MCP", exact: true })).toBeVisible()
    // Corvu starts opening after paint; the transition flag is also absent
    // before that callback. Wait for the open position before dismissing.
    await expect
      .poll(() => drawer.evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).m42))
      .toBe(0)
    await expect(drawer).not.toHaveAttribute("data-transitioning")

    if (dismissal === "backdrop") await overlay.click({ position: { x: 10, y: 10 } })

    if (dismissal === "escape") await page.keyboard.press("Escape")

    if (dismissal === "drag") {
      const bounds = (await drawer.locator('[data-slot="mobile-drawer-handle"]').boundingBox())!
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
      await page.mouse.down()
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2 + 1)
      await page.mouse.move(bounds.x + bounds.width / 2, 843)
      await page.mouse.up()
    }

    await expect(drawer, `dismissal: ${dismissal}`).toBeHidden()
    await expect(overlay).toHaveCount(0)
    await expect(more).toBeFocused()
  }
})
