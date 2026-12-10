import { test, expect, type Page } from "@playwright/test";

const params = { temperature: 0.8, topP: 1, maxTokens: 4096, systemPrompt: "" };
const base = [
  { id: "u1", role: "user", content: "First prompt", createdAt: 1 },
  { id: "a1", role: "assistant", content: "First answer", createdAt: 2 },
  { id: "u2", role: "user", content: "Second prompt", createdAt: 3 },
  { id: "a2", role: "assistant", content: "Second answer", createdAt: 4 },
];

async function seed(page: Page, messages: unknown[] = base) {
  await page.addInitScript(({ params, messages }) => {
    if (localStorage.getItem("newfrontend-store")) return;
    localStorage.setItem("newfrontend-store", JSON.stringify({ version: 0, state: {
      providers: [{ id: "p", kind: "custom", label: "Test provider", apiKey: "", baseUrl: "http://127.0.0.1:9999/v1", enabled: true, defaultModel: "test" }],
      conversations: [{ id: "c", title: "Chat", messages, providerId: "p", model: "test", params, createdAt: 1, updatedAt: 1 }],
      activeId: "c", uiTheme: "dark", presets: [], snippets: [], themes: [], regexScripts: [], personas: [],
    } }));
  }, { params, messages });
  await page.route("**/api/models", route => route.fulfill({ json: { models: [{ id: "test" }] } }));
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}
const reply = (text: string) => JSON.stringify({ t: "d", v: text }) + "\n";
const versions = (page: Page) => page.getByRole("group", { name: "Versions" });

