import { expect, test } from "bun:test";
import { encodePcmStream, oggOpusPackets, wavPcm } from "../opus-stream";
import { voicevoxTextChunks } from "../voicevox";

function wave() {
  const wav = Buffer.alloc(44 + 16000);
  wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(16000, 40);
  return wav;
}

test("phrase splitting preserves every character, names, numbers and bounded work", () => {
  for (const text of ["こんにちは。雨晴はうの声です！", "はい、よなろうです。", "！数字は3,000です。", "短い文。".repeat(12), "あ".repeat(100)])
    expect(voicevoxTextChunks(text).join("")).toBe(text);
  expect(voicevoxTextChunks("こんにちは。よなろうです。")).toHaveLength(2);
  expect(voicevoxTextChunks("はい、よなろうです。")).toHaveLength(1);
  expect(voicevoxTextChunks("あ".repeat(100))).toHaveLength(1);
});

test("rejects unsupported and truncated WAV before passing PCM to the encoder", () => {
  expect(wavPcm(wave()).byteLength).toBe(16000);
  const stereo = wave(); stereo.writeUInt16LE(2, 22);
  expect(() => wavPcm(stereo)).toThrow("mono");
  expect(() => wavPcm(wave().subarray(0, 100))).toThrow("Truncated");
});

test("rejects truncated Ogg pages, trailing bytes and unterminated packets", () => {
  // One Ogg page with a single two-byte audio packet (RFC 3533 framing).
  const page = Buffer.alloc(30);
  page.write("OggS"); page[26] = 1; page[27] = 2; page[28] = 1; page[29] = 2;
  expect(oggOpusPackets(page)).toEqual([new Uint8Array([1, 2])]);
  expect(() => oggOpusPackets(page.subarray(0, 29))).toThrow("truncated");
  expect(() => oggOpusPackets(Buffer.concat([page, Buffer.of(0)]))).toThrow("Truncated");
  const continued = Buffer.alloc(27 + 1 + 255);
  continued.write("OggS"); continued[26] = 1; continued[27] = 255;
  expect(() => oggOpusPackets(continued)).toThrow("Truncated");
});

test("produces real Opus before the next phrase exists and keeps one encoder", async () => {
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  const abort = new AbortController();
  const source = async function* (signal: AbortSignal) {
    yield wavPcm(wave());
    await Promise.race([next, new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]);
    if (!signal.aborted) yield wavPcm(wave());
  };
  const stream = encodePcmStream(source, abort.signal, 3000);
  const packets: Uint8Array[] = [];
  try {
    const first = await stream.next();
    expect(first.done).toBe(false);
    expect(first.value!.byteLength).toBeGreaterThan(0);
    packets.push(first.value!);
    release();
    for await (const packet of stream) packets.push(packet);
    expect(packets.length).toBeGreaterThan(10);
    expect(packets.every((packet) => packet.byteLength < 4096)).toBe(true);
  } finally { release(); abort.abort(); await stream.return(undefined); }
});

test("cancelling stops an encoder while its next PCM source is waiting", async () => {
  const abort = new AbortController();
  let sourceStopped = false;
  const source = async function* (signal: AbortSignal) {
    try {
      yield wavPcm(wave());
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    } finally { sourceStopped = true; }
  };
  const stream = encodePcmStream(source, abort.signal, 3000);
  try {
    expect((await stream.next()).done).toBe(false);
    abort.abort();
    try { while (!(await stream.next()).done) {} } catch (error) { expect(String(error)).toContain("cancelled"); }
    expect(sourceStopped).toBe(true);
  } finally { abort.abort(); await stream.return(undefined); }
});
