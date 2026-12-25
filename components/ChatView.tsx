"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Conversation } from "@/lib/types";
import { MessageItem, type MessageActions } from "./MessageItem";
import { Composer } from "./Composer";
import { ModelBar } from "./ModelBar";
import { branchToNewChat, editAndResend, regenerate, retry, stopConversation, useChat } from "@/lib/useChat";
import { versionInfo } from "@/lib/versions";
import { useStore } from "@/lib/store";
import { visionSupport } from "@/lib/vision";
import { hydrateImages, useSyncStatus } from "@/lib/sync/engine";
import clsx from "clsx";
import { downloadConversation } from "@/lib/export-chat";
import { Download, Sparkles, ArrowUpRight, Settings2, FileText, Code2, Wand2, Lightbulb, ArrowDown, ArrowDownToLine, ArrowUp, CheckSquare, ListChecks, Trash2, Undo2, X } from "lucide-react";

const SUGGESTIONS = [
  {
    icon: Wand2,
    tile: "violet",
    title: "Draft a SillyTavern preset",
    desc: "Personas, tone, sampler settings",
    prompt:
      "Help me build a SillyTavern preset. Ask me about the persona, tone, and formatting rules, then output the system prompt and recommended sampler settings.",
  },
  {
    icon: Code2,
    tile: "blue",
    title: "Build something",
    desc: "Code, components, or prototypes",
    prompt:
      "I'll attach some HTML/CSS/JS files. Review them for bugs, accessibility, and performance, then suggest concrete fixes.",
  },
  {
    icon: FileText,
    tile: "peach",
    title: "Summarize a document",
    desc: "PDFs, notes, or long threads",
    prompt:
      "I'll attach a PDF. Give me a tight executive summary with the key points and any action items.",
  },
  {
    icon: Lightbulb,
    tile: "green",
    title: "Brainstorm ideas",
    desc: "Think through concepts and angles",
    prompt: "Brainstorm ten fresh, non-obvious ideas for my project and note the main risk of each.",
  },
];

const TILE: Record<string, string> = {
  peach: "bg-[#f9eae0] text-[#985033]",
  blue: "bg-[#e4eef9] text-[#3d638c]",
  violet: "bg-[#eee8fa] text-[#70539d]",
  green: "bg-[#e4f2e8] text-[#3d6d4c]",
};

const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });
function dayLabel(t: number): string {
  const d = new Date(t);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return dayFmt.format(d);
}

/** Messages drawn at first; older ones load as you scroll up. */
const PAGE = 60;

interface UndoState {
  label: string;
  snapshot: Conversation;
}

