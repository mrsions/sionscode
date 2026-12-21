import { expect, test, type Locator } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { openSession } from "../utils/workspace"
import {
  assistantMessage,
  renderedPartID,
  setupTimeline,
  shell,
  textPart,
  userID,
  userMessage,
} from "../utils/timeline"

test("space activates a focused timeline button instead of scrolling", async ({ page }) => {
  const shellID = "prt_space_button_shell"
  await setupTimeline(page, {
    messages: [
      userMessage(),
      assistantMessage([
        shell(shellID, "completed", lines(5)),
        textPart(
          "prt_space_following",
          "Following content leaves room to focus the command away from the bottom. ".repeat(40),
        ),
      ]),
    ],
    settings: { shellToolPartsExpanded: false },
    reducedMotion: true,
    seedHistory: true,
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  const trigger = page.getByRole("button", { name: "Used 1 Shell", exact: true })
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeGreaterThan(300)
  await trigger.scrollIntoViewIfNeeded()
  await scroller.hover()
  await page.mouse.wheel(0, -100)
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeGreaterThan(50)
  await expect(trigger).toBeInViewport()
  await trigger.focus()
  await expect(trigger).toBeFocused()
  const before = await scroller.evaluate((element) => element.scrollTop)
  await trigger.press("Space")
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(before)
})

test("Tab moves between timeline controls without stopping on the timeline itself", async ({ page }) => {
  await setupTimeline(page, {
    messages: [userMessage(), assistantMessage([textPart("prt_tab_stop_text", "Long response. ".repeat(600))])],
    seedHistory: true,
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  const first = scroller.getByRole("button", { name: "More actions", exact: true })
  await expect.poll(() => scroller.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
  await expect(scroller).toHaveAttribute("tabindex", "-1")
  await first.press("Shift+Tab")
  await expect(scroller).not.toBeFocused()
})

test("a focused control that scrolls out of the mounted rows leaves the timeline where it was scrolled", async ({
  page,
}) => {
  await setupTimeline(page, {
    messages: [
      userMessage(),
      assistantMessage([
        shell("prt_focus_unmount_shell", "completed", lines(5)),
        textPart("prt_focus_unmount_text", "Latest response."),
      ]),
    ],
    settings: { shellToolPartsExpanded: false },
    seedHistory: true,
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  const trigger = page.getByRole("button", { name: "Used 1 Shell", exact: true })
  await trigger.focus()
  await expect(trigger).toBeFocused()
  await scroller.hover()
  await page.mouse.wheel(0, -100_000)
  // The row left the mounted range, and its control went with it.
  await expect(trigger).toHaveCount(0)
  // The timeline keeps focus for the scroll keys. No control in another row takes it and scrolls the timeline to itself.
  await expect(scroller).toBeFocused()
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0)
})

test("jump to latest is reachable only while it is shown", async ({ page }) => {
  await setupTimeline(page, {
    messages: [userMessage(), assistantMessage([textPart("prt_jump_latest_text", "Latest response.")])],
    seedHistory: true,
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  const jump = page.getByRole("button", { name: "Jump to latest", exact: true })
  const latest = page.getByText("Latest response.", { exact: true })
  await expect(latest).toBeInViewport()
  await jump.focus()
  await expect(jump).not.toBeFocused()

  await scroller.hover()
  await page.mouse.wheel(0, -3000)
  await expect(latest).not.toBeInViewport()
  await jump.click()
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeLessThanOrEqual(1)
  await expect(latest).toBeInViewport()
  // The click focused the button; hiding it must not leave focus on an invisible control.
  await expect(jump).not.toBeFocused()

  // From the keyboard, focus continues in the prompt instead of falling to the page.
  await page.mouse.wheel(0, -3000)
  await expect(latest).not.toBeInViewport()
  await jump.focus()
  await page.keyboard.press("Enter")
  await expect(latest).toBeInViewport()
  await expect(page.getByRole("textbox", { name: "Prompt", exact: true })).toBeFocused()
})

// A working turn shows controls the reader can use, such as a tool header and a link in a reply. The keyboard stops
// on each one where the reader can see it, and none is hidden from a screen reader.
for (const newTimeline of [false, true]) {
  test(`every Tab stop of a working turn can be seen and read (${newTimeline ? "New" : "current"} timeline)`, async ({
    page,
  }) => {
    await setupTimeline(page, {
      messages: [
        userMessage(),
        assistantMessage(
          [
            shell("prt_working_stop_shell", "completed", lines(5)),
            textPart("prt_working_stop_text", "See [the notes](https://example.com/notes) while this runs."),
          ],
          { completed: false },
        ),
      ],
      settings: { newTimeline, shellToolPartsExpanded: false },
    })
    await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
    await expect(page.getByText("while this runs.")).toBeVisible()

    // The timeline's stops in the order the key reaches them, from the control it starts on to the first stop outside.
    const walk = async (key: "Tab" | "Shift+Tab", from: Locator) => {
      await from.focus()
      const stops: { name: string; tool: boolean; hidden: boolean; shown: boolean }[] = []

      for (let press = 0; press < 20; press++) {
        await page.keyboard.press(key)

        const stop = await page.evaluate(() => {
          const element = document.activeElement

          if (!(element instanceof HTMLElement) || !element.closest("[data-timeline-row]")) return undefined
          const box = element.getBoundingClientRect()

          return {
            name: (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().replace(/\s+/g, " "),
            tool: element.matches("button[aria-expanded]"),
            hidden: element.closest('[aria-hidden="true"]') !== null,
            shown:
              element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
              box.bottom > 0 &&
              box.top < innerHeight,
          }
        })

        if (stop) stops.push(stop)

        if (!stop && stops.length > 0) break
      }

      return stops
    }

    const forward = await walk("Tab", page.getByRole("button", { name: "More actions", exact: true }))
    const back = await walk("Shift+Tab", page.getByRole("textbox", { name: "Prompt", exact: true }))

    for (const stops of [forward, back]) {
      expect(stops.filter((stop) => stop.hidden || !stop.shown)).toEqual([])
      // The walk passed the turn's tool header and its link.
      expect(stops.some((stop) => stop.tool)).toBe(true)
      expect(stops.map((stop) => stop.name)).toContain("the notes")
    }
  })
}

function lines(count: number) {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n")
}

for (const visible of [false, true]) {
  test(`${visible ? "shows" : "omits"} the agent name in message meta when agents are ${visible ? "on" : "off"}`, async ({
    page,
  }, testInfo) => {
    await setupTimeline(page, {
      messages: [userMessage(), assistantMessage([textPart("prt_agent_meta", "Done.")])],
      settings: { showCustomAgents: visible },
      seedHistory: true,
    })
    const user = page.locator(`[data-timeline-row="UserMessage"][data-message-id="${userID}"]`)
    const assistant = page.locator(`[data-timeline-part-id="${renderedPartID("prt_agent_meta")}"]`)
    await user.scrollIntoViewIfNeeded()
    await user.hover()
    await page.screenshot({ path: testInfo.outputPath(`agents-${visible ? "on" : "off"}.png`) })
    await assistant.hover()

    const meta = [user.locator('[data-slot="user-message-meta"]'), assistant.locator('[data-slot="text-part-meta"]')]

    for (const item of meta) {
      // A delivered message keeps its hidden Pending label in the DOM, so read only the rendered text.
      if (visible) await expect(item).toContainText(/^Build\s*·/, { useInnerText: true })
      else await expect(item).not.toContainText("Build")
    }
  })
}

for (const tabLayout of ["horizontal", "vertical"] as const) {
  test.describe(`web links and media with ${tabLayout} tabs`, () => {
    test.use({ permissions: ["clipboard-read", "clipboard-write"] })

    test("shows full link targets and copies or saves the selected destination", async ({ page }) => {
      const address = "https://example.org/design/review?version=2#gallery"
      const bytes = "Approved design\n"
      await openSession(page, {
        name: "DesignReview",
        seed: { settings: { appearance: { tabLayout, sidebarOpen: true } } },
        fileContent: () => bytes,
        fileList: () => [],
        pageMessages: () => ({
          items: [
            {
              id: "msg_links",
              type: "assistant",
              agent: "build",
              model: { id: "test", providerID: "opencode" },
              content: [
                {
                  type: "text",
                  text: `## Design review\n\n[Review site](${address}) · [\`project/notes.md\`](검토%20의견.txt)`,
                },
              ],
              time: { created: 1, completed: 2 },
            },
          ],
        }),
      })
      const site = page.getByRole("link", { name: "Review site" })
      const notes = page.getByRole("link", { name: "project/notes.md" }).locator("code")
      const tooltip = page.locator('[data-component="web-link-tooltip"]')

      if (tabLayout === "vertical") await expect(page.locator('[data-slot="vertical-tabs-sidebar"]')).toBeInViewport()
      await site.hover()
      await expect(tooltip).toHaveText(address)
      await site.click({ button: "right" })
      await page.context().route("https://example.org/**", (route) => route.fulfill({ body: "Review site" }))
      const opened = page.waitForEvent("popup")
      await page.getByRole("menuitem", { name: "Open in browser" }).click()
      const browser = await opened
      await expect(browser).toHaveURL(address)
      await browser.close()
      await site.click({ button: "right" })
      await page.getByRole("menuitem", { name: "Copy text", exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Review site")
      await site.focus()
      await site.press("Shift+F10")
      await page.getByRole("menuitem", { name: "Copy link", exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(address)

      await notes.hover()
      const path = "C:\\OpenCode\\DesignReview\\검토 의견.txt"
      await expect(tooltip).toHaveText(path)
      await notes.click({ button: "right" })
      await page.getByRole("menuitem", { name: "Copy link", exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(path)
      await notes.click({ button: "right" })
      await expect(page.getByRole("menuitem", { name: "Open folder" })).toBeVisible()
      page.once("dialog", (dialog) => dialog.accept("review-copy.txt"))
      const saved = page.waitForEvent("download")
      await page.getByRole("menuitem", { name: "Save as…" }).click()
      const file = await saved
      expect(file.suggestedFilename()).toBe("review-copy.txt")
      expect(await readFile((await file.path())!, "utf8")).toBe(bytes)
      await notes.click({ button: "right" })
      await page.getByRole("menuitem", { name: "Open folder" }).click()
      await expect(page.getByText(/Cannot open this path.*Runs on this computer/)).toBeVisible()
    })

    test("zooms with the wheel and two contacts, then swipes from an image to a playable video", async ({
      page,
      context,
    }) => {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" rx="18" fill="#284e65"/><circle cx="220" cy="150" r="64" fill="#e5af6a"/><path d="M0 400 260 185 380 277 490 160 640 310V400" fill="#8dc8aa"/></svg>'

      const movie = await readFile(new URL("../../../tui/test/fixture/media/video-only.mp4", import.meta.url))
      await openSession(page, {
        name: "MediaReview",
        seed: { settings: { appearance: { tabLayout, sidebarOpen: true }, general: { transcriptMedia: true } } },
        fileList: () => [],
        fileContent: (path) =>
          path.endsWith(".mp4") ? { type: "binary", content: movie.toString("base64"), encoding: "base64" } : svg,
        pageMessages: () => ({
          items: [
            {
              id: "msg_media",
              type: "assistant",
              agent: "build",
              model: { id: "test", providerID: "opencode" },
              content: [{ type: "text", text: "## Gallery prototype\n\n`poster.svg` and `motion.mp4`" }],
              time: { created: 1, completed: 2 },
            },
          ],
        }),
      })

      if (tabLayout === "vertical") await expect(page.locator('[data-slot="vertical-tabs-sidebar"]')).toBeInViewport()
      const inline = page.locator('[data-component="markdown"]')
      await expect(inline.locator("video[data-markdown-embed]").first()).toBeVisible()
      await inline.locator('img[data-markdown-embed="poster.svg"]').first().click()
      const lightbox = page.locator('[data-component="image-preview"]')
      const body = lightbox.locator('[data-slot="image-preview-body"]')
      const fit = lightbox.locator('[data-slot="image-preview-zoom-level"]')
      await expect(lightbox).toHaveAttribute("data-stage", "rest")
      await body.hover()
      await page.mouse.wheel(0, -90)
      await expect(body).toHaveAttribute("data-zoomed", "")
      await page.mouse.wheel(0, 240)
      await expect(body).not.toHaveAttribute("data-zoomed", "")
      const cdp = await context.newCDPSession(page)
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 })
      const box = (await body.boundingBox())!

      const point = (offset: number, id: number) => ({
        x: box.x + box.width / 2 + offset,
        y: box.y + box.height / 2,
        id,
      })

      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point(-50, 1), point(50, 2)] })
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point(-90, 1), point(90, 2)] })
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      await expect(body).toHaveAttribute("data-zoomed", "")
      await fit.click()
      await expect(body).not.toHaveAttribute("data-zoomed", "")
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point(80, 1)] })
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point(-115, 1)] })
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      const video = lightbox.locator("video[controls]")
      await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBeGreaterThan(0)
      await video.evaluate((el: HTMLVideoElement) => el.play())
      await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0)
      await lightbox.locator('[data-slot="image-preview-previous"]').click()
      await expect(lightbox.locator("img[alt='poster.svg']")).toBeVisible()
      await lightbox.locator('[data-slot="image-preview-next"]').click()
      await expect(video).toBeVisible()
    })
  })
}
