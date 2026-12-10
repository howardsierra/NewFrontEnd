import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PARAMS, type ChatMessage, type Conversation } from "../../lib/types";
import { mergeConversations, recordDeletions, restoreSnapshot } from "../../lib/sync/merge-conv";
import { startVersion, switchVersion, truncateAt, versionInfo } from "../../lib/versions";

const msg = (id: string, t: number): ChatMessage => ({ id, role: id.startsWith("u") ? "user" : "assistant", content: id, createdAt: t });
const chat = (msgs: ChatMessage[], extra: Partial<Conversation> = {}): Conversation => ({
  id: "c", title: "t", providerId: null, model: null, params: DEFAULT_PARAMS, createdAt: 1, updatedAt: 1, messages: msgs, ...extra,
});
const ids = (c: Conversation) => c.messages.map((m) => m.id).join(",");
const base = [msg("u1", 1), msg("a1", 2)];

test("messages added on both devices are all kept, in time order", () => {
  const laptop = chat([...base, msg("u2", 10), msg("a2", 11)]);
  const phone = chat([...base, msg("u3", 12)], { title: "phone title", updatedAt: 20 });
  const merged = mergeConversations(phone, laptop);
  assert.equal(ids(merged), "u1,a1,u2,a2,u3");
  assert.equal(merged.title, "phone title"); // settings from the newer copy
  assert.equal(ids(mergeConversations(laptop, phone)), "u1,a1,u2,a2,u3");
});

test("a deletion wins over the other device's older copy", () => {
  const laptop = recordDeletions(chat([...base, msg("u2", 10), msg("a2", 11)]), truncateAt(chat([...base, msg("u2", 10), msg("a2", 11)]), 2), 100);
  const phone = chat([...base, msg("u2", 10), msg("a2", 11), msg("u3", 12)], { title: "renamed" });
  const merged = mergeConversations(phone, laptop, 200);
  assert.equal(ids(merged), "u1,a1,u3");
  assert.deepEqual(Object.keys(merged.deletedMessages ?? {}).sort(), ["a2", "u2"]);
});

test("Undo after a synced delete brings the messages back for good", () => {
  const full = chat([...base, msg("u2", 10)]);
  const deleted = recordDeletions(full, truncateAt(full, 2), 100);
  const otherDevice = deleted; // already synced the deletion
  const undone = restoreSnapshot(deleted, full, 150);
  assert.equal(ids(undone), "u1,a1,u2");
  assert.equal(ids(mergeConversations(undone, otherDevice, 200)), "u1,a1,u2");
  assert.equal(ids(mergeConversations(otherDevice, undone, 200)), "u1,a1,u2");
  // Deleting it again later still works.
  const again = recordDeletions(undone, truncateAt(undone, 2), 300);
  assert.equal(ids(mergeConversations(undone, again, 400)), "u1,a1");
});

test("an edit made on one device arrives as a version on the other, not mixed into the chat", () => {
  const original = chat([...base, msg("u2", 10), msg("a2", 11)]);
  const edited = startVersion(original, 2);
  const phone = { ...edited, messages: [...edited.messages, msg("u2x", 20), msg("a2x", 21)], updatedAt: 30 };
  const laptop = original;
  // Phone newer: its edited version shows, the original is a version.
  const m1 = mergeConversations(phone, laptop);
  assert.equal(ids(m1), "u1,a1,u2x,a2x");
  assert.equal(versionInfo(m1, 2)?.count, 2);
  // Laptop newer (e.g. it renamed the chat): its view stays, the edit is a version to switch to.
  const m2 = mergeConversations({ ...laptop, updatedAt: 40 }, phone);
  assert.equal(ids(m2), "u1,a1,u2,a2");
  const info = versionInfo(m2, 2);
  assert.equal(info?.count, 2);
  assert.equal(ids(switchVersion(m2, info!.key, 1)), "u1,a1,u2x,a2x");
});

test("merging is stable: merging a chat with itself changes nothing", () => {
  const c = chat([...base, msg("u2", 10)]);
  assert.deepEqual(mergeConversations(c, c).messages, c.messages);
});

test("a question always stays with its answer, even when the devices' clocks disagree", () => {
  const laptop = chat([...base, msg("u2", 100), msg("a2", 101)]);
  // The phone's clock runs a minute behind: its turn looks older than the laptop's.
  const phone = chat([...base, msg("u3", 40), msg("a3", 41)]);
  for (const merged of [mergeConversations(laptop, phone), mergeConversations(phone, laptop)]) {
    const order = ids(merged).split(",");
    assert.equal(order.length, 6);
    assert.equal(order.indexOf("a2"), order.indexOf("u2") + 1);
    assert.equal(order.indexOf("a3"), order.indexOf("u3") + 1);
    assert.deepEqual(order.slice(0, 2), ["u1", "a1"]);
  }
  // Even a skewed timestamp landing mid-turn doesn't split it.
  const mid = chat([...base, msg("u4", 100.5), msg("a4", 100.6)]);
  const order = ids(mergeConversations(laptop, mid)).split(",");
  assert.equal(order.indexOf("a2"), order.indexOf("u2") + 1);
  assert.equal(order.indexOf("a4"), order.indexOf("u4") + 1);
});
