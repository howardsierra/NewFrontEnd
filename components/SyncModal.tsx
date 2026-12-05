"use client";

import { useEffect, useState } from "react";
import { useStore } from "@/lib/store";
import {
  deleteRemoteVault,
  disableSync,
  syncNow,
  useSyncStatus,
  vaultFingerprint,
} from "@/lib/sync/engine";
import { SignInForm } from "./SignIn";
import {
  X,
  Cloud,
  CloudOff,
  RefreshCw,
  AlertTriangle,
  Loader2,
  Trash2,
  LogOut,
} from "lucide-react";
import clsx from "clsx";

export function timeAgo(t?: number): string {
  if (!t) return "never";
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
}

export function SyncModal({ onClose }: { onClose: () => void }) {
  const status = useSyncStatus();
  const enabled = status.phase !== "off";

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-4 backdrop-blur-sm sm:p-8">
      <div className="card w-full max-w-lg animate-fade-in shadow-2xl">
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <div className="flex items-center gap-2">
            <Cloud size={18} className="text-accent-soft" />
            <h2 className="text-base font-semibold">{enabled ? "Your account" : "Sign in"}</h2>
          </div>
          <button className="btn-ghost px-2" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="p-5">{enabled ? <Enabled onClose={onClose} /> : <Setup onClose={onClose} />}</div>
      </div>
    </div>
  );
}

function Setup({ onClose }: { onClose: () => void }) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-muted">
        Sign in with your password to keep chats, images, providers and keys, personas,
        prompts, and presets the same on every device.
      </p>
      <SignInForm onSignedIn={onClose} />
    </div>
  );
}

function Enabled({ onClose }: { onClose: () => void }) {
  const status = useSyncStatus();
  const conversations = useStore((s) => s.conversations);
  const providers = useStore((s) => s.providers);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, tick] = useState(0);

  // Keep the "synced 2m ago" label fresh.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, []);

  const syncing = status.phase === "syncing";
  const chatCount = conversations.filter((c) => c.messages.length > 0).length;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 rounded-xl border border-line bg-bg-subtle/60 p-4">
        <span
          className={clsx(
            "grid h-10 w-10 shrink-0 place-items-center rounded-full",
            status.phase === "error" ? "bg-red-500/15 text-red-300" : "bg-accent/15 text-accent-soft"
          )}
        >
          {status.phase === "error" ? (
            <CloudOff size={19} />
          ) : (
            <Cloud size={19} className={clsx(syncing && "animate-pulse")} />
          )}
        </span>
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-medium text-ink">
            {syncing
              ? "Syncing…"
              : status.phase === "error"
                ? "Sync paused"
                : "Signed in · syncing automatically"}
          </p>
          <p className="text-xs text-ink-faint">
            Last synced {timeAgo(status.lastSync)} · {chatCount} chats · {providers.length} providers
          </p>
        </div>
        <button
          className="btn-soft text-sm"
          disabled={syncing}
          onClick={() => syncNow({ recover: true })}
        >
          <RefreshCw size={15} className={clsx(syncing && "animate-spin")} />
          Sync now
        </button>
      </div>

      {status.phase === "error" && status.error && <ErrorBox message={status.error} />}

      <div className="rounded-xl border border-line bg-bg-subtle/60 px-4 py-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-ink">In your vault</span>
          <span className="font-mono text-ink-faint" title="Same on every device signed in with this password">
            Vault {vaultFingerprint(status.vault)}
          </span>
        </div>
        <p className="mt-1 text-ink-muted">
          {status.remote
            ? `${status.remote.chats} chats · ${status.remote.images} images · ${status.remote.providers} providers · ${status.remote.personas} personas · ${status.remote.snippets} prompts · ${status.remote.presets} presets`
            : "Tap Sync now to check."}
        </p>
        <p className="mt-1 text-[11px] text-ink-faint">
          Every device signed in with the same password shows the same code.
        </p>
      </div>

      <p className="text-xs text-ink-muted">
        Changes sync automatically a few seconds after you make them, and whenever
        you come back to this tab. To add another device, open Flux.AI there and
        sign in with the same password.
      </p>

      <div className="h-px bg-line" />

      <div className="space-y-2">
        <button
          className="btn-ghost w-full justify-start text-sm"
          onClick={() => {
            disableSync();
            onClose();
          }}
        >
          <LogOut size={15} />
          Sign out of this device
          <span className="ml-auto text-[11px] text-ink-faint">keeps local data</span>
        </button>

        {!confirmDelete ? (
          <button
            className="btn-ghost w-full justify-start text-sm text-red-300 hover:text-red-200"
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 size={15} />
            Delete synced data from the server
          </button>
        ) : (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200/90">
            <p>
              This permanently removes the encrypted copy from the server and turns
              sync off here. Data on each device stays, but other devices will stop
              syncing. Continue?
            </p>
            <div className="mt-2.5 flex gap-2">
              <button
                className="btn-soft text-xs text-red-200"
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  setError(null);
                  try {
                    await deleteRemoteVault();
                  } catch (e: any) {
                    setError(e?.message || "Couldn't delete server data.");
                  } finally {
                    setDeleting(false);
                    setConfirmDelete(false);
                  }
                }}
              >
                {deleting ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                Delete it
              </button>
              <button className="btn-ghost text-xs" onClick={() => setConfirmDelete(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {error && <ErrorBox message={error} />}
      </div>
    </div>
  );
}

function ErrorBox({ message }: { message: string }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
      <AlertTriangle size={15} className="mt-0.5 shrink-0" />
      <span>{message}</span>
    </div>
  );
}
