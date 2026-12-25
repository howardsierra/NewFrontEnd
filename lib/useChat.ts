"use client";

// Sending, streaming, stopping and regenerating replies.
//
// Running replies are tracked here, per conversation and outside React, so a
// reply keeps its Stop button when you switch chats or the chat view
// re-renders, and one chat streaming never blocks sending in another.

import { useCallback } from "react";
import { create } from "zustand";
import { useStore, newMessage } from "./store";
import { attachmentToPrompt } from "./files";
import type { Attachment, ChatMessage, ChatRequest, Conversation } from "./types";
import { PROVIDER_META } from "./providers";
import { resolvePrice, costFor } from "./pricing";
import { composePersona } from "./personas";
import { collectLibraryFiles } from "./file-library";
import { splitGeneratedFiles } from "./generated-files";
import { FILE_CREATION_INSTRUCTIONS } from "./generated-files";
import { startVersion } from "./versions";
import { audioSupport } from "./hearing";
import { formatDuration } from "./audio";
import { MAX_REQUEST_BYTES, MAX_UNPACKED_BYTES, packBody } from "./request-body";
import { nanoid } from "nanoid";

/** How many recent image-bearing messages keep their images in the request. */
const MAX_IMAGE_MESSAGES = 4;
/** Give up if the server hasn't answered at all within this long. */
const FIRST_RESPONSE_MS = 90_000;
/** Give up if a started reply goes this long without any data (the server pings every 10 s). */
const IDLE_MS = 60_000;
/** Streamed text is written to the chat at most this often. */
const FLUSH_MS = 60;

// ---------- run registry ----------

const controllers = new Map<string, AbortController>();

/** Which conversations have a reply in progress (drives Stop buttons). */
export const useRuns = create<{ running: Record<string, true> }>(() => ({ running: {} }));

function begin(convId: string): AbortController | null {
  if (controllers.has(convId)) return null;
  const controller = new AbortController();
  controllers.set(convId, controller);
  useRuns.setState((s) => ({ running: { ...s.running, [convId]: true } }));
  return controller;
}

function end(convId: string, controller: AbortController) {
  if (controllers.get(convId) !== controller) return;
  controllers.delete(convId);
  useRuns.setState((s) => {
    const running = { ...s.running };
    delete running[convId];
    return { running };
  });
}

export function isRunning(convId: string): boolean {
  return controllers.has(convId);
}

/** Stop the reply in progress in this conversation, if any. */
export function stopConversation(convId: string) {
  controllers.get(convId)?.abort();
}

const getConv = (convId: string) => useStore.getState().conversations.find((c) => c.id === convId);

// ---------- requests ----------

/** Build the provider-agnostic message array with a resolved system prompt. */
function buildMessages(conv: Conversation, systemPrompt: string, canHear: boolean): ChatRequest["messages"] {
  const out: ChatRequest["messages"] = [];
  if (systemPrompt.trim()) {
    out.push({ role: "system", content: systemPrompt.trim() });
  }
  // Every turn resends the whole history, so only the most recent images go
  // along; older ones are noted in text to keep requests small.
  const imageMsgIds = conv.messages
    .filter((m) => m.attachments?.some((a) => a.kind === "image" && a.dataUrl))
    .map((m) => m.id);
  const keepImagesFor = new Set(imageMsgIds.slice(-MAX_IMAGE_MESSAGES));

  // Recordings are large: only the latest message with audio carries it.
  const audioMsgId = conv.messages.filter((m) => m.attachments?.some((a) => a.kind === "audio" && a.dataUrl)).at(-1)?.id;

  for (const m of conv.messages) {
    if (m.role === "system" || m.error) continue;
    if (m.role === "assistant" && !m.content) continue; // skip empty placeholders
    let content = m.content;
    const images: string[] = [];
    const audio: string[] = [];
    if (m.attachments) {
      for (const a of m.attachments) {
        if (a.kind === "text") content += attachmentToPrompt(a);
        else if (a.kind === "image" && a.dataUrl) {
          if (keepImagesFor.has(m.id)) images.push(a.dataUrl);
          else content += `\n\n[An earlier image (${a.name}) was shared here.]`;
        } else if (a.kind === "audio") {
          if (canHear && a.dataUrl && m.id === audioMsgId) audio.push(a.dataUrl);
          else content += `\n\n[A recording (${a.name}, ${formatDuration(a.duration)}) was shared here, but you can't hear it in this request.]`;
        }
      }
    }
    out.push({ role: m.role, content, ...(images.length ? { images } : {}), ...(audio.length ? { audio } : {}) });
  }
  return out;
}