export function ChatView({ conv }: { conv: Conversation }) {
  const { send, stop, generateImage, busy } = useChat(conv.id);
  const providers = useStore((s) => s.providers);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Follow the stream only while the reader is at (or near) the bottom.
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [undo, setUndo] = useState<UndoState | null>(null);
  const [shown, setShown] = useState(PAGE);
  const topRef = useRef<HTMLDivElement>(null);
  /** Distance from the bottom to restore after older messages are added above. */
  const anchorRef = useRef<number | null>(null);

  const provider = providers.find((p) => p.id === conv.providerId);
  const providerReady = !!provider && provider.enabled && (
    provider.kind === "custom" ? !!provider.baseUrl : !!provider.apiKey
  );
  const ready = providerReady && !!conv.model;

  const modelCache = useStore((s) => s.modelCache);
  const imageWarning =
    provider && conv.model &&
    visionSupport(provider.kind, conv.model, modelCache[provider.id]) === "no"
      ? `${conv.model} can't see images, so it will ignore this one. Pick a vision model (GPT-4o, Claude, Gemini…) in the top bar.`
      : undefined;

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const lastTopRef = useRef(0);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const near = el.scrollHeight - top - el.clientHeight < 96;
    if (near) {
      stickRef.current = true;
      setAtBottom(true);
    } else if (top < lastTopRef.current - 2) {
      // Only an upward scroll means "I'm reading back". Programmatic scrolls
      // toward the bottom (and content growing while streaming) never unstick.
      stickRef.current = false;
      setAtBottom(false);
    }
    lastTopRef.current = top;
  };

  // Fetch images and audio this device doesn't hold from the synced vault (also after
  // switching to a version whose images haven't loaded yet).
  const syncedAt = useSyncStatus((s) => s.lastSync);
  const missingImages = conv.messages
    .flatMap((m) => (m.attachments ?? []).filter((a) => a.kind !== "text" && !a.dataUrl).map((a) => a.id))
    .join(",");
  useEffect(() => {
    void hydrateImages(conv.id);
  }, [conv.id, syncedAt, missingImages]);

  // Leave selection mode and drop the undo offer when switching chats.
  useEffect(() => {
    setShown(PAGE);
    setSelecting(false);
    setSelected(new Set());
    setUndo(null);
    scrollToBottom("auto");
  }, [conv.id, scrollToBottom]);

  // New messages (e.g. you just sent one) always bring you to the bottom.
  useEffect(() => {
    if (!selecting) scrollToBottom("smooth");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.messages.length, scrollToBottom]);

  // While streaming, follow along only if you haven't scrolled up.
  const last = conv.messages[conv.messages.length - 1];
  const lastContent = (last?.content.length ?? 0) + (last?.reasoning?.length ?? 0);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [lastContent]);

  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), 10_000);
    return () => clearTimeout(t);
  }, [undo]);

  useEffect(() => {
    if (!selecting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelecting(false);
        setSelected(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting]);

  const convId = conv.id;
  /** Delete with an Undo offer; stops the reply first if it's being deleted. */
  const removeWithUndo = useCallback((ids: string[], label: string, mode: "from" | "exact") => {
    const state = useStore.getState();
    const snapshot = state.conversations.find((c) => c.id === convId);
    if (!snapshot || !ids.length) return;
    const index = snapshot.messages.findIndex((m) => m.id === ids[0]);
    const doomed = mode === "from" ? snapshot.messages.slice(index) : snapshot.messages.filter((m) => ids.includes(m.id));
    if (doomed.some((m) => m.streaming)) stopConversation(convId);
    if (mode === "from") state.deleteFromMessage(convId, ids[0]);
    else state.deleteMessageIds(convId, ids);
    setUndo({ label, snapshot });
  }, [convId]);

  const actions = useMemo<MessageActions>(() => ({
    regenerate: () => void regenerate(convId),
    retry: () => void retry(convId),
    stop: () => stopConversation(convId),
    edit: (messageId, text) => editAndResend(convId, messageId, text),
    branchToNewChat: (messageId, text) => branchToNewChat(convId, messageId, text),
    deleteFrom: (messageId) => {
      const messages = useStore.getState().conversations.find((c) => c.id === convId)?.messages ?? [];
      const count = messages.length - messages.findIndex((m) => m.id === messageId);
      removeWithUndo([messageId], count > 1 ? `Deleted ${count} messages` : "Deleted 1 message", "from");
    },
    startSelecting: (messageId) => {
      setSelecting(true);
      setSelected(new Set([messageId]));
    },
    toggleSelected: (messageId) =>
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(messageId)) next.delete(messageId);
        else next.add(messageId);
        return next;
      }),
    switchVersion: (key, to) => useStore.getState().switchMessageVersion(convId, key, to),
  }), [convId, removeWithUndo]);

  const deleteSelected = () => {
    const ids = conv.messages.filter((m) => selected.has(m.id)).map((m) => m.id);
    removeWithUndo(ids, ids.length > 1 ? `Deleted ${ids.length} messages` : "Deleted 1 message", "exact");
    setSelecting(false);
    setSelected(new Set());
  };
  const selectFromSelected = () => {
    // Extend the selection from the earliest selected message to the end.
    const first = conv.messages.findIndex((m) => selected.has(m.id));
    if (first >= 0) setSelected(new Set(conv.messages.slice(first).map((m) => m.id)));
  };

  const hasMessages = conv.messages.length > 0;
  const canStart = ready && !busy;
  const start = Math.max(0, conv.messages.length - shown);

  const showEarlier = useCallback(() => {
    const el = scrollRef.current;
    if (el) anchorRef.current = el.scrollHeight - el.scrollTop;
    setShown((n) => n + PAGE);
  }, []);
  // Keep the same messages on screen when older ones are added above them.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && anchorRef.current !== null) {
      el.scrollTop = el.scrollHeight - anchorRef.current;
      anchorRef.current = null;
    }
  }, [shown]);
  // Load older messages automatically when you scroll near the top.
  useEffect(() => {
    const el = topRef.current;
    if (!el || start === 0) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !stickRef.current) showEarlier();
    }, { root: scrollRef.current, rootMargin: "400px 0px 0px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [start, showEarlier]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ModelBar
        conv={conv}
        onToggleSidebar={() =>
          document.dispatchEvent(new CustomEvent("toggle-sidebar"))
        }
      />

      {hasMessages && (
        <div className="chat-header">
          {selecting ? (
            <>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-ink">{selected.size} selected</p>
                <p className="hidden text-[11px] text-ink-faint sm:block">Tap messages to select them · Esc to cancel</p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button className="btn-ghost text-xs" onClick={selectFromSelected} disabled={!selected.size}>
                  <ArrowDownToLine size={14} /> <span className="hidden sm:inline">Select to end</span>
                </button>
                <button className="btn-ghost text-xs" onClick={() => setSelected(new Set(conv.messages.map((m) => m.id)))}>
                  <CheckSquare size={14} /> <span className="hidden sm:inline">All</span>
                </button>
                <button className="btn-danger text-xs" onClick={deleteSelected} disabled={!selected.size} aria-label="Delete selected messages">
                  <Trash2 size={14} /> Delete
                </button>
                <button className="btn-ghost text-xs" onClick={() => { setSelecting(false); setSelected(new Set()); }}>
                  Cancel
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="min-w-0">
                <p className="truncate font-display text-[15px] font-semibold tracking-tight text-ink">{conv.title}</p>
                <p className="truncate text-[11px] text-ink-faint">
                  {conv.messages.length} message{conv.messages.length === 1 ? "" : "s"}
                  {conv.model ? ` · ${conv.model}` : ""}
                  {busy ? " · replying…" : ""}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button className="btn-ghost text-xs" onClick={() => setSelecting(true)} title="Select messages to delete" aria-label="Select messages to delete">
                  <ListChecks size={14} /> <span className="hidden sm:inline">Select</span>
                </button>
                <button className="btn-ghost text-xs" onClick={() => downloadConversation(conv)} title="Export conversation as Markdown" aria-label="Export chat">
                  <Download size={14} /> <span className="hidden sm:inline">Export</span>
                </button>
              </div>
            </>
          )}
        </div>
      )}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="chat-scroll min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain"
        >
          {!hasMessages ? (
            <Welcome
              onPick={(p) => document.dispatchEvent(new CustomEvent("insert-snippet", { detail: p }))}
              ready={ready}
            />
          ) : (
            <div className="mx-auto max-w-3xl space-y-7 px-4 py-6 sm:space-y-9 sm:px-6 sm:py-10">
              {start > 0 && (
                <div ref={topRef} className="flex justify-center">
                  <button className="btn-soft rounded-full text-xs" onClick={showEarlier}>
                    <ArrowUp size={13} /> Show {Math.min(PAGE, start)} earlier message{Math.min(PAGE, start) === 1 ? "" : "s"}
                    <span className="text-ink-faint">· {start} hidden</span>
                  </button>
                </div>
              )}
              {conv.messages.slice(start).map((m, j) => {
                const i = start + j;
                const v = versionInfo(conv, i);
                const isLast = i === conv.messages.length - 1;
                const newDay = i === 0 || new Date(conv.messages[i - 1].createdAt).toDateString() !== new Date(m.createdAt).toDateString();
                return (
                  <Fragment key={m.id}>
                    {newDay && (
                      <div className="day-divider" role="separator">
                        <span>{dayLabel(m.createdAt)}</span>
                      </div>
                    )}
                    <MessageItem
                      message={m}
                      convId={conv.id}
                      title={conv.title}
                      after={conv.messages.length - 1 - i}
                      versionKey={v?.key}
                      versionCount={v?.count}
                      versionActive={v?.active}
                      canRegenerate={isLast && m.role === "assistant" && !m.imageRequest && canStart}
                      canRetry={isLast && !!m.error && canStart}
                      canStart={canStart}
                      selecting={selecting}
                      selected={selected.has(m.id)}
                      actions={actions}
                    />
                  </Fragment>
                );
              })}
            </div>
          )}
        </div>

        {hasMessages && !atBottom && (
          <button
            onClick={() => scrollToBottom("smooth")}
            aria-label="Scroll to latest"
            className="glass absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 animate-scale-in items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-ink shadow-[0_10px_30px_-12px_rgba(0,0,0,0.7)] transition hover:text-accent-soft active:scale-95"
          >
            {busy && (
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-accent" />
              </span>
            )}
            <ArrowDown size={14} />
            {busy ? "New reply" : "Latest"}
          </button>
        )}

        {undo && (
          <div role="status" className="glass absolute bottom-3 left-1/2 z-20 flex w-max max-w-[92%] -translate-x-1/2 animate-scale-in items-center gap-3 rounded-full py-1.5 pl-4 pr-1.5 text-sm text-ink shadow-2xl">
            <span>{undo.label}</span>
            <button
              className="btn-soft rounded-full px-3 py-1 text-xs"
              onClick={() => {
                useStore.getState().restoreConversation(undo.snapshot);
                setUndo(null);
              }}
            >
              <Undo2 size={13} /> Undo
            </button>
            <button className="grid h-7 w-7 place-items-center rounded-full text-ink-faint hover:text-ink" aria-label="Dismiss" onClick={() => setUndo(null)}>
              <X size={14} />
            </button>
          </div>
        )}
      </div>

      <Composer
        key={conv.id}
        conversationId={conv.id}
        busy={busy}
        disabled={!ready}
        onSend={send}
        onStop={stop}
        onGenerateImage={generateImage}
        imageWarning={imageWarning}
        chat={conv}
      />
    </div>
  );
}

