"use client";

import { memo, useEffect, useState } from "react";
import type { ChatMessage } from "@/lib/types";
import { ReplyFileCreator } from "./ReplyFileCreator";
import { splitGeneratedFiles } from "@/lib/generated-files";
import { Markdown } from "./Markdown";
import { formatTokens } from "@/lib/tokens";
import { formatCost } from "@/lib/pricing";
import { formatDuration } from "@/lib/audio";
import { AudioPlayer } from "./AudioPlayer";
import {
  Sparkles,
  Copy,
  Check,
  RotateCcw,
  GitBranch,
  Trash2,
  AlertTriangle,
  FileText,
  ImageIcon,
  Brain,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Pencil,
  Square,
  ListChecks,
  AudioLines,
} from "lucide-react";
import clsx from "clsx";

/** Handlers shared by every message in a chat (kept stable so messages can skip re-rendering). */
export interface MessageActions {
  regenerate: () => void;
  retry: () => void;
  stop: () => void;
  edit: (messageId: string, text: string) => Promise<void>;
  branchToNewChat: (messageId: string, text: string) => Promise<void>;
  deleteFrom: (messageId: string) => void;
  startSelecting: (messageId: string) => void;
  toggleSelected: (messageId: string) => void;
  switchVersion: (key: string, to: number) => void;
}