function providerFor(conv: Conversation) {
  const provider = useStore.getState().providers.find((p) => p.id === conv.providerId);
  if (!provider) {
    alert("Pick a provider and model first (top bar).");
    return null;
  }
  if (!conv.model) {
    alert("Select a model first.");
    return null;
  }
  return provider;
}

/** Add an assistant reply to the end of the chat and stream it in. */
async function runCompletion(convId: string): Promise<void> {
  const conv = getConv(convId);
  if (!conv || isRunning(convId)) return;
  const provider = providerFor(conv);
  if (!provider) return;
  const state = useStore.getState();

  // Compose the effective system prompt: active persona first, then the
  // conversation's own system prompt (extra per-chat instructions).
  const persona = conv.personaId ? state.personas.find((p) => p.id === conv.personaId) : undefined;
  const systemPrompt = [persona ? composePersona(persona) : "", conv.params.systemPrompt, FILE_CREATION_INSTRUCTIONS]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n\n");
  const params =
    persona && typeof persona.temperature === "number"
      ? { ...conv.params, temperature: persona.temperature }
      : conv.params;

  const reqBody: ChatRequest = {
    kind: provider.kind,
    apiKey: provider.apiKey,
    baseUrl: provider.kind === "custom" ? provider.baseUrl : PROVIDER_META[provider.kind].baseUrl,
    headers: provider.headers,
    useResponsesApi: provider.useResponsesApi,
    model: conv.model!,
    params,
    messages: buildMessages(conv, systemPrompt, audioSupport(provider.kind, conv.model, state.modelCache[provider.id]) !== "no"),
  };

  const payload = new TextEncoder().encode(JSON.stringify(reqBody));
  if (payload.byteLength > MAX_UNPACKED_BYTES) {
    state.addMessage(
      convId,
      newMessage("assistant", "", {
        model: conv.model!,
        providerLabel: provider.label,
        error: `This message is too large to send (${(payload.byteLength / 1e6).toFixed(0)} MB with the chat so far; the limit is 30 MB). Remove an attachment or start a new chat.`,
      })
    );
    return;
  }

  const controller = begin(convId);
  if (!controller) return;
  const assistant = newMessage("assistant", "", {
    streaming: true,
    model: conv.model!,
    providerLabel: provider.label,
  });
  state.addMessage(convId, assistant);

  // Text arrives a few characters at a time; write it in small batches so a
  // long chat isn't re-rendered and re-saved for every fragment.
  let textBuf = "";
  let reasoningBuf = "";
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    const s = useStore.getState();
    if (reasoningBuf) s.appendReasoning(convId, assistant.id, reasoningBuf);
    if (textBuf) s.appendToMessage(convId, assistant.id, textBuf);
    textBuf = "";
    reasoningBuf = "";
  };
  const queue = () => {
    if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
  };

  // Watchdog: a connection that goes silent is ended with a clear error
  // instead of leaving the reply hanging forever.
  let lastActivity = Date.now();
  let started = false;
  let timedOut = false;
  const watchdog = setInterval(() => {
    const limit = started ? IDLE_MS : FIRST_RESPONSE_MS;
    if (Date.now() - lastActivity > limit) {
      timedOut = true;
      controller.abort();
    }
  }, 2_000);

  try {
    const { body, headers } = await packBody(payload);
    if (body.byteLength > MAX_REQUEST_BYTES) {
      useStore.getState().patchMessage(convId, assistant.id, {
        streaming: false,
        error: `This message is too large to send (${(body.byteLength / 1e6).toFixed(1)} MB even after compression; the limit is 4.3 MB). Remove an image, recording, or file, or start a new chat.`,
        errorCode: "context",
      });
      return;
    }
    const res = await fetch("/api/chat", {
      method: "POST",
      headers,
      body: new Blob([body]),
      signal: controller.signal,
    });
    started = true;
    lastActivity = Date.now();

    if (!res.ok || !res.body) {
      let msg = `Request failed (${res.status}).`;
      const failureDetails: Partial<ChatMessage> = {};
      try {
        const j = await res.json();
        if (typeof j.error === "string") msg = j.error;
        if (typeof j.errorCode === "string") failureDetails.errorCode = j.errorCode;
        if (typeof j.retryAfterSeconds === "number" && Number.isFinite(j.retryAfterSeconds) && j.retryAfterSeconds > 0) {
          failureDetails.retryAt = Date.now() + Math.min(j.retryAfterSeconds, 86400) * 1000;
        }
      } catch {}
      useStore.getState().patchMessage(convId, assistant.id, { streaming: false, error: msg, ...failureDetails });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let streamError: string | null = null;

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev: any;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (ev.t === "d") {
        textBuf += ev.v;
        queue();
      } else if (ev.t === "r") {
        reasoningBuf += ev.v;
        queue();
      } else if (ev.t === "u") {
        const usage = { input: ev.in, output: ev.out };
        const cachedModels = useStore.getState().modelCache[provider.id];
        const price = resolvePrice(conv.model!, provider.kind, cachedModels);
        useStore.getState().patchMessage(convId, assistant.id, {
          usage,
          cost: price ? costFor(usage, price) : undefined,
        });
      } else if (ev.t === "e") {
        streamError = ev.v;
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      lastActivity = Date.now();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    }
    buffer += decoder.decode();
    if (buffer) handleLine(buffer);
    flush();

    const current = getConv(convId)?.messages.find((m) => m.id === assistant.id);
    const gotText = !!current?.content;
    useStore.getState().patchMessage(convId, assistant.id, {
      streaming: false,
      // Never leave a silent, empty bubble: explain why nothing came back.
      error: streamError || (gotText
        ? current?.error
        : current?.error || "No reply came back from the model. Check the model name, or try another model."),
      errorCode: streamError ? "interrupted" : undefined,
    });
    const sourceId = conv.messages[conv.messages.length - 1]?.revisionOf;
    if (sourceId && current?.content && !streamError) {
      const latestState = useStore.getState();
      const source = collectLibraryFiles(latestState.conversations, latestState.libraryFiles).find((file) => file.id === sourceId);
      if (source) {
        const last = source.versions[source.versions.length - 1];
        const parts = splitGeneratedFiles(current.content);
        const candidates = parts.flatMap((part, index) => part.kind === "file" ? [{ part, index }] : []);
        const match = candidates.find(({ part }) => part.filename === last.filename || (part.path && part.path === last.path)) ?? (candidates.length === 1 ? candidates[0] : undefined);
        if (match) try {
          await latestState.saveFileVersion(source, match.part.filename, match.part.content, match.part.path ?? (match.part.filename === last.filename ? last.path : undefined));
          latestState.patchMessage(convId, assistant.id, { fileRevision: { fileId: sourceId, partIndex: match.index } });
        } catch (cause) {
          latestState.patchMessage(convId, assistant.id, { fileNotice: cause instanceof Error ? cause.message : "The revised file could not be kept in the library. Download it from this reply." });
        }
      }
    }
  } catch (e: any) {
    flush();
    const aborted = e?.name === "AbortError" || controller.signal.aborted;
    const current = getConv(convId)?.messages.find((m) => m.id === assistant.id);
    useStore.getState().patchMessage(convId, assistant.id, {
      streaming: false,
      error: timedOut
        ? `The model stopped responding (nothing arrived for ${Math.round((started ? IDLE_MS : FIRST_RESPONSE_MS) / 1000)} seconds).${current?.content ? " The partial reply is kept." : ""} Retry, or pick another model.`
        : aborted
          ? current?.content ? undefined : "Stopped."
          : "The connection was interrupted. Your prompt is saved; check your connection and retry.",
      errorCode: timedOut ? "interrupted" : aborted ? undefined : "network",
    });
  } finally {
    clearInterval(watchdog);
    clearTimeout(flushTimer);
    end(convId, controller);
  }
}

