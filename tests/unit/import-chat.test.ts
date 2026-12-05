import { test } from "node:test";
import assert from "node:assert/strict";
import { ImportError, parseChatImport } from "../../lib/import-chat";
import { conversationMarkdown, conversationBackup } from "../../lib/export-chat";
import { DEFAULT_PARAMS, type Conversation } from "../../lib/types";

const defaults = { providerId: "p1", model: "gpt-test", existingIds: new Set<string>() };
const turns = (c: Conversation) => c.messages.map((m) => `${m.role}:${m.content}`);

const sample: Conversation = {
  id: "c1", title: "Trip plan", providerId: "p1", model: "m", params: DEFAULT_PARAMS, createdAt: 1000, updatedAt: 2000,
  messages: [
    { id: "a", role: "user", content: "Plan a trip\n\n## not a heading split", createdAt: 1000 },
    { id: "b", role: "assistant", content: "Day 1: **Lisbon**\n\n---\n\nDay 2: Porto", createdAt: 2000 },
  ],
};

test("a Flux.AI Markdown export imports back into the same turns", () => {
  const { format, conversations } = parseChatImport(conversationMarkdown(sample), defaults);
  assert.equal(format, "flux-markdown");
  assert.equal(conversations[0].title, "Trip plan");
  assert.deepEqual(turns(conversations[0]), turns(sample));
  assert.equal(conversations[0].providerId, "p1");
  assert.notEqual(conversations[0].id, sample.id);
});

test("a Flux.AI chat backup imports once and isn't duplicated on re-import", () => {
  const backup = JSON.stringify(conversationBackup(sample, [], []));
  const first = parseChatImport(backup, defaults);
  assert.equal(first.format, "flux-backup");
  assert.deepEqual(turns(first.conversations[0]), turns(sample));
  const again = parseChatImport(backup, { ...defaults, existingIds: new Set([sample.id]) });
  assert.equal(again.conversations.length, 0);
  assert.equal(again.skipped, 1);
});

test("ChatGPT exports follow the visible branch and skip hidden/tool messages", () => {
  const exportFile = [{
    title: "Recipe", create_time: 1_700_000_000, current_node: "n4",
    mapping: {
      root: { id: "root", parent: null, children: ["n1"], message: null },
      n1: { id: "n1", parent: "root", children: ["n2"], message: { author: { role: "system" }, content: { content_type: "text", parts: [""] }, metadata: { is_visually_hidden_from_conversation: true } } },
      n2: { id: "n2", parent: "n1", children: ["old", "n3"], message: { author: { role: "user" }, content: { content_type: "text", parts: ["Soup?"] }, create_time: 1_700_000_001 } },
      old: { id: "old", parent: "n2", children: [], message: { author: { role: "assistant" }, content: { parts: ["Discarded answer"] } } },
      n3: { id: "n3", parent: "n2", children: ["n4"], message: { author: { role: "tool" }, content: { parts: ["search results"] } } },
      n4: { id: "n4", parent: "n3", children: [], message: { author: { role: "assistant" }, content: { parts: ["Tomato soup."] }, create_time: 1_700_000_005, metadata: { model_slug: "gpt-4o" } } },
    },
  }];
  const { format, conversations } = parseChatImport(JSON.stringify(exportFile), defaults);
  assert.equal(format, "chatgpt");
  assert.equal(conversations[0].title, "Recipe");
  assert.deepEqual(turns(conversations[0]), ["user:Soup?", "assistant:Tomato soup."]);
  assert.equal(conversations[0].messages[1].model, "gpt-4o");
  assert.equal(conversations[0].messages[0].createdAt, 1_700_000_001_000);
});

test("Claude exports keep attachment text and skip empty conversations", () => {
  const exportFile = [
    { name: "Code review", created_at: "2026-01-02T03:04:05Z", chat_messages: [
      { sender: "human", text: "Review this", created_at: "2026-01-02T03:04:05Z", attachments: [{ file_name: "app.py", extracted_content: "print(1)" }] },
      { sender: "assistant", content: [{ type: "text", text: "Looks fine." }], created_at: "2026-01-02T03:05:00Z" },
    ] },
    { name: "Empty", chat_messages: [] },
  ];
  const { format, conversations, skipped } = parseChatImport(JSON.stringify(exportFile), defaults);
  assert.equal(format, "claude");
  assert.equal(conversations.length, 1);
  assert.equal(skipped, 1);
  assert.deepEqual(turns(conversations[0]), ["user:Review this", "assistant:Looks fine."]);
  assert.equal(conversations[0].messages[0].attachments?.[0].text, "print(1)");
});

test("SillyTavern .jsonl chats import with the character name and skip hidden messages", () => {
  const jsonl = [
    { user_name: "You", character_name: "Aria", create_date: "2026-02-03@10h00m00s", chat_metadata: {} },
    { name: "Aria", is_user: false, mes: "Hello, traveler.", send_date: "February 3, 2026 10:00am" },
    { name: "You", is_user: true, mes: "Hi Aria!", send_date: "February 3, 2026 10:01am" },
    { name: "System", is_user: false, is_system: true, mes: "hidden note" },
  ].map((l) => JSON.stringify(l)).join("\n");
  const { format, conversations } = parseChatImport(jsonl, defaults);
  assert.equal(format, "sillytavern");
  assert.equal(conversations[0].title, "Chat with Aria");
  assert.deepEqual(turns(conversations[0]), ["assistant:Hello, traveler.", "user:Hi Aria!"]);
});

test("plain role/content lists import, and system messages become the system prompt", () => {
  const { format, conversations } = parseChatImport(JSON.stringify({ title: "API log", messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: [{ type: "text", text: "Hi" }, { type: "image_url", image_url: { url: "x" } }] },
    { role: "assistant", content: "Hello." },
  ] }), defaults);
  assert.equal(format, "messages");
  assert.equal(conversations[0].title, "API log");
  assert.equal(conversations[0].params.systemPrompt, "Be brief.");
  assert.deepEqual(turns(conversations[0]), ["user:Hi\n\n[Image not included in the import]", "assistant:Hello."]);
});

test("unrecognized and damaged files fail with a clear message", () => {
  assert.throws(() => parseChatImport("just some notes", defaults), ImportError);
  assert.throws(() => parseChatImport('{"title": "x", "mapping": ', defaults), /damaged/);
  assert.throws(() => parseChatImport('{"settings": true}', defaults), /isn't a chat export/);
  assert.throws(() => parseChatImport("", defaults), /empty/);
});
