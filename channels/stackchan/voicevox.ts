import { z } from "zod";
import { speechAudio, speechLimits } from "./audio-format";

export const voicevoxCredit = "VOICEVOX:雨晴はう";
export type VoicevoxOptions = { url?: string; timeoutMs?: number; signal?: AbortSignal };
const hauSpeakerId = 10; // 雨晴はう / ノーマル, verified against the pinned engine's /speakers.
const queryMaxBytes = 2 * 1024 * 1024;
const wavHeaderMinBytes = 44;
const maximumTimeoutMs = 2 * 60 * 1000;
// These latency heuristics only change chunking. Preserve every character and
// fall back to whole-reply synthesis for long sentences or too many requests.
const minimumChunkChars = 4;
const maximumChunkChars = 48;
const maximumChunks = 8;
const querySchema = z.object({
  accent_phrases: z.array(z.record(z.string(), z.unknown())).max(4096),
  speedScale: z.number().finite().positive(), outputSamplingRate: z.number().int().positive(),
  outputStereo: z.boolean(),
}).passthrough();

export function voicevoxTextChunks(text: string) {
  // Keep words and numbers intact. Very short acknowledgements stay with the
  // next phrase; oversized phrases use the existing whole-reply path.
  const parts = text.match(/[^。！？!?、]*[。！？!?、]+|[^。！？!?、]+$/gu) ?? [text];
  const chunks: string[] = [];
  let pending = "";
  for (const part of parts) {
    pending += part;
    if (pending.trim().length >= minimumChunkChars) {
      chunks.push(pending);
      pending = "";
    }
  }
  if (pending) {
    if (chunks.length) chunks[chunks.length - 1] += pending;
    else chunks.push(pending);
  }
  return chunks.length > maximumChunks || chunks.some((chunk) => chunk.length > maximumChunkChars) ? [text] : chunks;
}

class VoicevoxError extends Error {}
async function readBounded(response: Response, limit: number) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new VoicevoxError(`VOICEVOX returned HTTP ${response.status}`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new VoicevoxError("VOICEVOX returned no body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new VoicevoxError("VOICEVOX response exceeded its byte limit");
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally { await reader.cancel(); }
}

// Pinned engine 0.26.2: https://github.com/VOICEVOX/voicevox_engine/tree/0.26.2
// Voice terms: https://amehau.com/rules/amehare-hau-rule
export async function synthesizeVoicevox(text: string, options: VoicevoxOptions = {}): Promise<Uint8Array> {
  if (!text.trim() || text.includes("\0") || Buffer.byteLength(text) > speechLimits.textBytes)
    throw new Error("VOICEVOX text must be 1–24000 bytes without NUL");
  const origin = new URL(options.url ?? "http://127.0.0.1:50021");
  if (origin.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(origin.hostname) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash)
    throw new Error("VOICEVOX must use a literal loopback HTTP origin");
  const timeout = options.timeoutMs ?? speechLimits.encoderTimeoutMs;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > maximumTimeoutMs) throw new Error("Invalid VOICEVOX timeout");
  const deadline = AbortSignal.timeout(timeout);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  try {
    signal.throwIfAborted();
    const url = new URL("/audio_query", origin);
    url.searchParams.set("speaker", String(hauSpeakerId));
    url.searchParams.set("text", text);
    const raw = await readBounded(await fetch(url, { method: "POST", redirect: "error", signal }), queryMaxBytes);
    const query = querySchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
    // Match the existing device audio encoder; never follow an engine-supplied URL.
    const synthesisUrl = new URL("/cancellable_synthesis", origin);
    synthesisUrl.searchParams.set("speaker", String(hauSpeakerId));
    const audio = await readBounded(await fetch(synthesisUrl, {
      method: "POST", redirect: "error", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...query, outputSamplingRate: speechAudio.sampleRateHz, outputStereo: false }),
    }), speechLimits.pcmBytes);
    if (audio.length <= wavHeaderMinBytes || audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE")
      throw new VoicevoxError("VOICEVOX returned invalid WAV audio");
    signal.throwIfAborted();
    return new Uint8Array(audio);
  } catch (error) {
    if (options.signal?.aborted) throw new VoicevoxError("VOICEVOX request cancelled");
    if (deadline.aborted) throw new VoicevoxError("VOICEVOX request timed out");
    if (error instanceof VoicevoxError) throw error;
    // Fetch/JSON errors can contain query text or response bodies.
    throw new VoicevoxError("VOICEVOX request failed or returned an invalid response");
  }
}
