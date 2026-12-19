import { expect, test } from "../../lab/playwright/test"

test("shows the Go allowance on the connected OpenCode Go row and opens every window", async ({ mount, page }) => {
  const component = await mount("app-dialog-settings--providers-go-usage")
  const meter = component.locator('[data-slot="go-meter-trigger"]')

  await expect(meter).toHaveText("62% used")
  await expect(meter).toHaveAttribute("data-state", "used")
  await expect(component.locator('.settings-provider-row:has([data-slot="go-meter-trigger"])')).toContainText(
    "OpenCode Go",
  )

  await meter.click()
  const menu = page.locator('[data-slot="go-meter-popover"]')
  await expect(menu).toContainText("5-hour")
  await expect(menu).toContainText("35% used")
  await expect(menu).toContainText("View all usage")
})

test("shows when Go serves again once a window is limited", async ({ mount }) => {
  const component = await mount("app-dialog-settings--providers-go-limited")
  const meter = component.locator('[data-slot="go-meter-trigger"]')

  await expect(meter).toHaveAttribute("data-state", "limited")
  await expect(meter).toContainText("Resets")
})

test("leaves the OpenCode Go row unchanged when the workspace reports no Go allowance", async ({ mount }) => {
  const component = await mount("app-dialog-settings--providers-go-no-allowance")

  await expect(component.locator(".settings-provider-row", { hasText: "OpenCode Go" }).first()).toBeVisible()
  await expect(component.locator('[data-slot="go-meter-trigger"]')).toHaveCount(0)
})

test("keeps the selected settings URL through live labels and removes unavailable tabs", async ({ mount }) => {
  const component = await mount("app-dialog-settings--providers-updates")
  const updates = component.getByRole("group", { name: "Lab updates" })
  const url = updates.getByLabel("Settings URL")
  const selected = component.getByRole("tab", { selected: true })

  await expect(component.locator('[data-slot="go-meter-trigger"]')).toHaveText("62% used")
  await expect(url).toHaveText("/settings?tab=providers")
  await updates.getByRole("button", { name: "Add server", exact: true }).click()
  await expect(component.getByRole("tab", { name: "Servers", exact: true })).toBeVisible()
  await expect(selected).toHaveText("Providers")
  await expect(url).toHaveText("/settings?tab=providers")
  await updates.getByRole("button", { name: "Remove server", exact: true }).click()
  await expect(component.getByRole("tab", { name: "Server", exact: true })).toBeVisible()
  await expect(selected).toHaveText("Providers")
  await expect(url).toHaveText("/settings?tab=providers")

  await updates.getByRole("button", { name: "Korean", exact: true }).click()
  await expect(selected).toHaveText("프로바이더")
  await expect(url).toHaveText("/settings?tab=providers")
  await updates.getByRole("button", { name: "English", exact: true }).click()
  await expect(selected).toHaveText("Providers")
  await component.getByRole("tab", { name: "Appearance", exact: true }).click()
  await expect(url).toHaveText("/settings?tab=appearance")
  await updates.getByRole("button", { name: "Korean", exact: true }).click()
  await expect(selected).toHaveText("모양")
  await expect(url).toHaveText("/settings?tab=appearance")
  await updates.getByRole("button", { name: "English", exact: true }).click()
  await expect(selected).toHaveText("Appearance")

  await updates.getByRole("button", { name: "Toggle roles", exact: true }).click()
  await component.getByRole("tab", { name: "Roles", exact: true }).click()
  await expect(url).toHaveText("/settings?tab=roles")
  await updates.getByRole("button", { name: "Toggle roles", exact: true }).click()
  await expect(component.getByRole("tab", { name: "Roles", exact: true })).toHaveCount(0)
  await expect(selected).toHaveText("Models")
  await expect(url).toHaveText("/settings?tab=models")

  await updates.getByRole("button", { name: "Add extension", exact: true }).click()
  await expect(component.getByRole("tab", { name: "Lab extension", exact: true })).toBeVisible()
  await expect(selected).toHaveText("Models")
  await expect(url).toHaveText("/settings?tab=models")
  await component.getByRole("tab", { name: "Lab extension", exact: true }).click()
  await expect(component.getByText("Lab extension settings", { exact: true })).toBeVisible()
  await expect(url).toHaveText("/settings?tab=lab-extension")
  await updates.getByRole("button", { name: "Remove extension", exact: true }).click()
  await expect(component.getByRole("tab", { name: "Lab extension", exact: true })).toHaveCount(0)
  await expect(selected).toHaveText("Preferences")
})