function Welcome({
  onPick,
  ready,
}: {
  onPick: (prompt: string) => void;
  ready: boolean;
}) {
  return (
    <section className="welcome-stage relative mx-auto flex w-full max-w-3xl flex-col px-5 py-10 sm:px-8 sm:py-16">
      <div className="mb-8 flex items-center gap-2 text-xs font-medium tracking-[0.08em] text-ink-muted">
        <span className="h-1.5 w-1.5 rounded-full bg-accent" /> Your personal AI workspace
      </div>
      <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl border border-accent/25 bg-accent/10 text-accent-soft">
        <Sparkles size={23} strokeWidth={1.5} />
      </div>
      <h1 className="max-w-lg font-display text-4xl font-medium leading-[1.2] tracking-tight text-ink sm:text-5xl">
        A little curiosity.<br /><span className="text-gradient">Endless possibilities.</span>
      </h1>
      <p className="mt-4 max-w-md text-sm leading-relaxed text-ink-muted sm:text-base">
        A space to think, write, and build. Bring your favorite models and make something yours.
      </p>
      {!ready && (
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-bg-panel p-4 sm:p-5">
          <div><p className="text-sm font-medium">Make your first connection</p>
            <p className="mt-1 text-xs text-ink-muted">Connect a provider, then choose a model in the top bar.</p></div>
          <button className="btn-primary text-xs" onClick={() => document.dispatchEvent(new CustomEvent("open-settings"))}>
            <Settings2 size={14} /> Connect a provider
          </button>
        </div>
      )}
      <div className="mb-3 mt-9 flex items-center justify-between">
        <h2 className="text-xs font-medium text-ink-muted">Start with a spark</h2>
        <span className="text-[11px] text-ink-faint">Pick a prompt. Make it yours.</span>
      </div>
      <div className="grid w-full gap-3 sm:grid-cols-2">
        {SUGGESTIONS.map((s) => (
          <button key={s.title} onClick={() => onPick(s.prompt)}
            className="group flex items-start gap-3 rounded-2xl border border-line/70 bg-bg-panel p-4 text-left transition duration-200 hover:border-accent/40 hover:bg-bg-elevated/30">
            <span className={clsx("grid h-9 w-9 shrink-0 place-items-center rounded-xl", TILE[s.tile])}><s.icon size={17} /></span>
            <span className="min-w-0 flex-1 pt-0.5"><span className="block text-sm font-medium text-ink">{s.title}</span>
              <span className="mt-1 block text-xs leading-relaxed text-ink-muted">{s.desc}</span></span>
            <ArrowUpRight size={14} className="mt-1 shrink-0 text-ink-faint transition group-hover:text-accent-soft" />
          </button>
        ))}
      </div>
      <p className="mt-6 text-[11px] text-ink-faint">Your models. Your prompts. Your pace.</p>
    </section>
  );
}
