// Turn chat exports from Flux.AI and other apps into Flux conversations.
//
// Supported, detected from the file's contents (not its name):
//   - Flux.AI Markdown transcript ("Export chat") and JSON backups
//   - ChatGPT data export (conversations.json, or one conversation object)
//   - Claude.ai data export (conversations.json)
//   - SillyTavern chat (.jsonl)
//   - Plain role/content messages: [{role, content}] or {messages: [...]}

import { nanoid } from "nanoid";
import { BACKUP_KIND } from "./backup";
import { DEFAULT_PARAMS, type Attachment, type ChatMessage, type Conversation } from "./types";

export type ImportFormat = "flux-markdown" | "flux-backup" | "chatgpt" | "claude" | "sillytavern" | "messages";

export const FORMAT_LABELS: Record<ImportFormat, string> = {
  "flux-markdown": "Flux.AI transcript",
  "flux-backup": "Flux.AI backup",
  chatgpt: "ChatGPT export",
  claude: "Claude export",
  sillytavern: "SillyTavern chat",
  messages: "message list",
};

export interface ImportResult {
  format: ImportFormat;
  conversations: Conversation[];
  /** Conversations in the file that had no readable messages. */
  skipped: number;
}

export class ImportError extends Error {}

type Role = ChatMessage["role"];
interface Draft {
  title: string;
  createdAt?: number;
  messages: Array<{ role: Role; content: string; createdAt?: number; model?: string; attachments?: Attachment[] }>;
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/** Seconds, milliseconds, ISO strings and SillyTavern's "May 5, 2025 4:00pm" all become ms. */
function toMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.replace(/(\d)(am|pm)\b/i, "$1 $2"));
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeRole(role: unknown): Role | null {
  const r = String(role ?? "").toLowerCase();
  if (r === "user" || r === "human") return "user";
  if (r === "assistant" || r === "ai" || r === "model" || r === "bot") return "assistant";
  if (r === "system" || r === "developer") return "system";
  return null;
}

