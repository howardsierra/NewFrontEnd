import { gzip } from "./gzip";

/** Vercel rejects serverless request bodies over 4.5 MB, measured as sent. */
export const MAX_REQUEST_BYTES = 4_300_000;
/** Largest request once unpacked; the server enforces it too. */
export const MAX_UNPACKED_BYTES = 30_000_000;
/** Marks a compressed body. (Content-Encoding could be acted on by proxies in between.) */
export const PACKED_HEADER = "X-Flux-Encoding";
const PACK_ABOVE = 1_000_000;

/** Prepare a JSON body, compressing large ones: text shrinks about 3–5×. */
export async function packBody(json: Uint8Array): Promise<{ body: Uint8Array; headers: Record<string, string> }> {
  if (json.byteLength <= PACK_ABOVE) return { body: json, headers: { "Content-Type": "application/json" } };
  return { body: await gzip(json), headers: { "Content-Type": "application/octet-stream", [PACKED_HEADER]: "gzip" } };
}
