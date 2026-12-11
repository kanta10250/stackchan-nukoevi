import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { childEnvironment } from "./child-command";
import { speechAudio, speechLimits } from "./audio-format";

// Ogg framing (RFC 3533 §6): 27 fixed header bytes, then one lacing byte per
// segment. A 255-byte segment continues the same packet into the next segment.
const oggFixedHeaderBytes = 27;
const oggSegmentCountOffset = 26;
const oggContinuedSegmentBytes = 255;
const maximumPacketGroupBytes = 128 * 1024;
const wavChunkHeaderBytes = 8;

function concatUint8Arrays(chunks: Uint8Array[]) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function hasAsciiPrefix(value: Uint8Array, prefix: string) {
  if (value.byteLength < prefix.length) return false;
  for (let index = 0; index < prefix.length; index++) {
    if (value[index] !== prefix.charCodeAt(index)) return false;
  }
  return true;
}

export function oggOpusPackets(ogg: Uint8Array) {
  const packets: Uint8Array[] = [];
  let offset = 0;
  let current: Uint8Array[] = [];

  while (offset + oggFixedHeaderBytes <= ogg.byteLength) {
    if (String.fromCharCode(...ogg.slice(offset, offset + 4)) !== "OggS") {
      throw new Error(`invalid ogg capture pattern at ${offset}`);
    }

    const segmentCount = ogg[offset + oggSegmentCountOffset];
    const segmentTableOffset = offset + oggFixedHeaderBytes;
    const payloadOffset = segmentTableOffset + segmentCount;
    if (payloadOffset > ogg.byteLength) {
      throw new Error("truncated ogg segment table");
    }

    const segmentSizes = ogg.slice(segmentTableOffset, payloadOffset);
    const payloadSize = segmentSizes.reduce((sum, value) => sum + value, 0);
    const pageEnd = payloadOffset + payloadSize;
    if (pageEnd > ogg.byteLength) {
      throw new Error("truncated ogg payload");
    }

    let cursor = payloadOffset;
    for (const size of segmentSizes) {
      current.push(ogg.slice(cursor, cursor + size));
      cursor += size;
      if (size < oggContinuedSegmentBytes) {
        const packet = concatUint8Arrays(current);
        current = [];
        if (!hasAsciiPrefix(packet, "OpusHead") && !hasAsciiPrefix(packet, "OpusTags")) {
          packets.push(packet);
        }
      }
    }

    offset = pageEnd;
  }

  if (offset !== ogg.byteLength || current.length) throw new Error("Truncated Ogg audio packet");
  return packets;
}

export function wavPcm(audio: Uint8Array) {
  const wav = Buffer.from(audio);
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE")
    throw new Error("Expected PCM WAV audio");
  let validFormat = false, pcm: Uint8Array | undefined;
  for (let offset = 12; offset + wavChunkHeaderBytes <= wav.length;) {
    const name = wav.toString("ascii", offset, offset + 4), size = wav.readUInt32LE(offset + 4);
    const data = offset + wavChunkHeaderBytes;
    if (data + size > wav.length) throw new Error("Truncated WAV audio");
    if (name === "fmt ") validFormat = size >= 16 && wav.readUInt16LE(data) === 1 &&
      wav.readUInt16LE(data + 2) === speechAudio.channels && wav.readUInt32LE(data + 4) === speechAudio.sampleRateHz &&
      wav.readUInt16LE(data + 14) === speechAudio.pcmBitsPerSample;
    if (name === "data") pcm = wav.subarray(data, data + size);
    offset = data + size + (size % 2);
  }
  if (!validFormat || !pcm?.byteLength || pcm.byteLength % 2)
    throw new Error("Expected mono 16 kHz 16-bit PCM WAV audio");
  return pcm;
}

// One encoder retains Opus state across sentence boundaries. Only complete
// Ogg pages reach the existing packet parser, including continued packets.
export async function* encodePcmStream(source: (signal: AbortSignal) => AsyncIterable<Uint8Array>,
  externalSignal: AbortSignal, timeoutMs = speechLimits.encoderTimeoutMs): AsyncGenerator<Uint8Array> {
  externalSignal.throwIfAborted();
  const controller = new AbortController();
  const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0",
    "-f", "s16le", "-ar", String(speechAudio.sampleRateHz), "-ac", String(speechAudio.channels),
    "-i", "pipe:0", "-c:a", "libopus", "-application", "voip", "-b:a", String(speechAudio.opusBitRateBps),
    "-frame_duration", String(speechAudio.opusFrameMs), "-page_duration", String(speechAudio.opusFrameMs * 1000),
    "-flush_packets", "1", "-f", "opus", "pipe:1"],
  { env: childEnvironment(), stdio: ["pipe", "pipe", "ignore"], detached: true });
  let failure: Error | undefined;
  const stop = (error: Error) => {
    failure ??= error;
    controller.abort();
    // A completed encoder no longer owns its PID/process group.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (caught) { if ((caught as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
    }
  };
  const exited = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => { stop(new Error("Opus encoder could not start")); resolve(null); });
  });
  const cancel = () => stop(new Error("Speech encoding cancelled"));
  externalSignal.addEventListener("abort", cancel, { once: true });
  if (externalSignal.aborted) cancel();
  const timer = setTimeout(() => stop(new Error("Speech encoding timed out")), timeoutMs);
  const input = pipeline(Readable.from(source(controller.signal)), child.stdin)
    .catch((error) => stop(error instanceof Error ? error : new Error("Speech PCM source failed")));
  let buffer = Buffer.alloc(0), group: Uint8Array[] = [], groupSize = 0, received = 0;
  try {
    for await (const raw of child.stdout) {
      received += raw.length;
      if (received > speechLimits.encodedBytes) throw new Error("Encoded speech exceeded its byte limit");
      buffer = Buffer.concat([buffer, raw]);
      while (buffer.length >= oggFixedHeaderBytes) {
        if (buffer.toString("ascii", 0, 4) !== "OggS") throw new Error("Invalid streaming Ogg audio");
        const count = buffer[oggSegmentCountOffset], header = oggFixedHeaderBytes + count;
        if (buffer.length < header) break;
        let end = header;
        for (let index = oggFixedHeaderBytes; index < header; index++) end += buffer[index];
        if (buffer.length < end) break;
        group.push(buffer.subarray(0, end)); groupSize += end;
        if (groupSize > maximumPacketGroupBytes) throw new Error("Streaming Opus packet exceeded its byte limit");
        const complete = count === 0 || buffer[header - 1] < oggContinuedSegmentBytes;
        buffer = buffer.subarray(end);
        if (complete) {
          const packets = oggOpusPackets(concatUint8Arrays(group));
          group = []; groupSize = 0;
          for (const packet of packets) {
            if (externalSignal.aborted) throw new Error("Speech encoding cancelled");
            yield packet;
          }
        }
      }
    }
    await input;
    const status = await exited;
    if (failure) throw failure;
    if (status !== 0) throw new Error("Opus encoder failed");
    if (buffer.length || group.length) throw new Error("Truncated streaming Opus audio");
  } finally {
    clearTimeout(timer);
    externalSignal.removeEventListener("abort", cancel);
    stop(new Error("Speech encoder closed"));
    await input;
    await exited;
  }
}
