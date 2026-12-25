// Audio attachments.
//
// Models accept MP3 (and WAV), not M4A or MP4, and uploads must stay under
// Vercel's request limit. So every recording is decoded in the browser, mixed
// to mono, and re-encoded as a small MP3. For a video only the sound is used.

import type { Attachment } from "./types";

const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "mp4", "m4b", "mpga", "wav", "aac", "ogg", "oga", "opus", "flac", "weba", "webm", "mov", "m4v"]);
const MAX_SOURCE_BYTES = 150 * 1024 * 1024;
/** Decoding holds the whole recording in memory, so phones need a ceiling. */
const MAX_SECONDS = 60 * 60;
/** Up to this long, keep higher quality (matters for music). */
const HIGH_QUALITY_SECONDS = 5 * 60;
/** Most audio one message can carry; longer recordings must be transcribed. */
export const MAX_SENT_AUDIO_BYTES = 3_400_000;

export function isAudio(file: { name: string; type: string }): boolean {
  if (file.type.startsWith("audio/") || file.type.startsWith("video/")) return true;
  return AUDIO_EXTENSIONS.has(file.name.toLowerCase().split(".").pop() ?? "");
}

export function formatDuration(seconds = 0): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(s % 60).padStart(2, "0")}`;
}

/** Length from the file's header, so an overlong recording is refused before it's decoded. */
function probeDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const el = document.createElement("audio");
    const done = (v: number | null) => {
      clearTimeout(timer);
      el.removeAttribute("src");
      URL.revokeObjectURL(url);
      resolve(v);
    };
    const timer = setTimeout(() => done(null), 4000);
    el.preload = "metadata";
    el.onloadedmetadata = () => done(Number.isFinite(el.duration) ? el.duration : null);
    el.onerror = () => done(null);
    el.src = url;
  });
}

async function decode(file: File, rate: number): Promise<AudioBuffer> {
  // Decoding in a context with the target rate also resamples. Some older
  // browsers only allow 44.1 kHz.
  for (const r of [rate, 44100]) {
    let ctx: OfflineAudioContext;
    try {
      ctx = new OfflineAudioContext(1, 1, r);
    } catch {
      continue;
    }
    return ctx.decodeAudioData(await file.arrayBuffer());
  }
  throw new Error("unsupported");
}

function bytesToDataUrl(bytes: Uint8Array, mime: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([bytes], { type: mime }));
  });
}

export function dataUrlBytes(dataUrl: string): Uint8Array {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const minutesError = (name: string) => new Error(`${name} is longer than ${MAX_SECONDS / 60} minutes. Split it into shorter recordings.`);

/** Turn a recording (or the sound of a video) into a compact MP3. */
export async function prepareAudio(file: File): Promise<Pick<Attachment, "kind" | "mime" | "size" | "dataUrl" | "duration">> {
  if (file.size > MAX_SOURCE_BYTES) throw new Error(`${file.name} is too large (max 150 MB for audio and video).`);
  const probed = await probeDuration(file);
  if (probed && probed > MAX_SECONDS) throw minutesError(file.name);

  let audio: AudioBuffer;
  try {
    audio = await decode(file, probed !== null && probed <= HIGH_QUALITY_SECONDS ? 24000 : 16000);
  } catch {
    throw new Error(`${file.name} has no sound this browser can read. Convert it to MP3 and try again.`);
  }
  if (audio.duration > MAX_SECONDS) throw minutesError(file.name);
  if (!audio.length) throw new Error(`${file.name} contains no sound.`);

  const { Mp3Encoder } = await import("@breezystack/lamejs");
  const rate = audio.sampleRate;
  const encoder = new Mp3Encoder(1, rate, rate === 16000 ? 32 : 64);
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  const chunks: Uint8Array[] = [];
  const BLOCK = 1152 * 40;
  let lastPause = performance.now();
  for (let start = 0; start < audio.length; start += BLOCK) {
    const pcm = new Int16Array(Math.min(BLOCK, audio.length - start));
    for (let i = 0; i < pcm.length; i++) {
      let v = 0;
      for (const c of channels) v += c[start + i];
      v = Math.max(-1, Math.min(1, v / channels.length));
      pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    const out = encoder.encodeBuffer(pcm);
    if (out.length) chunks.push(new Uint8Array(out));
    if (performance.now() - lastPause > 40) {
      // Let the page breathe while a long recording is converted.
      await new Promise((r) => setTimeout(r, 0));
      lastPause = performance.now();
    }
  }
  const tail = encoder.flush();
  if (tail.length) chunks.push(new Uint8Array(tail));

  const size = chunks.reduce((n, c) => n + c.length, 0);
  const mp3 = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    mp3.set(c, at);
    at += c.length;
  }
  return { kind: "audio", mime: "audio/mpeg", size, duration: audio.duration, dataUrl: await bytesToDataUrl(mp3, "audio/mpeg") };
}

const V1_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const V2_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** Split an MP3 at frame boundaries into pieces of at most `maxBytes`, each playable alone. */
export function splitMp3(mp3: Uint8Array, maxBytes: number): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let partStart = 0;
  let pos = 0;
  while (pos + 4 <= mp3.length) {
    if (mp3[pos] !== 0xff || (mp3[pos + 1] & 0xe0) !== 0xe0) {
      pos++;
      continue;
    }
    const version = (mp3[pos + 1] >> 3) & 3; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
    const kbps = (version === 3 ? V1_KBPS : V2_KBPS)[mp3[pos + 2] >> 4];
    const rate = [44100, 48000, 32000][(mp3[pos + 2] >> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    if (!kbps || !rate) {
      pos++;
      continue;
    }
    const length = Math.floor(((version === 3 ? 144 : 72) * kbps * 1000) / rate) + ((mp3[pos + 2] >> 1) & 1);
    if (pos + length - partStart > maxBytes && pos > partStart) {
      parts.push(mp3.subarray(partStart, pos));
      partStart = pos;
    }
    pos += length;
  }
  if (partStart < mp3.length) parts.push(mp3.subarray(partStart));
  return parts;
}
