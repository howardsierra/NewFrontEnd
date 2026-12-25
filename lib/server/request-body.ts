import { gunzipSync } from "node:zlib";
import { MAX_UNPACKED_BYTES, PACKED_HEADER } from "../request-body";

/** Read a JSON body the client may have compressed. Throws if it's invalid or unpacks to too much. */
export async function readJsonBody<T>(request: Request): Promise<T> {
  if (request.headers.get(PACKED_HEADER) !== "gzip") return (await request.json()) as T;
  const raw = gunzipSync(Buffer.from(await request.arrayBuffer()), { maxOutputLength: MAX_UNPACKED_BYTES });
  return JSON.parse(raw.toString("utf8")) as T;
}
