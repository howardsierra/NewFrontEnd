import { expect, test, type Page } from "@playwright/test";

async function open(page: Page) {
  await page.addInitScript(() => {
    if (localStorage.getItem("newfrontend-store")) return;
    localStorage.setItem("newfrontend-store", JSON.stringify({ version: 0, state: {
      providers: [{ id: "p", kind: "custom", label: "Test provider", apiKey: "", baseUrl: "http://127.0.0.1:9999/v1", enabled: true, defaultModel: "test" }],
      conversations: [], activeId: null, uiTheme: "dark", presets: [], snippets: [], themes: [], regexScripts: [], personas: [],
    } }));
  });
  await page.route("**/api/models", (route) => route.fulfill({ json: { models: [{ id: "test" }] } }));
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}

async function upload(page: Page, name: string, mimeType: string, text: string) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Import chat" }).first().click();
  await (await chooser).setFiles({ name, mimeType, buffer: Buffer.from(text) });
}

test("importing a ChatGPT export opens the chat and it survives a reload", async ({ page }) => {
  await open(page);
  await upload(page, "conversations.json", "application/json", JSON.stringify([{
    title: "Imported recipe", create_time: 1_700_000_000, current_node: "b",
    mapping: {
      a: { id: "a", parent: null, children: ["b"], message: { author: { role: "user" }, content: { parts: ["What soup should I make?"] } } },
      b: { id: "b", parent: "a", children: [], message: { author: { role: "assistant" }, content: { parts: ["Try **tomato** soup."] } } },
    },
  }]));
  await expect(page.getByRole("status").filter({ hasText: "Imported 1 chat from ChatGPT export." })).toBeVisible();
  await expect(page.getByText("What soup should I make?")).toBeVisible();
  await expect(page.getByText("tomato", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText("What soup should I make?")).toBeVisible();
  await expect(page.getByRole("button", { name: "Imported recipe" }).first()).toBeVisible();
});

test("an unsupported file explains what can be imported", async ({ page }) => {
  await open(page);
  await upload(page, "notes.txt", "text/plain", "just some notes");
  await expect(page.getByRole("status").filter({ hasText: /notes\.txt: Unrecognized file/ })).toBeVisible();
});

test("chats far larger than localStorage's 5 MB still save and survive a reload", async ({ page }) => {
  await open(page);
  const paragraph = "The rain kept falling over the harbor while the story went on. ".repeat(40);
  const sections = Array.from({ length: 2400 }, (_, i) => `## ${i % 2 ? "Assistant" : "User"}\n\nTurn ${i}: ${paragraph}`);
  const markdown = ["# Very long roleplay", ...sections, "## Assistant\n\nThe final line."].join("\n\n---\n\n");
  expect(markdown.length).toBeGreaterThan(6_000_000);
  await upload(page, "long.md", "text/markdown", markdown);
  await expect(page.getByRole("status").filter({ hasText: "Imported 1 chat" })).toBeVisible();
  await expect(page.getByText("The final line.")).toBeVisible();
  await page.waitForTimeout(1500); // let the coalesced save finish
  await page.reload();
  await expect(page.getByText("The final line.")).toBeVisible();
  await expect(page.getByText("Couldn't save to browser storage")).toHaveCount(0);
});
