import { gunzipSync, gzipSync } from "fflate";

export async function gzip(data: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "undefined") return gzipSync(data);
  const out = new Response(new Blob([data]).stream().pipeThrough(new CompressionStream("gzip")));
  return new Uint8Array(await out.arrayBuffer());
}

// Older phone browsers lack DecompressionStream; fall back to a JS gunzip.
export async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") return gunzipSync(data);
  const out = new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip")));
  return new Uint8Array(await out.arrayBuffer());
}
