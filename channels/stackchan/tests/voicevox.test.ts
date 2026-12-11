import { afterEach, expect, test } from "bun:test";
import { synthesizeVoicevox } from "../voicevox";
import { TurnCoordinator } from "../turn-coordinator";

const servers: ReturnType<typeof Bun.serve>[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const server of servers.splice(0)) await server.stop(true);
});
const stalledResponse = () => new Promise<Response>((resolve) => releases.push(() => resolve(new Response("released"))));
function fixture(handle?: (request: Request) => Response | Promise<Response>) {
  const calls: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
  const wav = Buffer.alloc(46);
  wav.write("RIFF", 0); wav.writeUInt32LE(38, 4); wav.write("WAVE", 8);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    calls.push({ url: request.url, method: request.method, headers: new Headers(request.headers), body: await request.text() });
    if (handle) return handle(request);
    return new URL(request.url).pathname === "/audio_query"
      ? Response.json({ accent_phrases: [], speedScale: 1, outputSamplingRate: 24000, outputStereo: true })
      : new Response(wav);
  } });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, calls };
}

test("synthesizes Hau locally as mono 16 kHz WAV without forwarding control secrets", async () => {
  const { url, calls } = fixture();
  const text = "こんにちは。よなろうです。&speaker=999";
  const audio = await synthesizeVoicevox(text, { url });
  expect(Buffer.from(audio).toString("ascii", 0, 4)).toBe("RIFF");
  expect(calls).toHaveLength(2);
  expect(new URL(calls[0].url).searchParams.get("text")).toBe(text);
  for (const call of calls) {
    expect(call.method).toBe("POST");
    expect(new URL(call.url).searchParams.get("speaker")).toBe("10");
    expect(call.headers.has("authorization")).toBe(false);
  }
  expect(new URL(calls[1].url).pathname).toBe("/cancellable_synthesis");
  expect(JSON.parse(calls[1].body)).toMatchObject({ outputSamplingRate: 16000, outputStereo: false });
});

test("rejects invalid input and non-loopback configuration before contacting an engine", async () => {
  const { url, calls } = fixture();
  for (const text of [" ", "a\0b", "あ".repeat(8001)]) await expect(synthesizeVoicevox(text, { url })).rejects.toThrow("bytes");
  for (const address of ["https://example.com", "http://192.168.0.35:50021", url + "/path", url + "?token=private"])
    await expect(synthesizeVoicevox("test", { url: address })).rejects.toThrow("loopback");
  expect(calls).toHaveLength(0);
});

test("rejects redirects, malformed queries and oversized responses without echoing text", async () => {
  for (const response of [new Response("private body", { status: 500 }),
    new Response("", { status: 302, headers: { Location: "http://example.com/private" } }),
    Response.json({ accent_phrases: "invalid" }), new Response("x".repeat(2 * 1024 * 1024 + 1))]) {
    const { url, calls } = fixture(() => response);
    let error: unknown;
    try { await synthesizeVoicevox("private utterance", { url }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain("private");
    expect(calls).toHaveLength(1);
  }
});

test("bounds both stalled headers and response bodies with one deadline", async () => {
  let active = true;
  const body = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([1])); releases.push(() => { if (active) controller.close(); }); },
    cancel() { active = false; },
  }));
  for (const response of [undefined, body]) {
    const { url } = fixture(() => response ?? stalledResponse());
    await expect(synthesizeVoicevox("test", { url, timeoutMs: 100 })).rejects.toThrow("timed out");
  }
});

test("rejects malformed or oversized WAV output", async () => {
  for (const wav of [Buffer.from("invalid wave"), Buffer.alloc(16 * 1024 * 1024 + 1)]) {
    const { url } = fixture((request) => new URL(request.url).pathname === "/audio_query"
      ? Response.json({ accent_phrases: [], speedScale: 1, outputSamplingRate: 24000, outputStereo: false })
      : new Response(wav));
    await expect(synthesizeVoicevox("test", { url })).rejects.toThrow(/WAV|byte limit/);
  }
});

test("cancels a closed or superseded turn without cancelling its replacement", async () => {
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const { url } = fixture(() => { entered(); return stalledResponse(); });
  const turns = new TurnCoordinator();
  const identity = { deviceId: "441bf6e283d8", sessionId: "s", connectionId: "c" };
  const old = turns.begin(identity);
  const response = synthesizeVoicevox("test", { url, signal: turns.outputSignal(old) }).catch((error: Error) => error);
  await waiting;
  const next = turns.begin(identity);
  expect(String(await response)).toContain("cancelled");
  expect(turns.outputSignal(old).aborted).toBe(true);
  expect(turns.outputSignal(next).aborted).toBe(false);
  turns.cancelConnection("c");
  expect(turns.outputSignal(next).aborted).toBe(true);
  turns.close();
});
