import { nanoid } from "nanoid";
import { dataUrlBytes, splitMp3 } from "./audio";
import type { Transcriber } from "./hearing";
import type { Attachment } from "./types";

/** About 10 minutes of speech per request, well inside request and provider limits. */
const PIECE_BYTES = 2_400_000;

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Turn an audio attachment into a text attachment holding its transcript. */
export async function transcribeAttachment(
  audio: Attachment,
  { provider, model }: Transcriber,
  signal: AbortSignal,
  onProgress: (done: number, total: number) => void
): Promise<Attachment> {
  if (!audio.dataUrl) throw new Error("This recording hasn't loaded yet.");
  const pieces = splitMp3(dataUrlBytes(audio.dataUrl), PIECE_BYTES);
  const texts: string[] = [];
  for (let i = 0; i < pieces.length; i++) {
    onProgress(i, pieces.length);
    const res = await fetch("/api/transcribe", {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: provider.kind,
        apiKey: provider.apiKey,
        baseUrl: provider.baseUrl,
        headers: provider.headers,
        model,
        audio: base64(pieces[i]),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Transcription failed (${res.status}).`);
    if (data.text?.trim()) texts.push(data.text.trim());
  }
  const text = texts.join("\n\n");
  if (!text) throw new Error(`No speech was found in ${audio.name}.`);
  return { id: nanoid(), name: `${audio.name.replace(/\.[^.]+$/, "")} transcript.txt`, mime: "text/plain", size: new TextEncoder().encode(text).byteLength, kind: "text", text };
}