/** Generate an image from a prompt using the conversation's provider. */
async function runImage(convId: string, prompt: string, size: string, isRetry = false): Promise<void> {
  const conv = getConv(convId);
  if (!conv || isRunning(convId)) return;
  const provider = providerFor(conv);
  if (!provider) return;
  const state = useStore.getState();

  if (!isRetry) state.addMessage(convId, newMessage("user", prompt));
  if (conv.messages.length === 0 && conv.title === "New chat") {
    state.renameConversation(convId, prompt.slice(0, 48).trim() || "Image");
  }
  const controller = begin(convId);
  if (!controller) return;
  const assistant = newMessage("assistant", "", {
    streaming: true,
    model: conv.model!,
    providerLabel: provider.label,
    imageRequest: { prompt, size },
  });
  state.addMessage(convId, assistant);

  try {
    const res = await fetch("/api/image", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: provider.kind,
        apiKey: provider.apiKey,
        baseUrl: provider.kind === "custom" ? provider.baseUrl : undefined,
        headers: provider.headers,
        model: conv.model,
        prompt,
        size,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.image) {
      useStore.getState().patchMessage(convId, assistant.id, {
        streaming: false,
        error: data.error || `Image request failed (${res.status}).`,
        errorCode: data.errorCode,
        retryAt: Number.isFinite(data.retryAfterSeconds) && data.retryAfterSeconds > 0 ? Date.now() + Math.min(data.retryAfterSeconds, 86400) * 1000 : undefined,
      });
      return;
    }
    const attachment: Attachment = {
      id: nanoid(),
      name: `${prompt.slice(0, 24).trim() || "image"}.png`,
      mime: "image/png",
      size: 0,
      kind: "image",
      dataUrl: data.image,
    };
    useStore.getState().patchMessage(convId, assistant.id, { streaming: false, content: "", attachments: [attachment] });
  } catch (e: any) {
    const aborted = e?.name === "AbortError" || controller.signal.aborted;
    useStore.getState().patchMessage(convId, assistant.id, {
      streaming: false,
      error: aborted ? "Stopped." : "The image request was interrupted. Check your connection and retry.",
      errorCode: aborted ? undefined : "network",
    });
  } finally {
    end(convId, controller);
  }
}