test("editing a message keeps the original as a version you can switch back to", async ({ page }) => {
  await seed(page);
  let sent: { messages: { content: string }[] } | undefined;
  await page.route("**/api/chat", route => { sent = route.request().postDataJSON(); return route.fulfill({ contentType: "application/x-ndjson", body: reply("Edited answer") }); });
  await page.getByRole("button", { name: "Edit (keeps the original as another version)" }).last().click();
  await page.getByRole("textbox", { name: "Edit message" }).fill("Second prompt, edited");
  await page.getByRole("button", { name: "Save & send" }).click();
  await expect(page.getByText("Edited answer", { exact: true })).toBeVisible();
  expect(sent?.messages.slice(1).map(m => m.content)).toEqual(["First prompt", "First answer", "Second prompt, edited"]);
  await expect(page.getByText("Second answer", { exact: true })).toHaveCount(0);
  await expect(versions(page)).toContainText("2 / 2");
  await page.getByRole("button", { name: "Previous version" }).click();
  await expect(page.getByText("Second answer", { exact: true })).toBeVisible();
  await expect(page.getByText("Second prompt", { exact: true })).toBeVisible();
  await expect(versions(page)).toContainText("1 / 2");
  await page.waitForTimeout(800);
  await page.reload();
  await expect(page.getByText("Second answer", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Next version" }).click();
  await expect(page.getByText("Edited answer", { exact: true })).toBeVisible();
});

test("regenerating keeps the old reply as a version", async ({ page }) => {
  await seed(page);
  await page.route("**/api/chat", route => route.fulfill({ contentType: "application/x-ndjson", body: reply("Fresh answer") }));
  await page.getByRole("button", { name: "Regenerate (keeps this reply as another version)" }).click();
  await expect(page.getByText("Fresh answer", { exact: true })).toBeVisible();
  await expect(versions(page)).toContainText("2 / 2");
  await page.getByRole("button", { name: "Previous version" }).click();
  await expect(page.getByText("Second answer", { exact: true })).toBeVisible();
  await expect(page.getByText("Fresh answer", { exact: true })).toHaveCount(0);
});

test("deleting a message removes everything after it, and Undo brings it back", async ({ page }) => {
  await seed(page);
  await page.getByRole("button", { name: "Delete this and the 2 messages after it" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Deleted 3 messages" })).toBeVisible();
  await expect(page.getByText("First answer", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Second answer", { exact: true })).toHaveCount(0);
  await expect(page.getByText("First prompt", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("Second answer", { exact: true })).toBeVisible();
  await expect(page.getByText("First answer", { exact: true })).toBeVisible();
});

test("selecting several messages deletes exactly those", async ({ page }) => {
  await seed(page);
  await page.getByRole("button", { name: "Select messages to delete" }).click();
  await page.getByRole("checkbox", { name: "Select reply" }).first().click();
  await page.getByRole("checkbox", { name: "Select your message" }).last().click();
  await expect(page.getByText("2 selected")).toBeVisible();
  await page.getByRole("button", { name: "Delete selected messages" }).click();
  await expect(page.getByText("First answer", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Second prompt", { exact: true })).toHaveCount(0);
  await expect(page.getByText("First prompt", { exact: true })).toBeVisible();
  await expect(page.getByText("Second answer", { exact: true })).toBeVisible();
  await page.waitForTimeout(800);
  await page.reload();
  await expect(page.getByText("First answer", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Second answer", { exact: true })).toBeVisible();
});

test("a reply that hangs can be stopped, and the next message still sends", async ({ page }) => {
  await seed(page);
  let call = 0;
  await page.route("**/api/chat", async route => {
    call++;
    if (call === 1) return; // never answers
    await route.fulfill({ contentType: "application/x-ndjson", body: reply("Answer after stop") });
  });
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("This one hangs");
  await input.press("Enter");
  await expect(page.getByText("This one hangs", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stop generating" }).click();
  await expect(page.getByText("Stopped.", { exact: true })).toBeVisible();
  await input.fill("Try again");
  await input.press("Enter");
  await expect(page.getByText("Try again", { exact: true })).toBeVisible();
  await expect(page.getByText("Answer after stop", { exact: true })).toBeVisible();
});

test("a stuck reply can be deleted while it's streaming", async ({ page }) => {
  await seed(page);
  await page.route("**/api/chat", () => {});
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("Hangs forever");
  await input.press("Enter");
  await page.getByRole("button", { name: "Delete" }).last().click();
  await expect(page.getByText("Hangs forever", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop generating" })).toHaveCount(0);
  await expect(input).toBeEditable();
});

test("a reply cut off by a reload is marked as interrupted instead of hanging", async ({ page }) => {
  await seed(page, [...base, { id: "a3", role: "assistant", content: "Half an ans", createdAt: 5, streaming: true }]);
  await expect(page.getByText(/cut off when the page closed/)).toBeVisible();
  await expect(page.getByText("Half an ans", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop generating" })).toHaveCount(0);
});

test("long chats open at the latest messages and load older ones on request", async ({ page }) => {
  const many = Array.from({ length: 150 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", content: `Message number ${i}`, createdAt: 1000 + i }));
  await seed(page, many);
  await expect(page.getByText("Message number 149", { exact: true })).toBeVisible();
  await expect(page.getByText("Message number 0", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Show 60 earlier messages · 90 hidden/ })).toBeAttached();
  // Scrolling up loads older messages and keeps what you were reading in place.
  for (let i = 0; i < 6; i++) {
    await page.mouse.move(640, 400);
    await page.mouse.wheel(0, -4000);
    await page.waitForTimeout(250);
  }
  await expect(page.getByText("Message number 0", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /earlier message/ })).toHaveCount(0);
});

test("the model picker stays light with hundreds of models: current model first, rest on request or search", async ({ page }) => {
  const models = Array.from({ length: 450 }, (_, i) => ({ id: `vendor/model-${i}` }));
  await page.route("**/api/models", route => route.fulfill({ json: { models } }));
  await page.addInitScript(() => {
    localStorage.setItem("newfrontend-store", JSON.stringify({ version: 0, state: {
      providers: [{ id: "p", kind: "openrouter", label: "OpenRouter", apiKey: "k", enabled: true }],
      conversations: [{ id: "c", title: "Chat", messages: [], providerId: "p", model: "vendor/model-300", params: { temperature: 0.8, topP: 1, maxTokens: 4096, systemPrompt: "" }, createdAt: 1, updatedAt: 1 }],
      activeId: "c", uiTheme: "dark", presets: [], snippets: [], themes: [], regexScripts: [], personas: [],
    } }));
  });
  await page.goto("/");
  await page.getByRole("button", { name: "vendor/model-300" }).first().click();
  const list = page.locator("button.w-full").filter({ hasText: /^vendor\/model-\d+/ });
  await expect(list.first()).toHaveText(/^vendor\/model-300/);
  await expect(list).toHaveCount(100);
  await page.getByRole("button", { name: /Show more \(350 not shown\)/ }).click();
  await expect(list).toHaveCount(300);
  await page.getByPlaceholder("Search or type a model id…").fill("model-44");
  await expect(list).toHaveCount(11);
  await page.getByRole("button", { name: /^vendor\/model-449/ }).click();
  await expect(page.getByRole("button", { name: "vendor/model-449" }).first()).toBeVisible();
});
