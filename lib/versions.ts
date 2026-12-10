// In-place branching: alternative versions of a chat from a point onward.
//
// `conv.messages` is always the version on screen. When you edit a message or
// regenerate a reply, everything from that message on is set aside as a
// version and a new one starts in its place. Versions are stored per fork
// point, keyed by the id of the message just before it ("^" for a fork at the
// very first message). Switching swaps the tail of `messages`.
//
// All functions here are pure: they return a new conversation.

import type { ChatMessage, Conversation, MessageVersions } from "./types";

export const ROOT = "^";

/** The fork key for the message at `index` in the visible chat. */
export function forkKey(messages: ChatMessage[], index: number): string {
  return index <= 0 ? ROOT : messages[index - 1].id;
}

/** Where a fork's versions begin in the visible chat, or -1 if it isn't on screen. */
function forkIndex(messages: ChatMessage[], key: string): number {
  if (key === ROOT) return 0;
  const i = messages.findIndex((m) => m.id === key);
  return i < 0 ? -1 : i + 1;
}

/** Version count and position for the message at `index`, if it starts a fork. */
export function versionInfo(conv: Conversation, index: number): { key: string; count: number; active: number } | null {
  const key = forkKey(conv.messages, index);
  const entry = conv.alternates?.[key];
  if (!entry || entry.tails.length < 2) return null;
  return { key, count: entry.tails.length, active: entry.active };
}

/**
 * Start a new version at `index`: the current messages from `index` on are
 * kept as a version, and the returned chat ends just before `index`, ready
 * for the new version's messages to be appended.
 */
export function startVersion(conv: Conversation, index: number): Conversation {
  const key = forkKey(conv.messages, index);
  const tail = conv.messages.slice(index);
  const existing = conv.alternates?.[key];
  const entry: MessageVersions = existing
    ? { tails: [...existing.tails.map((t, i) => (i === existing.active ? tail : t)), []], active: existing.tails.length }
    : { tails: [tail, []], active: 1 };
  return {
    ...conv,
    messages: conv.messages.slice(0, index),
    alternates: { ...conv.alternates, [key]: entry },
  };
}

/** Show version `to` of the fork `key`. */
export function switchVersion(conv: Conversation, key: string, to: number): Conversation {
  const entry = conv.alternates?.[key];
  const at = forkIndex(conv.messages, key);
  if (!entry || at < 0 || to < 0 || to >= entry.tails.length || to === entry.active) return conv;
  const tails = entry.tails.map((t, i) => (i === entry.active ? conv.messages.slice(at) : i === to ? [] : t));
  return {
    ...conv,
    messages: [...conv.messages.slice(0, at), ...entry.tails[to]],
    alternates: { ...conv.alternates, [key]: { tails, active: to } },
  };
}

/**
 * Drop version entries that no longer belong anywhere: a fork is kept only
 * if its key is the start, a visible message, or a message inside a kept
 * version (versions can nest).
 */
export function pruneAlternates(conv: Conversation): Conversation {
  const alternates = conv.alternates;
  if (!alternates) return conv;
  const live = new Set<string>([ROOT, ...conv.messages.map((m) => m.id)]);
  const kept: Record<string, MessageVersions> = {};
  let grew = true;
  while (grew) {
    grew = false;
    for (const [key, entry] of Object.entries(alternates)) {
      if (kept[key] || !live.has(key)) continue;
      // A fork with a single version left is just the visible chat.
      if (entry.tails.filter((t, i) => i === entry.active || t.length).length < 2) continue;
      kept[key] = entry;
      for (const tail of entry.tails) for (const m of tail) live.add(m.id);
      grew = true;
    }
  }
  const keys = Object.keys(kept);
  if (keys.length === Object.keys(alternates).length) return conv;
  return { ...conv, alternates: keys.length ? kept : undefined };
}

/** Remove empty stored versions (other than the visible one) and fix up the active index. */
function compact(entry: MessageVersions): MessageVersions {
  const tails: ChatMessage[][] = [];
  let active = 0;
  entry.tails.forEach((t, i) => {
    if (i === entry.active) {
      active = tails.length;
      tails.push([]);
    } else if (t.length) tails.push(t);
  });
  return { tails, active };
}

/**
 * Delete the message at `index` and everything after it. Every version that
 * starts at this message goes too, since they all come after it.
 */
export function truncateAt(conv: Conversation, index: number): Conversation {
  if (index < 0 || index >= conv.messages.length) return conv;
  const key = forkKey(conv.messages, index);
  const alternates = { ...conv.alternates };
  delete alternates[key];
  return pruneAlternates({
    ...conv,
    messages: conv.messages.slice(0, index),
    alternates: Object.keys(alternates).length ? alternates : undefined,
  });
}

/**
 * Delete exactly these messages. A fork keyed on a deleted message moves to
 * the nearest earlier message that remains; if another fork is already
 * there, the moved fork's hidden versions are dropped.
 */
export function deleteMessages(conv: Conversation, ids: Set<string>): Conversation {
  if (!conv.messages.some((m) => ids.has(m.id))) return conv;
  const alternates: Record<string, MessageVersions> = { ...conv.alternates };
  let previous = ROOT;
  const rekey = new Map<string, string>();
  for (const m of conv.messages) {
    if (ids.has(m.id)) rekey.set(m.id, previous);
    else previous = m.id;
  }
  for (const [from, to] of rekey) {
    const entry = alternates[from];
    if (!entry) continue;
    delete alternates[from];
    if (!alternates[to]) alternates[to] = entry;
  }
  for (const [key, entry] of Object.entries(alternates)) alternates[key] = compact(entry);
  return pruneAlternates({
    ...conv,
    messages: conv.messages.filter((m) => !ids.has(m.id)),
    alternates: Object.keys(alternates).length ? alternates : undefined,
  });
}

/** Every message in every stored version (for image handling and sync). */
export function hiddenMessages(conv: Conversation): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const entry of Object.values(conv.alternates ?? {})) for (const tail of entry.tails) out.push(...tail);
  return out;
}

/** Apply `fn` to every message, visible or stored in a version. */
export function mapAllMessages(conv: Conversation, fn: (m: ChatMessage) => ChatMessage): Conversation {
  const alternates = conv.alternates
    ? Object.fromEntries(
        Object.entries(conv.alternates).map(([k, e]) => [k, { ...e, tails: e.tails.map((t) => t.map(fn)) }])
      )
    : undefined;
  return { ...conv, messages: conv.messages.map(fn), ...(alternates ? { alternates } : {}) };
}
