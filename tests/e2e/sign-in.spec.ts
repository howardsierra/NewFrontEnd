import { expect, test } from "@playwright/test";

test.use({ storageState: { cookies: [], origins: [] } });

test("a new device sees sign-in and can continue without an account", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(page.getByPlaceholder("Password")).toBeVisible();
  await page.getByRole("button", { name: "Use this device without signing in" }).click();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
});

test("an unknown password asks to confirm before creating an account", async ({ page }) => {
  await page.route("**/api/sync**", (route) => route.fulfill({ status: 404, json: { error: "Not found." } }));
  await page.goto("/");
  await page.getByPlaceholder("Password").fill("brand-new-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("No account uses this password yet.")).toBeVisible();
  const create = page.getByRole("button", { name: "Create account" });
  await expect(create).toBeDisabled();
  await page.getByPlaceholder("Type the password again").fill("brand-new-passwort");
  await expect(create).toBeDisabled();
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByPlaceholder("Password")).toBeVisible();
});