interface Props {
  message: ChatMessage;
  convId: string;
  title?: string;
  /** Messages after this one (shown on the delete button). */
  after: number;
  versionKey?: string;
  versionCount?: number;
  versionActive?: number;
  canRegenerate: boolean;
  canRetry: boolean;
  /** Provider ready and nothing streaming: edits and regenerations can start. */
  canStart: boolean;
  selecting: boolean;
  selected: boolean;
  actions: MessageActions;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export const MessageItem = memo(function MessageItem(props: Props) {
  const { message, convId, title, after, actions, selecting, selected } = props;
  const [copied, setCopied] = useState(false);
  const [editMode, setEditMode] = useState<null | "version" | "new-chat">(null);
  const [draft, setDraft] = useState(message.content);
  const [editError, setEditError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!message.retryAt || message.retryAt <= Date.now()) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [message.retryAt]);
  const retrySeconds = Math.max(0, Math.ceil(((message.retryAt ?? 0) - now) / 1000));
  const isUser = message.role === "user";

  const copy = () => {
    navigator.clipboard.writeText(message.content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const submitEdit = async () => {
    if (!editMode || submitting) return;
    setSubmitting(true);
    setEditError("");
    try {
      if (editMode === "version") await actions.edit(message.id, draft);
      else await actions.branchToNewChat(message.id, draft);
      setEditMode(null);
    } catch (error) {
      setEditError(error instanceof Error ? error.message : "Couldn't send the edit. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const attachments = message.attachments?.length ? (
    <div className={clsx("flex flex-wrap gap-2", isUser && "justify-end")}>
      {message.attachments.map((a) => (
        <div key={a.id}>
          {a.kind === "image" && a.dataUrl ? (
            <img src={a.dataUrl} alt={a.name} className="max-h-64 rounded-2xl border border-line shadow-lg shadow-black/10" />
          ) : a.kind === "audio" && a.dataUrl ? (
            <div className="rounded-2xl border border-line bg-bg-panel p-2.5">
              <p className="mb-1.5 flex items-center gap-1.5 px-1 text-xs text-ink-muted"><AudioLines size={13} /><span className="max-w-[200px] truncate">{a.name}</span> · {formatDuration(a.duration)}</p>
              <AudioPlayer dataUrl={a.dataUrl} name={a.name} />
            </div>
          ) : (
            <span className="chip">
              {a.kind === "image" ? <ImageIcon size={13} /> : a.kind === "audio" ? <AudioLines size={13} /> : <FileText size={13} />}
              {a.name}
            </span>
          )}
        </div>
      ))}
    </div>
  ) : null;

  const versions =
    props.versionKey !== undefined && props.versionCount ? (
      <VersionSwitcher
        count={props.versionCount}
        active={props.versionActive ?? 0}
        disabled={!props.canStart && !message.error}
        onSwitch={(to) => actions.switchVersion(props.versionKey!, to)}
      />
    ) : null;

  const deleteLabel = after > 0 ? `Delete this and the ${after} message${after > 1 ? "s" : ""} after it` : "Delete";
  const toolbar = (
    <div className={clsx("msg-toolbar", message.streaming && "msg-toolbar-live")}>
      {message.streaming && (
        <ToolbarButton label="Stop" onClick={actions.stop}>
          <Square size={12} className="fill-current" />
        </ToolbarButton>
      )}
      {message.content && !message.streaming && (
        <ToolbarButton label={copied ? "Copied" : "Copy"} onClick={copy}>
          {copied ? <Check size={14} className="text-green-400" /> : <Copy size={14} />}
        </ToolbarButton>
      )}
      {isUser && props.canStart && (
        <ToolbarButton label="Edit (keeps the original as another version)" onClick={() => { setDraft(message.content); setEditError(""); setEditMode("version"); }}>
          <Pencil size={14} />
        </ToolbarButton>
      )}
      {isUser && props.canStart && (
        <ToolbarButton label="Branch into a new chat" onClick={() => { setDraft(message.content); setEditError(""); setEditMode("new-chat"); }}>
          <GitBranch size={14} />
        </ToolbarButton>
      )}
      {props.canRegenerate && !message.error && (
        <ToolbarButton label="Regenerate (keeps this reply as another version)" onClick={actions.regenerate}>
          <RotateCcw size={14} />
        </ToolbarButton>
      )}
      <ToolbarButton label="Select messages" onClick={() => actions.startSelecting(message.id)}>
        <ListChecks size={14} />
      </ToolbarButton>
      <ToolbarButton label={deleteLabel} danger onClick={() => actions.deleteFrom(message.id)}>
        <Trash2 size={14} />
      </ToolbarButton>
    </div>
  );

  const meta = (
    <span className="text-[11px] tabular-nums text-ink-faint" title={new Date(message.createdAt).toLocaleString()}>
      {timeFmt.format(message.createdAt)}
    </span>
  );

  const selectBox = selecting ? (
    <span
      aria-hidden
      className={clsx(
        "mt-1 grid h-5 w-5 shrink-0 place-items-center rounded-full border transition",
        selected ? "border-accent bg-accent text-white" : "border-line bg-bg-panel"
      )}
    >
      {selected && <Check size={12} strokeWidth={3} />}
    </span>
  ) : null;

  const wrap = (children: React.ReactNode, className: string) =>
    selecting ? (
      <div
        role="checkbox"
        aria-checked={selected}
        aria-label={`Select ${isUser ? "your message" : "reply"}`}
        tabIndex={0}
        onClick={() => actions.toggleSelected(message.id)}
        onKeyDown={(e) => {
          if (e.key === " " || e.key === "Enter") {
            e.preventDefault();
            actions.toggleSelected(message.id);
          }
        }}
        className={clsx(
          "msg-row-selectable flex cursor-pointer gap-3 rounded-2xl p-2 -m-2 transition",
          selected ? "bg-accent/[0.08] ring-1 ring-accent/40" : "hover:bg-overlay/[0.03]"
        )}
      >
        {selectBox}
        <div className={clsx("pointer-events-none min-w-0 flex-1", className)}>{children}</div>
      </div>
    ) : (
      <div className={className}>{children}</div>
    );

  // ---- Your message: right-aligned bubble ----
  if (isUser) {
    return wrap(
      <>
        {attachments}
        {editMode ? (
          <div className="w-full max-w-xl rounded-2xl border border-accent/30 bg-bg-panel p-4 shadow-xl shadow-black/10">
            <label className="mb-1 block text-sm font-medium" htmlFor={`edit-${message.id}`}>
              {editMode === "version" ? "Edit message" : "Branch into a new chat"}
            </label>
            <p className="mb-3 text-xs text-ink-muted">
              {editMode === "version"
                ? "Sends your edit and gets a new reply. The original stays as another version you can switch back to."
                : "Copies the chat up to here into a new chat with your edit. This chat stays as it is."}
            </p>
            <textarea id={`edit-${message.id}`} autoFocus className="input min-h-28 resize-y" value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submitEdit();
                if (e.key === "Escape") setEditMode(null);
              }} />
            {editError && <p role="alert" className="mt-2 text-xs text-red-400">{editError}</p>}
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <button className="btn-ghost" onClick={() => setEditMode(null)}>Cancel</button>
              <button className="btn-primary" disabled={submitting || !props.canStart || (!draft.trim() && !message.attachments?.length)} onClick={submitEdit}>
                {editMode === "version" ? <><Pencil size={14} /> Save & send</> : <><GitBranch size={14} /> Branch & send</>}
              </button>
            </div>
          </div>
        ) : message.content && (
          <div className="user-bubble max-w-[88%] overflow-hidden whitespace-pre-wrap break-words px-4 py-2.5 text-[15px] leading-relaxed text-ink sm:max-w-[78%]">
            {message.content}
          </div>
        )}
        {!selecting && !editMode && (
          <div className="flex items-center gap-2">
            {toolbar}
            {versions}
            {meta}
          </div>
        )}
      </>,
      "group flex animate-bubble-in flex-col items-end gap-1.5"
    );
  }

  // ---- Reply: avatar, name, full-width content ----
  return wrap(
    <>
      <div className="msg-avatar">
        <Sparkles size={14} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="font-display font-semibold text-ink">{message.providerLabel || "Assistant"}</span>
          {message.model && <span className="model-chip">{message.model}</span>}
          {message.streaming && <span className="text-[11px] font-medium text-accent-soft">writing…</span>}
        </div>

        {attachments && <div className="mb-2">{attachments}</div>}

        {message.reasoning && <Thinking text={message.reasoning} live={!!message.streaming && !message.content} />}

        {message.content && (
          <div className="reply-body">
            <Markdown content={message.content} origin={{ conversationId: convId, messageId: message.id, title }} createdAt={message.createdAt} pending={message.streaming} fileRevision={message.fileRevision} />
            {message.streaming && <span className="stream-caret" aria-hidden />}
          </div>
        )}
        {message.error && (
          <div role="alert" aria-label="Request error" className="mt-2 rounded-2xl border border-red-500/25 bg-red-500/[0.07] px-3.5 py-3 text-sm">
            <div className="flex items-start gap-2 text-ink">
              <AlertTriangle size={16} className="mt-0.5 shrink-0 text-red-400" />
              <span>{message.error}</span>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {props.canRetry && <button className="btn-soft text-xs" disabled={retrySeconds > 0} onClick={actions.retry}><RotateCcw size={13} />{retrySeconds > 0 ? `Retry in ${retrySeconds}s` : "Retry"}</button>}
              {(message.errorCode === "authentication" || message.errorCode === "quota") && (
                <button className="btn-ghost text-xs" onClick={() => document.dispatchEvent(new CustomEvent("open-settings"))}>Providers & keys</button>
              )}
              {message.content && <span className="text-xs text-ink-muted">Partial reply kept. Retrying requests a new answer.</span>}
            </div>
          </div>
        )}
        {!message.content && !message.error && message.streaming && !message.reasoning && (
          <div className="thinking-dots flex items-center gap-1 py-2"><span /><span /><span /></div>
        )}

        {message.fileNotice && <p role="status" className="mt-2 text-xs text-ink-muted">{message.fileNotice}</p>}
        {!message.streaming && !message.error && message.content && !splitGeneratedFiles(message.content).some((part) => part.kind === "file") && <ReplyFileCreator content={message.content} origin={{ conversationId: convId, messageId: message.id, title }} createdAt={message.createdAt} />}

        {!selecting && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {versions}
            {toolbar}
            <span className="flex items-center gap-2">
              {meta}
              {message.usage && (
                <span className="font-mono text-[11px] text-ink-faint" title={`Prompt ${message.usage.input} · Completion ${message.usage.output} tokens`}>
                  ↑{formatTokens(message.usage.input)} ↓{formatTokens(message.usage.output)}
                </span>
              )}
              {typeof message.cost === "number" && (
                <span className="font-mono text-[11px] text-green-400/70" title="Estimated cost">{formatCost(message.cost)}</span>
              )}
            </span>
          </div>
        )}
      </div>
    </>,
    "group flex animate-fade-in gap-3"
  );
});

/** ‹ 2 / 3 › — switch between versions created by edits and regenerations. */
function VersionSwitcher({ count, active, disabled, onSwitch }: { count: number; active: number; disabled: boolean; onSwitch: (to: number) => void }) {
  return (
    <div className="version-switcher" role="group" aria-label="Versions">
      <button type="button" aria-label="Previous version" disabled={disabled || active === 0} onClick={() => onSwitch(active - 1)}>
        <ChevronLeft size={14} />
      </button>
      <span className="tabular-nums" aria-live="polite">{active + 1} / {count}</span>
      <button type="button" aria-label="Next version" disabled={disabled || active === count - 1} onClick={() => onSwitch(active + 1)}>
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

/** Collapsible reasoning ("thinking") from models that stream it. */
function Thinking({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  // Open while the model is still thinking; collapse once the answer starts,
  // unless the user has toggled it themselves.
  const isOpen = open ?? live;
  return (
    <div className="mb-3 overflow-hidden rounded-2xl border border-line/70 bg-overlay/[0.025]">
      <button
        type="button"
        onClick={() => setOpen(!isOpen)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-ink-muted hover:text-ink"
        aria-expanded={isOpen}
      >
        <Brain size={14} className={clsx("text-accent-soft", live && "animate-pulse")} />
        <span className="font-medium">{live ? "Thinking…" : "Thought process"}</span>
        <ChevronDown size={14} className={clsx("ml-auto transition-transform", isOpen && "rotate-180")} />
      </button>
      {isOpen && (
        <div className="max-h-72 overflow-y-auto border-t border-line/60 px-3 py-2 text-[13px] leading-relaxed text-ink-muted">
          <div className="whitespace-pre-wrap break-words">{text}</div>
        </div>
      )}
    </div>
  );
}

function ToolbarButton({
  label,
  onClick,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className={clsx(
        "grid h-8 w-8 place-items-center rounded-full text-ink-faint transition hover:bg-overlay/[0.08] hover:text-ink active:scale-90",
        danger && "hover:!text-red-400"
      )}
    >
      {children}
    </button>
  );
}