/** Text from a string, or from content-part arrays ({type:"text", text}). Other parts are named. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isObj(part)) return "";
      if (typeof part.text === "string") return part.text;
      if (part.type === "image_url" || part.type === "image" || part.content_type === "image_asset_pointer") {
        return "[Image not included in the import]";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

// ---------- format parsers ----------

function fromFluxMarkdown(text: string): Draft[] {
  const sections = text.replace(/\r\n/g, "\n").split(/\n\n---\n\n/);
  const title = sections[0].match(/^#\s+(.+)$/m)?.[1]?.trim() || "Imported chat";
  const messages: Draft["messages"] = [];
  for (const section of sections.slice(1)) {
    const m = section.match(/^## (User|Assistant|System)\s*\n?\n?([\s\S]*)$/);
    if (!m) {
      // A "---" divider inside a message, not between messages: rejoin it.
      const prev = messages[messages.length - 1];
      if (prev) prev.content += `\n\n---\n\n${section.replace(/\n+$/, "")}`;
      continue;
    }
    const content = m[2].replace(/\n+$/, "");
    messages.push({ role: m[1].toLowerCase() as Role, content });
  }
  return [{ title, messages }];
}

function fromChatGpt(items: any[]): Draft[] {
  return items.map((conv) => {
    const mapping: Record<string, any> = conv.mapping ?? {};
    // Follow the path that was on screen: from the current node back to the root.
    let nodeId: string | undefined =
      conv.current_node ??
      Object.keys(mapping).find((id) => !mapping[id]?.children?.length);
    const path: any[] = [];
    const seen = new Set<string>();
    while (nodeId && mapping[nodeId] && !seen.has(nodeId)) {
      seen.add(nodeId);
      path.unshift(mapping[nodeId]);
      nodeId = mapping[nodeId].parent ?? undefined;
    }
    const messages: Draft["messages"] = [];
    for (const node of path) {
      const msg = node.message;
      if (!msg || msg.metadata?.is_visually_hidden_from_conversation) continue;
      const role = normalizeRole(msg.author?.role);
      if (!role) continue; // tool output, etc.
      const content = textOf(msg.content?.parts ?? (typeof msg.content?.text === "string" ? [msg.content.text] : [])).trim();
      if (!content) continue;
      messages.push({
        role,
        content,
        createdAt: toMs(msg.create_time),
        model: role === "assistant" ? msg.metadata?.model_slug : undefined,
      });
    }
    return { title: conv.title || "ChatGPT chat", createdAt: toMs(conv.create_time), messages };
  });
}

function fromClaude(items: any[]): Draft[] {
  return items.map((conv) => {
    const messages: Draft["messages"] = [];
    for (const msg of conv.chat_messages ?? []) {
      const role = normalizeRole(msg.sender);
      if (!role) continue;
      const content = (textOf(msg.content) || (typeof msg.text === "string" ? msg.text : "")).trim();
      const attachments: Attachment[] = (msg.attachments ?? [])
        .filter((a: any) => typeof a?.extracted_content === "string" && a.extracted_content)
        .map((a: any) => ({
          id: nanoid(),
          name: String(a.file_name || "attachment.txt"),
          mime: "text/plain",
          size: a.extracted_content.length,
          kind: "text" as const,
          text: a.extracted_content,
        }));
      if (!content && !attachments.length) continue;
      messages.push({ role, content, createdAt: toMs(msg.created_at), ...(attachments.length ? { attachments } : {}) });
    }
    return { title: conv.name || "Claude chat", createdAt: toMs(conv.created_at), messages };
  });
}

function fromSillyTavern(lines: any[]): Draft[] {
  const header = lines.find((l) => isObj(l) && ("chat_metadata" in l || "character_name" in l));
  const messages: Draft["messages"] = [];
  for (const line of lines) {
    if (!isObj(line) || typeof line.mes !== "string" || line.is_system) continue;
    const content = line.mes.trim();
    if (!content) continue;
    messages.push({
      role: line.is_user ? "user" : "assistant",
      content,
      createdAt: toMs(line.send_date),
      model: line.is_user ? undefined : line.extra?.model,
    });
  }
  const character = header?.character_name || lines.find((l) => isObj(l) && !l.is_user && l.name)?.name;
  return [{ title: character ? `Chat with ${character}` : "SillyTavern chat", createdAt: toMs(header?.create_date), messages }];
}

function fromMessages(list: any[], title = "Imported chat"): Draft[] {
  const messages: Draft["messages"] = [];
  for (const m of list) {
    const role = normalizeRole(m?.role);
    if (!role) continue;
    const content = textOf(m.content).trim();
    if (content) messages.push({ role, content, createdAt: toMs(m.created_at ?? m.timestamp) });
  }
  return [{ title, messages }];
}

// ---------- detection ----------

function parseJsonl(text: string): any[] | null {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return null;
  try {
    return lines.map((l) => JSON.parse(l));
  } catch {
    return null;
  }
}

function detect(text: string): { format: ImportFormat; drafts: Draft[] } {
  const trimmed = text.replace(/^﻿/, "").trim();
  if (!trimmed) throw new ImportError("The file is empty.");

  let json: unknown;
  let parsedJson = false;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      json = JSON.parse(trimmed);
      parsedJson = true;
    } catch {
      const lines = parseJsonl(trimmed);
      if (lines?.some((l) => isObj(l) && typeof l.mes === "string")) {
        return { format: "sillytavern", drafts: fromSillyTavern(lines) };
      }
      throw new ImportError("This file looks like JSON but couldn't be read. It may be cut off or damaged.");
    }
  }

  if (parsedJson) {
    if (isObj(json) && json.kind === BACKUP_KIND) return { format: "flux-backup", drafts: [] };
    const list = Array.isArray(json) ? json : [json];
    if (list.some((c) => isObj(c) && isObj(c.mapping))) return { format: "chatgpt", drafts: fromChatGpt(list.filter((c) => isObj(c) && isObj(c.mapping))) };
    if (list.some((c) => isObj(c) && Array.isArray(c.chat_messages))) return { format: "claude", drafts: fromClaude(list.filter((c) => isObj(c) && Array.isArray(c.chat_messages))) };
    if (isObj(json) && typeof json.mes === "string") return { format: "sillytavern", drafts: fromSillyTavern([json]) };
    if (isObj(json) && Array.isArray(json.messages)) return { format: "messages", drafts: fromMessages(json.messages, json.title || json.name) };
    if (Array.isArray(json) && json.some((m) => isObj(m) && normalizeRole(m.role))) return { format: "messages", drafts: fromMessages(json) };
    throw new ImportError("This JSON file isn't a chat export Flux.AI recognizes.");
  }

  if (/^##\s+(User|Assistant|System)\s*$/m.test(trimmed)) {
    return { format: "flux-markdown", drafts: fromFluxMarkdown(trimmed) };
  }
  throw new ImportError(
    "Unrecognized file. Import a Flux.AI chat export (.md or .json), a ChatGPT or Claude conversations.json, or a SillyTavern .jsonl chat."
  );
}

export interface ImportDefaults {
  providerId: string | null;
  model: string | null;
  existingIds: Set<string>;
}

/** Parse a file's text into ready-to-add conversations with fresh ids. */
export function parseChatImport(text: string, defaults: ImportDefaults): ImportResult {
  const { format, drafts } = detect(text);

  if (format === "flux-backup") {
    const data = JSON.parse(text.replace(/^﻿/, ""));
    const all: Conversation[] = Array.isArray(data.conversations) ? data.conversations : [];
    if (!all.length) throw new ImportError("This backup doesn't contain any chats. Restore it from Backup & restore instead.");
    // Same chats as before keep their ids, so re-importing a backup doesn't duplicate them.
    const fresh = all.filter((c) => isObj(c) && Array.isArray(c.messages) && !defaults.existingIds.has(c.id));
    return {
      format,
      conversations: fresh.map((c) => ({
        ...c,
        params: { ...DEFAULT_PARAMS, ...c.params },
        messages: c.messages.map((m) => ({ ...m, streaming: false })),
      })),
      skipped: all.length - fresh.length,
    };
  }

  const now = Date.now();
  const conversations: Conversation[] = [];
  let skipped = 0;
  for (const draft of drafts) {
    if (!draft.messages.length) {
      skipped++;
      continue;
    }
    // Flux keeps system instructions in the chat's system prompt, not as messages.
    const systemPrompt = draft.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const turns = draft.messages.filter((m) => m.role !== "system");
    if (!turns.length) {
      skipped++;
      continue;
    }
    const createdAt = draft.createdAt ?? turns.find((m) => m.createdAt)?.createdAt ?? now;
    let last = createdAt;
    const messages: ChatMessage[] = turns.map((m) => {
      last = Math.max(last, m.createdAt ?? last);
      return {
        id: nanoid(),
        role: m.role,
        content: m.content,
        createdAt: m.createdAt ?? last,
        ...(m.model ? { model: m.model } : {}),
        ...(m.attachments ? { attachments: m.attachments } : {}),
      };
    });
    conversations.push({
      id: nanoid(),
      title: draft.title.replace(/\s+/g, " ").trim().slice(0, 120) || "Imported chat",
      messages,
      providerId: defaults.providerId,
      model: defaults.model,
      params: { ...DEFAULT_PARAMS, systemPrompt },
      createdAt,
      updatedAt: Math.max(last, createdAt),
    });
  }
  if (!conversations.length && !skipped) throw new ImportError("No messages were found in this file.");
  return { format, conversations, skipped };
}
