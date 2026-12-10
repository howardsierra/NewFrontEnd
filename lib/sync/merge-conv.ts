// Message-level merge for a conversation changed on two devices.
//
// Sync used to keep whichever copy of a chat was edited last, so a message
// sent on one device could wipe out messages another device had added in the
// meantime. Instead, both copies are combined:
//
// - Every message from either copy is kept, in time order, unless it was
//   deleted. Deletions are recorded per message (`deletedMessages`, id → time)
//   so a delete on one device isn't undone by the other device's older copy.
// - Undo marks a restored message with `restoredAt`; a deletion only counts if
//   it happened after the message was last restored.
// - Everything else about the chat (title, model, settings, which version is
//   shown) comes from the copy that was edited most recently.

import type { ChatMessage, Conversation, MessageVersions } from "../types";
import { ROOT, hiddenMessages, pruneAlternates } from "../versions";

/** Deletion records older than this are forgotten. */
export const MESSAGE_TOMB_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const allMessages = (c: Conversation) => [...c.messages, ...hiddenMessages(c)];

/** Record when messages disappear from a chat (visible or in a stored version). */
export function recordDeletions(before: Conversation, after: Conversation, now = Date.now()): Conversation {
  const remaining = new Set(allMessages(after).map((m) => m.id));
  const removed = allMessages(before).filter((m) => !remaining.has(m.id));
  if (!removed.length) return after;
  const deletedMessages = { ...after.deletedMessages };
  for (const m of removed) deletedMessages[m.id] = now;
  return { ...after, deletedMessages };
}

/**
 * Bring back a snapshot of a chat (Undo): restored messages are marked so
 * an earlier deletion of them, possibly already synced, no longer applies.
 */
export function restoreSnapshot(current: Conversation | undefined, snapshot: Conversation, now = Date.now()): Conversation {
  const present = new Set(current ? allMessages(current).map((m) => m.id) : []);
  const revive = (m: ChatMessage): ChatMessage => (present.has(m.id) ? m : { ...m, restoredAt: now });
  const deletedMessages = { ...current?.deletedMessages, ...snapshot.deletedMessages };
  for (const m of allMessages(snapshot)) delete deletedMessages[m.id];
  return {
    ...snapshot,
    messages: snapshot.messages.map(revive),
    alternates: snapshot.alternates
      ? Object.fromEntries(Object.entries(snapshot.alternates).map(([k, e]) => [k, { ...e, tails: e.tails.map((t) => t.map(revive)) }]))
      : undefined,
    deletedMessages: Object.keys(deletedMessages).length ? deletedMessages : undefined,
  };
}

/** The messages after fork `key` in whichever sequence (visible or a stored version) contains it. */
function followingInSecondary(conv: Conversation, key: string): ChatMessage[] {
  if (key === ROOT) return conv.messages;
  for (const seq of [conv.messages, ...Object.values(conv.alternates ?? {}).flatMap((e) => e.tails)]) {
    const i = seq.findIndex((m) => m.id === key);
    if (i >= 0) return seq.slice(i + 1);
  }
  return [];
}

/**
 * Combine two copies of a chat. `primary` is the copy edited most recently;
 * its settings win, and messages from `secondary` it doesn't have are added.
 */
export function mergeConversations(primary: Conversation, secondary: Conversation, now = Date.now()): Conversation {
  // Deletions from both sides, newest time per message, minus expired ones.
  const tombs: Record<string, number> = {};
  for (const src of [secondary.deletedMessages, primary.deletedMessages]) {
    for (const [id, t] of Object.entries(src ?? {})) {
      if (now - t < MESSAGE_TOMB_TTL_MS && t > (tombs[id] ?? 0)) tombs[id] = t;
    }
  }
  // A restore on either side counts.
  const restored = new Map<string, number>();
  for (const m of [...allMessages(primary), ...allMessages(secondary)]) {
    if (m.restoredAt && m.restoredAt > (restored.get(m.id) ?? 0)) restored.set(m.id, m.restoredAt);
  }
  const alive = (m: ChatMessage) => !(tombs[m.id] > (restored.get(m.id) ?? 0));
  const withRestore = (m: ChatMessage): ChatMessage => {
    const r = restored.get(m.id);
    return r && r !== m.restoredAt ? { ...m, restoredAt: r } : m;
  };

  const known = new Set(allMessages(primary).map((m) => m.id));
  const alternates: Record<string, MessageVersions> = {};
  for (const [key, entry] of Object.entries(primary.alternates ?? {})) {
    alternates[key] = { ...entry, tails: entry.tails.map((t) => t.filter(alive).map(withRestore)) };
  }
  // Versions the other device made (an edit or regeneration) arrive as
  // versions here too, rather than being mixed into the visible chat.
  for (const [key, entry] of Object.entries(secondary.alternates ?? {})) {
    for (const tail of [followingInSecondary(secondary, key), ...entry.tails]) {
      const first = tail.find(alive);
      if (!first || known.has(first.id)) continue;
      const version = tail.filter(alive).map(withRestore);
      const target = alternates[key] ?? { tails: [[]], active: 0 };
      alternates[key] = { ...target, tails: [...target.tails, version] };
      for (const m of version) known.add(m.id);
    }
  }
  const extras = secondary.messages.filter((m) => !known.has(m.id) && alive(m));

  // Keep the primary's order and slot the other device's messages in by time.
  const messages = [...primary.messages.filter(alive), ...extras]
    .map((m, i) => ({ m, i }))
    .sort((a, b) => a.m.createdAt - b.m.createdAt || a.i - b.i)
    .map(({ m }) => withRestore(m));

  return pruneAlternates({
    ...primary,
    messages,
    alternates: Object.keys(alternates).length ? alternates : undefined,
    deletedMessages: Object.keys(tombs).length ? tombs : undefined,
    updatedAt: Math.max(primary.updatedAt, secondary.updatedAt),
  });
}
