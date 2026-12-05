"use client";

import { useEffect, useState } from "react";
import { useStore } from "@/lib/store";
import { FORMAT_LABELS, ImportError, parseChatImport } from "@/lib/import-chat";
import { AlertTriangle, Check, Upload, X } from "lucide-react";
import clsx from "clsx";

/** Largest file we'll read; full ChatGPT/Claude exports can be big. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;

const ACCEPT = ".json,.jsonl,.md,.markdown,.txt,application/json,text/markdown,text/plain";

type Notice = { kind: "ok" | "error"; text: string };

export function ImportChatButton({ onImported }: { onImported?: () => void }) {
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    if (notice?.kind !== "ok") return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const importFiles = async (files: File[]) => {
    let added = 0;
    let skipped = 0;
    const formats = new Set<string>();
    const errors: string[] = [];
    for (const file of files) {
      try {
        if (file.size > MAX_FILE_BYTES) throw new ImportError("It's larger than 50 MB.");
        const state = useStore.getState();
        const active = state.conversations.find((c) => c.id === state.activeId);
        const provider = active?.providerId ?? state.providers.find((p) => p.enabled)?.id ?? null;
        const result = parseChatImport(await file.text(), {
          providerId: provider,
          model: active?.model ?? state.providers.find((p) => p.id === provider)?.defaultModel ?? null,
          existingIds: new Set(state.conversations.map((c) => c.id)),
        });
        added += state.importConversations(result.conversations);
        skipped += result.skipped;
        formats.add(FORMAT_LABELS[result.format]);
      } catch (e) {
        const reason = e instanceof ImportError ? e.message : "It couldn't be read.";
        errors.push(`${file.name}: ${reason}`);
      }
    }

    if (added) onImported?.();
    if (errors.length && !added) {
      setNotice({ kind: "error", text: errors.join(" ") });
    } else if (added) {
      const extra = [
        skipped ? `${skipped} empty or already-imported skipped` : "",
        errors.length ? `${errors.length} file${errors.length > 1 ? "s" : ""} failed: ${errors.join(" ")}` : "",
      ].filter(Boolean);
      setNotice({
        kind: errors.length ? "error" : "ok",
        text: `Imported ${added} chat${added > 1 ? "s" : ""} from ${[...formats].join(", ")}.${extra.length ? ` ${extra.join(". ")}.` : ""}`,
      });
    } else {
      setNotice({ kind: "error", text: skipped ? "Those chats are already here, or had no messages." : "No chats were found." });
    }
  };

  // Created on demand so the page doesn't carry another hidden file input.
  const pickFiles = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = ACCEPT;
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      if (files.length) void importFiles(files);
    };
    input.click();
  };

  return (
    <>
      <button
        className="btn-soft shrink-0 px-3"
        onClick={pickFiles}
        title="Import chats (Flux.AI, ChatGPT, Claude, SillyTavern)"
        aria-label="Import chat"
      >
        <Upload size={16} />
      </button>
      {notice && (
        <div
          role="status"
          className={clsx(
            "absolute inset-x-3 top-full z-10 mt-2 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs shadow-xl backdrop-blur",
            notice.kind === "ok"
              ? "border-green-500/30 bg-green-500/15 text-green-100"
              : "border-red-500/30 bg-red-500/15 text-red-200"
          )}
        >
          {notice.kind === "ok" ? <Check size={14} className="mt-0.5 shrink-0" /> : <AlertTriangle size={14} className="mt-0.5 shrink-0" />}
          <span className="flex-1">{notice.text}</span>
          <button onClick={() => setNotice(null)} aria-label="Dismiss" className="opacity-70 hover:opacity-100">
            <X size={13} />
          </button>
        </div>
      )}
    </>
  );
}
