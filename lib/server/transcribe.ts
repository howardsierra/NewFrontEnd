import { PROVIDER_META } from "../providers";
import type { ProviderKind } from "../types";

export interface TranscribeRequest {
  kind: ProviderKind;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  model: string;
  /** MP3 bytes, base64. */
  audio: string;
}

const PROMPT =
  "Transcribe this recording word for word, in the language spoken. Start a new line when the speaker changes. Reply with the transcript only. If there is no speech, reply with nothing.";

export function buildTranscribeCall(req: TranscribeRequest): { url: string; init: { method: "POST"; headers: Record<string, string>; body: string | FormData } } {
  if (req.kind === "gemini") {
    return {
      url: `${PROVIDER_META.gemini.baseUrl}/models/${encodeURIComponent(req.model)}:generateContent?key=${encodeURIComponent(req.apiKey)}`,
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ inlineData: { mimeType: "audio/mp3", data: req.audio } }, { text: PROMPT }] }] }),
      },
    };
  }
  const base = req.kind === "custom" ? (req.baseUrl ?? "").trim().replace(/\/+$/, "") : PROVIDER_META[req.kind].baseUrl;
  if (!base || req.kind === "anthropic") throw new Error("This provider can't transcribe audio.");
  const headers: Record<string, string> = { Authorization: `Bearer ${req.apiKey}`, ...req.headers };
  if (req.kind === "openrouter") {
    return {
      url: `${base}/chat/completions`,
      init: {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: req.model,
          messages: [{ role: "user", content: [{ type: "text", text: PROMPT }, { type: "input_audio", input_audio: { data: req.audio, format: "mp3" } }] }],
        }),
      },
    };
  }
  const form = new FormData();
  form.append("file", new Blob([Buffer.from(req.audio, "base64")], { type: "audio/mpeg" }), "audio.mp3");
  form.append("model", req.model);
  return { url: `${base}/audio/transcriptions`, init: { method: "POST", headers, body: form } };
}

export function transcriptFrom(data: any): string {
  if (typeof data?.text === "string") return data.text;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  const parts = data?.candidates?.[0]?.content?.parts;
  return Array.isArray(parts) ? parts.filter((p: any) => !p.thought).map((p: any) => p.text ?? "").join("") : "";
}

/** True if the provider ran out of room, so the transcript is missing its end. */
export function wasCutOff(data: any): boolean {
  return data?.choices?.[0]?.finish_reason === "length" || data?.candidates?.[0]?.finishReason === "MAX_TOKENS";
}
