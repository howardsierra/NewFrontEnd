import { NextRequest, NextResponse } from "next/server";
import { providerFailure } from "@/lib/request-errors";
import { buildTranscribeCall, transcriptFrom, TranscribeRequest, wasCutOff } from "@/lib/server/transcribe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  let call;
  try {
    const req = (await request.json()) as TranscribeRequest;
    if (!req?.audio || !req.model || !req.apiKey) return NextResponse.json({ error: "Missing audio, model, or API key." }, { status: 400 });
    call = buildTranscribeCall(req);
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Invalid request body." }, { status: 400 });
  }
  try {
    const upstream = await fetch(call.url, { ...call.init, signal: request.signal });
    const raw = await upstream.text();
    if (!upstream.ok) {
      return NextResponse.json(providerFailure(upstream.status, raw.slice(0, 2000), upstream.headers.get("retry-after")), { status: upstream.status });
    }
    const data = JSON.parse(raw);
    if (wasCutOff(data)) return NextResponse.json({ error: "The transcript was cut off. Split the recording into shorter parts and try again." }, { status: 502 });
    return NextResponse.json({ text: transcriptFrom(data) });
  } catch {
    return NextResponse.json({ error: "Could not reach the transcription provider. Try again.", errorCode: "network" }, { status: 502 });
  }
}