// ---------- actions ----------

/**
 * Send a message. Returns false (and adds nothing) if this chat already has
 * a reply in progress, so the composer can keep your text instead of losing it.
 */
export function sendMessage(convId: string, text: string, attachments: Attachment[], revisionOf?: string): boolean {
  const conv = getConv(convId);
  if (!conv || isRunning(convId)) return false;
  const state = useStore.getState();
  state.addMessage(convId, newMessage("user", text, { attachments: attachments.length ? attachments : undefined, revisionOf }));
  if (conv.messages.length === 0 && conv.title === "New chat") {
    state.renameConversation(convId, text.slice(0, 48).trim() || "New chat");
  }
  void runCompletion(convId);
  return true;
}

export function generateImage(convId: string, prompt: string, size: string): boolean {
  if (!getConv(convId) || isRunning(convId)) return false;
  void runImage(convId, prompt, size);
  return true;
}

/** New reply to the last message, kept as another version next to the old one. */
export async function regenerate(convId: string) {
  const conv = getConv(convId);
  if (!conv || isRunning(convId)) return;
  const index = conv.messages.length - 1;
  const last = conv.messages[index];
  if (last?.retryAt && last.retryAt > Date.now()) return;
  if (last?.role === "assistant") {
    useStore.getState().updateConversation(convId, (c) => startVersion(c, index));
  }
  await runCompletion(convId);
}

/** Replace a failed reply (no extra version for an error). */
export async function retry(convId: string) {
  const conv = getConv(convId);
  const last = conv?.messages[conv.messages.length - 1];
  if (!conv || isRunning(convId) || !last?.error || (last.retryAt && last.retryAt > Date.now())) return;
  useStore.getState().removeMessage(convId, last.id);
  if (last.imageRequest) await runImage(convId, last.imageRequest.prompt, last.imageRequest.size, true);
  else await runCompletion(convId);
}

/**
 * Edit a message you sent: the chat from that message on is kept as a
 * version, and the edited message starts a new one and gets a fresh reply.
 */
export async function editAndResend(convId: string, messageId: string, text: string) {
  const conv = getConv(convId);
  if (!conv || isRunning(convId)) return;
  const index = conv.messages.findIndex((m) => m.id === messageId);
  const original = conv.messages[index];
  if (!original || original.role !== "user") throw new Error("Only your own messages can be edited.");
  if (!text.trim() && !original.attachments?.length) throw new Error("Enter a message or keep an attachment.");
  const edited = newMessage("user", text.trim(), {
    attachments: original.attachments?.map((a) => ({ ...a })),
    revisionOf: original.revisionOf,
  });
  useStore.getState().updateConversation(convId, (c) => {
    const forked = startVersion(c, index);
    return { ...forked, messages: [...forked.messages, edited] };
  });
  await runCompletion(convId);
}

/** Copy the chat up to this message into a new chat, with the edited text, and reply there. */
export async function branchToNewChat(convId: string, messageId: string, text: string) {
  const id = useStore.getState().branchFromMessage(convId, messageId, text);
  await runCompletion(id);
}

/** Chat actions bound to one conversation (defaults to the open one). */
export function useChat(convId?: string) {
  const activeId = useStore((s) => s.activeId);
  const id = convId ?? activeId ?? "";
  const busy = useRuns((s) => !!s.running[id]);
  return {
    busy,
    send: useCallback((text: string, attachments: Attachment[], revisionOf?: string) => sendMessage(id, text, attachments, revisionOf), [id]),
    stop: useCallback(() => stopConversation(id), [id]),
    regenerate: useCallback(() => regenerate(id), [id]),
    retry: useCallback(() => retry(id), [id]),
    generateImage: useCallback((prompt: string, size: string) => generateImage(id, prompt, size), [id]),
  };
}
