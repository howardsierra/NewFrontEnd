import { expect, test, type Page } from "@playwright/test";
import { gunzipSync } from "node:zlib";
import path from "node:path";

// M4A and MP4 need an AAC decoder. Playwright's own Chromium has none, so CI
// uses the runner's Google Chrome, as people would.
test.use(process.env.CI ? { channel: "chrome" } : {});

const fixture = (name: string) => path.join(process.cwd(), "tests/fixtures", name);

async function open(page: Page, model: string, kinds: string[]) {
  await page.addInitScript(({ model, kinds }) => {
    if (localStorage.getItem("newfrontend-store")) return;
    localStorage.setItem("newfrontend-store", JSON.stringify({ version: 0, state: {
      providers: kinds.map((kind) => ({ id: kind, kind, label: kind === "gemini" ? "Google Gemini" : kind, apiKey: "k", enabled: true })),
      conversations: [{ id: "c", title: "Chat", messages: [], providerId: kinds[0], model, params: { temperature: 0.8, topP: 1, maxTokens: 4096, systemPrompt: "" }, createdAt: 1, updatedAt: 1 }],
      activeId: "c", uiTheme: "dark", presets: [], snippets: [], themes: [], regexScripts: [], personas: [],
    } }));
  }, { model, kinds });
  await page.route("**/api/models", (r) => r.fulfill({ json: { models: [{ id: model, contextLength: 200_000 }] } }));
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}
const attach = (page: Page, files: string | { name: string; mimeType: string; buffer: Buffer }) => page.locator('input[type="file"]').setInputFiles(files);

test("mp3, m4a and mp4 are converted to MP3 and sent to a model that can listen", async ({ page }) => {
  await open(page, "gemini-2.5-flash", ["gemini"]);
  const sent: any[] = [];
  await page.route("**/api/chat", (r) => { sent.push(r.request().postDataJSON()); return r.fulfill({ contentType: "application/x-ndjson", body: '{"t":"d","v":"I hear a tone"}\n' }); });
  for (const name of ["tone.mp3", "tone.m4a", "clip.mp4"]) {
    await attach(page, fixture(name));
    await expect(page.getByRole("group", { name: "Audio options" })).toContainText("will listen to this recording");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByLabel(`Play ${name}`)).toBeVisible();
    await expect(page.getByRole("button", { name: "Stop generating" })).toHaveCount(0);
    const last = sent.at(-1).messages.at(-1);
    expect(last.audio).toHaveLength(1);
    const mp3 = Buffer.from(last.audio[0].split(",")[1], "base64");
    expect(mp3[0]).toBe(0xff);
    expect(mp3.length).toBeGreaterThan(10_000); // 3 s of real sound, not an empty file
  }
  // Only the latest recording is resent; earlier ones are mentioned.
  expect(sent.at(-1).messages.filter((m: any) => m.audio)).toHaveLength(1);
  // The stored recording plays back at its real length.
  await expect.poll(() => page.getByLabel("Play clip.mp4").evaluate((el: HTMLAudioElement) => Math.round(el.duration))).toBe(3);
});

test("for a model that can't listen, audio is transcribed with another provider and sent as text", async ({ page }) => {
  await open(page, "claude-opus-5-5", ["anthropic", "gemini"]);
  let asked: any;
  await page.route("**/api/transcribe", (r) => { asked = r.request().postDataJSON(); return r.fulfill({ json: { text: "Hello from the recording" } }); });
  let sent: any;
  await page.route("**/api/chat", (r) => { sent = r.request().postDataJSON(); return r.fulfill({ contentType: "application/x-ndjson", body: '{"t":"d","v":"Got it"}\n' }); });
  await attach(page, fixture("tone.m4a"));
  const options = page.getByRole("group", { name: "Audio options" });
  await expect(options).toContainText("can't listen to audio");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await options.getByRole("button", { name: "Transcribe with Google Gemini" }).click();
  await expect(page.getByRole("button", { name: "Preview tone transcript.txt" })).toBeVisible();
  expect(asked.kind).toBe("gemini");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Got it", { exact: true })).toBeVisible();
  expect(sent.messages.at(-1).content).toContain("Hello from the recording");
  expect(sent.messages.at(-1).audio).toBeUndefined();
});

test("a failed transcription keeps the recording and says why", async ({ page }) => {
  await open(page, "claude-opus-5-5", ["anthropic", "openai"]);
  await page.route("**/api/transcribe", (r) => r.fulfill({ status: 429, json: { error: "The provider is receiving too many requests." } }));
  await attach(page, fixture("tone.mp3"));
  await page.getByRole("button", { name: "Transcribe with openai" }).click();
  await expect(page.getByRole("alert", { name: "Attachment errors" })).toContainText("too many requests");
  await expect(page.getByRole("button", { name: "Preview tone.mp3" })).toBeVisible();
});

test("a file with no readable sound is refused clearly", async ({ page }) => {
  await open(page, "gemini-2.5-flash", ["gemini"]);
  await attach(page, { name: "broken.m4a", mimeType: "audio/mp4", buffer: Buffer.from("not really audio") });
  await expect(page.getByRole("alert", { name: "Attachment errors" })).toContainText("no sound this browser can read");
});

test("an 8 MB text file attaches, warns about the model's context, and is sent compressed and complete", async ({ page }) => {
  await open(page, "gemini-2.5-flash", ["gemini"]);
  let raw: Buffer | null = null;
  let encoding: string | undefined;
  await page.route("**/api/chat", (r) => { raw = r.request().postDataBuffer(); encoding = r.request().headers()["x-flux-encoding"]; return r.fulfill({ contentType: "application/x-ndjson", body: '{"t":"d","v":"Read it"}\n' }); });
  const line = (i: number) => `Line ${i}: the harbor lights came on one by one as the rain moved in.\n`;
  let text = "";
  for (let i = 0; text.length < 8_000_000; i++) text += line(i);
  await attach(page, { name: "novel.txt", mimeType: "text/plain", buffer: Buffer.from(text) });
  await expect(page.getByRole("button", { name: "Preview novel.txt" })).toBeVisible();
  await expect(page.getByText(/gemini-2.5-flash can read 200k at once/)).toBeVisible();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Read it", { exact: true })).toBeVisible();
  expect(encoding).toBe("gzip");
  expect(raw!.length).toBeLessThan(4_300_000);
  expect(JSON.parse(gunzipSync(raw!).toString()).messages.at(-1).content).toContain(text);
});
