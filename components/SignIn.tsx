"use client";

import { useState } from "react";
import { enableSync, probeVault } from "@/lib/sync/engine";
import { normalizePassphrase } from "@/lib/sync/crypto";
import { AlertTriangle, Eye, EyeOff, Loader2, Lock, LogIn, UserPlus } from "lucide-react";

const MIN_NEW_LENGTH = 8;
const LOCAL_ONLY_KEY = "flux-local-only";

/** True if the person chose to use this device without signing in. */
export function isLocalOnly(): boolean {
  try {
    return localStorage.getItem(LOCAL_ONLY_KEY) === "1";
  } catch {
    return false;
  }
}

export function setLocalOnly(on: boolean) {
  try {
    if (on) localStorage.setItem(LOCAL_ONLY_KEY, "1");
    else localStorage.removeItem(LOCAL_ONLY_KEY);
  } catch {}
}

/**
 * Sign in with the site password. The password itself never leaves the
 * browser: it's turned into an encryption key and a vault id, and everything
 * synced is encrypted with that key.
 */
export function SignInForm({ onSignedIn }: { onSignedIn?: () => void }) {
  const [pass, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set when no account uses this password yet.
  const [pending, setPending] = useState<Awaited<ReturnType<typeof probeVault>>["keys"] | null>(null);

  const finish = async (keys: Parameters<typeof enableSync>[0]) => {
    await enableSync(keys);
    setLocalOnly(false);
    onSignedIn?.();
  };

  const signIn = async () => {
    setError(null);
    setBusy(true);
    try {
      const { keys, exists } = await probeVault(pass);
      if (exists) await finish(keys);
      else setPending(keys);
    } catch (e: any) {
      setError(e?.message || "Couldn't sign in. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    if (!pending) return;
    setError(null);
    setBusy(true);
    try {
      await finish(pending);
    } catch (e: any) {
      setError(e?.message || "Couldn't create your account.");
    } finally {
      setBusy(false);
    }
  };

  if (pending) {
    const tooShort = normalizePassphrase(pass).length < MIN_NEW_LENGTH;
    const matches = normalizePassphrase(confirm) === normalizePassphrase(pass);
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-line bg-bg-subtle/60 p-4 text-sm">
          <p className="font-medium text-ink">No account uses this password yet.</p>
          <p className="mt-1 text-ink-muted">
            Signing in for the first time? Type the password again to create your account.
            If you already signed in on another device, go back — the password must match
            exactly.
          </p>
        </div>
        {tooShort ? (
          <p className="text-xs text-amber-300">
            Use at least {MIN_NEW_LENGTH} characters for a new password.
          </p>
        ) : (
          <input
            type={show ? "text" : "password"}
            value={confirm}
            autoFocus
            onChange={(e) => setConfirm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matches && !busy) create();
            }}
            placeholder="Type the password again"
            autoComplete="new-password"
            className="input"
          />
        )}
        <p className="text-[11px] text-ink-faint">
          Your password can&apos;t be reset — it&apos;s the key that unlocks your data.
          Keep it in a password manager.
        </p>
        {error && <ErrorBox message={error} />}
        <div className="flex flex-wrap gap-2">
          <button
            className="btn-primary text-sm"
            disabled={busy || tooShort || !matches}
            onClick={create}
          >
            {busy ? <Loader2 size={15} className="animate-spin" /> : <UserPlus size={15} />}
            Create account
          </button>
          <button
            className="btn-soft text-sm"
            disabled={busy}
            onClick={() => {
              setPending(null);
              setConfirm("");
              setError(null);
            }}
          >
            Back
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (pass.trim() && !busy) signIn();
      }}
    >
      <div className="relative">
        <input
          type={show ? "text" : "password"}
          value={pass}
          autoFocus
          onChange={(e) => {
            setPass(e.target.value);
            setError(null);
          }}
          placeholder="Password"
          autoComplete="current-password"
          className="input pr-10"
        />
        <button
          type="button"
          className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink"
          onClick={() => setShow((v) => !v)}
          aria-label={show ? "Hide password" : "Show password"}
        >
          {show ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </div>
      {error && <ErrorBox message={error} />}
      <button type="submit" className="btn-primary w-full text-sm" disabled={!pass.trim() || busy}>
        {busy ? (
          <>
            <Loader2 size={15} className="animate-spin" /> Signing in…
          </>
        ) : (
          <>
            <LogIn size={15} /> Sign in
          </>
        )}
      </button>
      <p className="flex items-start gap-1.5 text-[11px] text-ink-faint">
        <Lock size={12} className="mt-0.5 shrink-0" />
        Your chats, keys and settings are encrypted with this password before they leave
        your device, and stay in sync on every device you sign in on.
      </p>
    </form>
  );
}

/** Full-screen sign-in shown on a device that isn't signed in yet. */
export function SignInScreen({ onDone }: { onDone: () => void }) {
  return (
    <div className="grid min-h-dvh place-items-center overflow-y-auto p-4">
      <div className="card w-full max-w-sm animate-fade-in p-6 shadow-2xl">
        <div className="mb-5 text-center">
          <div className="font-display text-2xl font-bold tracking-tight text-gradient">Flux.AI</div>
          <p className="mt-1 text-sm text-ink-muted">Sign in to pick up where you left off.</p>
        </div>
        <SignInForm onSignedIn={onDone} />
        <button
          className="mt-5 w-full text-center text-xs text-ink-faint hover:text-ink"
          onClick={() => {
            setLocalOnly(true);
            onDone();
          }}
        >
          Use this device without signing in
        </button>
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
