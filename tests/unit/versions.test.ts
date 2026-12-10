import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PARAMS, type ChatMessage, type Conversation } from "../../lib/types";
import { ROOT, deleteMessages, pruneAlternates, startVersion, switchVersion, truncateAt, versionInfo } from "../../lib/versions";

const msg = (id: string, role: ChatMessage["role"] = id.startsWith("u") ? "user" : "assistant"): ChatMessage => ({ id, role, content: id, createdAt: 1 });
const chat = (...ids: string[]): Conversation => ({
  id: "c", title: "t", providerId: null, model: null, params: DEFAULT_PARAMS, createdAt: 1, updatedAt: 1, messages: ids.map((id) => msg(id)),
});
const ids = (c: Conversation) => c.messages.map((m) => m.id).join(",");
const add = (c: Conversation, ...more: string[]) => ({ ...c, messages: [...c.messages, ...more.map((id) => msg(id))] });

test("regenerating creates a second version that can be switched back and forth", () => {
  let c = chat("u1", "a1");
  c = add(startVersion(c, 1), "a1b");
  assert.equal(ids(c), "u1,a1b");
  assert.deepEqual(versionInfo(c, 1), { key: "u1", count: 2, active: 1 });
  c = switchVersion(c, "u1", 0);
  assert.equal(ids(c), "u1,a1");
  c = switchVersion(c, "u1", 1);
  assert.equal(ids(c), "u1,a1b");
  assert.equal(versionInfo(c, 0), null);
});

test("editing the first message forks at the start, and whole tails switch together", () => {
  let c = chat("u1", "a1", "u2", "a2");
  c = add(startVersion(c, 0), "u1x", "a1x");
  assert.equal(ids(c), "u1x,a1x");
  assert.deepEqual(versionInfo(c, 0), { key: ROOT, count: 2, active: 1 });
  c = switchVersion(c, ROOT, 0);
  assert.equal(ids(c), "u1,a1,u2,a2");
});

test("versions nest: a regeneration inside an older version survives switching away and back", () => {
  let c = chat("u1", "a1", "u2", "a2");
  c = add(startVersion(c, 3), "a2b"); // versions of a2
  c = add(startVersion(c, 2), "u2x", "a2x"); // edit u2
  c = switchVersion(c, "a1", 0); // back to the u2 version
  assert.equal(ids(c), "u1,a1,u2,a2b");
  assert.deepEqual(versionInfo(c, 3), { key: "u2", count: 2, active: 1 });
  c = switchVersion(c, "u2", 0);
  assert.equal(ids(c), "u1,a1,u2,a2");
});

test("deleting from a message removes everything after it, including versions that start there", () => {
  let c = chat("u1", "a1", "u2", "a2");
  c = add(startVersion(c, 3), "a2b");
  c = truncateAt(c, 2);
  assert.equal(ids(c), "u1,a1");
  assert.equal(c.alternates, undefined);
  // Versions before the deletion point are kept.
  let d = add(startVersion(chat("u1", "a1", "u2", "a2"), 1), "a1b", "u2b", "a2b");
  d = truncateAt(d, 3);
  assert.equal(ids(d), "u1,a1b,u2b");
  assert.equal(versionInfo(d, 1)?.count, 2);
  d = switchVersion(d, "u1", 0);
  assert.equal(ids(d), "u1,a1,u2,a2");
});

test("deleting selected messages keeps the rest and re-homes a fork whose key was deleted", () => {
  let c = add(startVersion(chat("u1", "a1", "u2", "a2"), 3), "a2b");
  c = deleteMessages(c, new Set(["u2"]));
  assert.equal(ids(c), "u1,a1,a2b");
  assert.deepEqual(versionInfo(c, 2), { key: "a1", count: 2, active: 1 });
  c = deleteMessages(c, new Set(["a1", "u1"]));
  assert.equal(ids(c), "a2b");
  assert.deepEqual(versionInfo(c, 0), { key: ROOT, count: 2, active: 1 });
});

test("forks left with one version, or with nowhere to attach, are pruned", () => {
  const c = add(startVersion(chat("u1", "a1"), 1), "a1b");
  const orphan: Conversation = { ...c, messages: [msg("z")] };
  assert.equal(pruneAlternates(orphan).alternates, undefined);
  const single: Conversation = { ...c, alternates: { u1: { tails: [[], []], active: 0 } } };
  assert.equal(pruneAlternates(single).alternates, undefined);
});
