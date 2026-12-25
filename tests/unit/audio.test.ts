import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { splitMp3, isAudio, formatDuration } from "../../lib/audio";
import { audioSupport, pickTranscriber } from "../../lib/hearing";
import { buildUpstreamCall } from "../../lib/server/upstream";
import { buildTranscribeCall, transcriptFrom, wasCutOff } from "../../lib/server/transcribe";
import { MAX_UNPACKED_BYTES, packBody } from "../../lib/request-body";
import { readJsonBody } from "../../lib/server/request-body";
import { DEFAULT_PARAMS, type ProviderConfig, type ProviderKind } from "../../lib/types";

const provider = (kind: ProviderKind, extra: Partial<ProviderConfig> = {}): ProviderConfig => ({ id: kind, kind, label: kind, apiKey: "k", enabled: true, ...extra });

test("splitting an MP3 cuts at frame starts and loses nothing", () => {
  const mp3 = new Uint8Array(fs.readFileSync("tests/fixtures/tone.mp3"));
  const parts = splitMp3(mp3, 3000);
  assert.ok(parts.length > 3);
  assert.deepEqual(Buffer.concat(parts), Buffer.from(mp3));
  for (const p of parts) assert.ok(p.length <= 3000);
  for (const p of parts.slice(1)) assert.ok(p[0] === 0xff && (p[1] & 0xe0) === 0xe0);
  assert.equal(splitMp3(mp3, 1e9).length, 1);
});
test("recognizes audio and formats lengths", () => {
  for (const name of ["a.mp3", "b.M4A", "c.mp4"]) assert.ok(isAudio({ name, type: "" }));
  assert.ok(!isAudio({ name: "notes.txt", type: "text/plain" }));
  assert.equal(formatDuration(65), "1:05");
  assert.equal(formatDuration(3725), "1:02:05");
});
test("knows which models can listen, trusting OpenRouter's own data first", () => {
  assert.equal(audioSupport("anthropic", "claude-opus-5-5"), "no");
  assert.equal(audioSupport("gemini", "gemini-2.5-flash"), "yes");
  assert.equal(audioSupport("openai", "gpt-5"), "no");
  assert.equal(audioSupport("openai", "gpt-audio"), "yes");
  assert.equal(audioSupport("custom", "mystery"), "unknown");
  assert.equal(audioSupport("openrouter", "x/y", [{ id: "x/y", audio: true }]), "yes");
  assert.equal(audioSupport("openrouter", "google/gemini-z", [{ id: "google/gemini-z", audio: false }]), "no");
});
test("picks a provider that can transcribe, preferring the chat's own", () => {
  const all = [provider("anthropic"), provider("gemini"), provider("openai")];
  assert.equal(pickTranscriber(all, { providerId: "anthropic", model: "claude" }, {})?.provider.kind, "openai");
  assert.deepEqual(pickTranscriber(all, { providerId: "gemini", model: "gemini-2.5-pro" }, {})?.model, "gemini-2.5-pro");
  assert.equal(pickTranscriber([provider("gemini")], { providerId: null, model: null }, { gemini: [{ id: "gemini-2.5-flash" }, { id: "gemini-3-flash" }, { id: "gemini-3-flash-image" }] })?.model, "gemini-3-flash");
  assert.equal(pickTranscriber([provider("anthropic"), provider("custom"), provider("openai", { enabled: false })], { providerId: null, model: null }, {}), null);
});
test("audio reaches each provider in its own format", () => {
  const req = (kind: ProviderKind) => JSON.parse(buildUpstreamCall({ kind, apiKey: "k", model: "m", params: DEFAULT_PARAMS, messages: [{ role: "user", content: "What's this?", audio: ["data:audio/mpeg;base64,QUJD"] }] }).body);
  assert.deepEqual(req("openrouter").messages[0].content[1], { type: "input_audio", input_audio: { data: "QUJD", format: "mp3" } });
  assert.deepEqual(req("gemini").contents[0].parts[0], { inlineData: { mimeType: "audio/mp3", data: "QUJD" } });
});
test("transcription requests and replies for each provider", () => {
  const base = { apiKey: "k", model: "m", audio: "QUJD" };
  const openai = buildTranscribeCall({ kind: "openai", ...base });
  assert.match(openai.url, /\/audio\/transcriptions$/);
  assert.equal((openai.init.body as FormData).get("model"), "m");
  assert.match(buildTranscribeCall({ kind: "gemini", ...base }).url, /:generateContent/);
  assert.match(buildTranscribeCall({ kind: "openrouter", ...base }).init.body as string, /input_audio/);
  assert.throws(() => buildTranscribeCall({ kind: "anthropic", ...base }));
  assert.equal(transcriptFrom({ text: "a" }), "a");
  assert.equal(transcriptFrom({ choices: [{ message: { content: "b" } }] }), "b");
  assert.equal(transcriptFrom({ candidates: [{ content: { parts: [{ text: "x", thought: true }, { text: "c" }] } }] }), "c");
  assert.ok(wasCutOff({ candidates: [{ finishReason: "MAX_TOKENS" }] }));
});
test("large requests are compressed and unpack to the same thing; small ones stay plain", async () => {
  const send = async (json: string) => {
    const { body, headers } = await packBody(new TextEncoder().encode(json));
    return { body, read: () => readJsonBody(new Request("http://x", { method: "POST", body, headers })) };
  };
  const big = { text: "The quick brown fox é🌿 ".repeat(400_000) };
  const packed = await send(JSON.stringify(big));
  assert.ok(packed.body.length < 1_000_000);
  assert.deepEqual(await packed.read(), big);
  assert.deepEqual(await (await send('{"a":1}')).read(), { a: 1 });
  // A small body that unpacks to something enormous is refused.
  await assert.rejects((await send(JSON.stringify("a".repeat(MAX_UNPACKED_BYTES + 10)))).read());
  // Random data doesn't shrink; it must still round-trip.
  const noise = { n: randomBytes(1_200_000).toString("base64") };
  assert.deepEqual(await (await send(JSON.stringify(noise))).read(), noise);
});
