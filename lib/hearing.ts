import type { ModelInfo, ProviderConfig, ProviderKind } from "./types";

export type AudioSupport = "yes" | "no" | "unknown";

const NOT_CHAT = /(image|tts|embedding|live|veo|imagen|lyria|robotics|computer-use)/i;

/** Whether a model can listen to audio. OpenRouter reports it; otherwise go by family. */
export function audioSupport(kind: ProviderKind, model: string | null | undefined, cached?: ModelInfo[]): AudioSupport {
  if (!model) return "unknown";
  const info = cached?.find((m) => m.id === model);
  if (typeof info?.audio === "boolean") return info.audio ? "yes" : "no";
  if (kind === "anthropic" || /claude/i.test(model)) return "no";
  if (/gemini/i.test(model) && !NOT_CHAT.test(model)) return "yes";
  if (/(gpt-audio|gpt-4o(-mini)?-audio|voxtral)/i.test(model)) return "yes";
  return kind === "openai" || kind === "gemini" ? "no" : "unknown";
}

export interface Transcriber {
  provider: ProviderConfig;
  model: string;
}

function modelFor(p: ProviderConfig, current: string | null, cached?: ModelInfo[]): string | null {
  if (p.kind === "openai") return "gpt-4o-mini-transcribe";
  if (p.kind === "custom") return /groq\.com/i.test(p.baseUrl ?? "") ? "whisper-large-v3-turbo" : null;
  if (p.kind !== "gemini" && p.kind !== "openrouter") return null;
  if (current && audioSupport(p.kind, current, cached) === "yes") return current;
  const flash = (cached ?? [])
    .map((m) => m.id)
    .filter((id) => /gemini-[\d.]+-flash$/.test(id) && audioSupport(p.kind, id, cached) === "yes")
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  return flash ?? (p.kind === "gemini" ? "gemini-flash-latest" : "google/gemini-2.5-flash");
}

/** Who can turn speech into text: the chat's own provider if it can, else another connected one. */
export function pickTranscriber(
  providers: ProviderConfig[],
  chat: { providerId: string | null; model: string | null },
  modelCache: Record<string, ModelInfo[]>
): Transcriber | null {
  const rank = { openai: 0, gemini: 1, openrouter: 2, custom: 3, anthropic: 4 };
  const ordered = providers
    .filter((p) => p.enabled && p.apiKey)
    .sort((a, b) => Number(b.id === chat.providerId) - Number(a.id === chat.providerId) || rank[a.kind] - rank[b.kind]);
  for (const provider of ordered) {
    const model = modelFor(provider, provider.id === chat.providerId ? chat.model : null, modelCache[provider.id]);
    if (model) return { provider, model };
  }
  return null;
}
