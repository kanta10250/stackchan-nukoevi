import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import mqtt from "mqtt";
import { z } from "zod";

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}
async function until(check: () => boolean | Promise<boolean>, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("Condition timed out");
    await Bun.sleep(10);
  }
}
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

for (const mode of ["off", "stackchan-api", "open-jtalk"] as const) test(`relay isolates STT, cancellation and output (TTS=${mode})`, async () => {
  const withTts = mode !== "off";
  const provider = mode === "open-jtalk" ? "open-jtalk" : "stackchan-api";
  const firstText = mode === "open-jtalk" ? "こんにちは。今日は音声を確認します。" : "first";
  const directory = mkdtempSync(join(tmpdir(), "stackchan-relay-test-"));
  let transcript = firstText;
  let sttCount = 0;
  let slowSynthesis = false;
  let slowFinished = false;
  let releaseSlow: (() => void) | undefined;
  let delayUpgrade = false;
  let upgradePending = false;
  let releaseUpgrade: (() => void) | undefined;
  const wav = Buffer.alloc(44 + 3200);
  wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(3200, 40);
  const tts = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/audio") return new Response(wav);
    if (url.searchParams.get("text") === "slow") { slowSynthesis = true; await new Promise<void>((resolve) => { releaseSlow = resolve; }); slowFinished = true; }
    return Response.json({ mp3DownloadUrl: `http://127.0.0.1:${tts.port}/audio` });
  } });
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0,
    async fetch(req, server) {
      if (delayUpgrade) {
        delayUpgrade = false;
        upgradePending = true;
        await new Promise<void>((resolve) => { releaseUpgrade = resolve; });
      }
      return server.upgrade(req) ? undefined : new Response("not found", { status: 404 });
    },
    websocket: { message(ws, raw) {
      const input = JSON.parse(String(raw));
      if (input.type === "hello") {
        ws.send("null");
        ws.send(JSON.stringify({ type: "stt", text: { invalid: true } }));
        ws.send(JSON.stringify({ type: "stt", text: "あ".repeat(8001) })); // byte limit, not character count
        ws.send(JSON.stringify({ type: "hello", session_id: "fake-stt-session" }));
        ws.send(JSON.stringify({ type: "mcp", payload: { id: 99, method: "tools/call", params: { name: "self.camera.take_photo" } } }));
      }
      if (input.type === "listen" && input.state === "stop") {
        sttCount++;
        const message = JSON.stringify({ type: "stt", text: transcript });
        ws.send(message);
        ws.send(message); // duplicate STT notification from the same upstream
      }
    } },
  });
  const httpPort = await freePort();
  const mqttPort = await freePort();
  const deviceToken = "d".repeat(40), adminToken = "a".repeat(40);
  const requests = join(directory, "requests.jsonl");
  const wrapper = join(directory, "fake-codex");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(import.meta.dir, "fake-codex-server.ts"))} ${shellQuote(requests)}\n`);
  chmodSync(wrapper, 0o700);
  const statePath = join(directory, "upstream.json");
  writeFileSync(statePath, JSON.stringify({ stackchan: { url: `ws://127.0.0.1:${upstream.port}`, token: "cloud-fixture", version: 1 } }));
  const preload = mode === "open-jtalk" ? ["--preload", join(import.meta.dir, "mock-open-jtalk.ts")] : [];
  const relay = Bun.spawn([process.execPath, ...preload, "server.ts"], {
    cwd: join(import.meta.dir, ".."), stdout: "ignore", stderr: "pipe",
    env: { ...process.env, STACKCHAN_AGENT_TRANSPORT: "codex", STACKCHAN_CHANNEL_HOST: "127.0.0.1",
      STACKCHAN_CHANNEL_PORT: String(httpPort), STACKCHAN_PUBLIC_HOST: "127.0.0.1",
      NUKOEVI_MQTT_BROKER_HOST: "127.0.0.1", NUKOEVI_MQTT_PORT: String(mqttPort),
      NUKOEVI_MQTT_URL: `mqtt://127.0.0.1:${mqttPort}`, STACKCHAN_DEVICE_IP: "127.0.0.1",
      STACKCHAN_DEVICE_TOKEN: deviceToken, STACKCHAN_ADMIN_TOKEN: adminToken,
      STACKCHAN_RELAY_STATE_PATH: statePath, STACKCHAN_CODEX_STATE_DIR: join(directory, "conversation"),
      STACKCHAN_CODEX_BIN: wrapper, STACKCHAN_IRODORI_TTS_ENABLED: withTts ? "1" : "0",
      STACKCHAN_IRODORI_TTS_URL: `http://127.0.0.1:${tts.port}/synthesis`,
      STACKCHAN_IRODORI_TTS_PROVIDER: provider, STACKCHAN_IRODORI_TTS_AUDIO_TRANSPORT: "websocket",
      STACKCHAN_AUDIO_MQTT_FALLBACK: "0", STACKCHAN_FAST_PROVISIONAL_MQTT_FALLBACK: "0",
      STACKCHAN_REPLY_TIMEOUT_MS: "1500", STACKCHAN_FAST_PROVISIONAL_REPLY: "0",
      STACKCHAN_LOG_CONTENT: "0" },
  });
  const stderr = new Response(relay.stderr).text();
  const messages: Record<string, unknown>[] = [];
  let device: WebSocket | undefined;
  let audio: WebSocket | undefined;
  let otherAudio: WebSocket | undefined;
  let otherAudioMessages = 0;
  const isReply = (m: Record<string, unknown>) => m.state === "sentence_start" || m.type === "audio.start";
  let client: mqtt.MqttClient | undefined;
  const calls = () => {
    try { return readFileSync(requests, "utf8").trim().split("\n").map((line) => JSON.parse(line)); }
    catch { return []; }
  };
  try {
    const url = `http://127.0.0.1:${httpPort}`;
    await until(async () => {
      try { return (await fetch(`${url}/health`, { headers: { Authorization: `Bearer ${adminToken}` } })).ok; }
      catch { return false; }
    });
    expect((await fetch(`${url}/health`)).status).toBe(401);
    expect((await fetch(`${url}/health`, { headers: { Authorization: `Bearer ${deviceToken}` } })).status).toBe(401);
    device = new WebSocket(`ws://127.0.0.1:${httpPort}/xiaozhi`, { headers: {
      Authorization: `Bearer ${deviceToken}`, "Device-Id": "44:1b:f6:e2:83:d8",
    } });
    device.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      messages.push(message);
      if (message.type === "hello") {
        device!.send(JSON.stringify({ type: "mcp", payload: { id: 1, result: {} } }));
        device!.send(JSON.stringify({ type: "mcp", payload: { id: 2, result: {} } }));
      }
    });
    await new Promise<void>((resolve, reject) => {
      device!.addEventListener("open", () => resolve(), { once: true });
      device!.addEventListener("error", () => reject(new Error("Device connect failed")), { once: true });
    });
    if (withTts) {
      audio = new WebSocket(`ws://127.0.0.1:${httpPort}/audio`, { headers: {
        Authorization: `Bearer ${deviceToken}`, "Device-Id": "441BF6E283D8",
      } });
      audio.addEventListener("message", (event) => {
        if (typeof event.data === "string") messages.push(JSON.parse(event.data));
      });
      await new Promise<void>((resolve, reject) => {
        audio!.addEventListener("open", () => resolve(), { once: true });
        audio!.addEventListener("error", () => reject(new Error("Audio connect failed")), { once: true });
      });
      otherAudio = new WebSocket(`ws://127.0.0.1:${httpPort}/audio`, { headers: {
        Authorization: `Bearer ${deviceToken}`, "Device-Id": "441BF6E283D9",
      } });
      otherAudio.addEventListener("message", () => otherAudioMessages++);
      await new Promise<void>((resolve, reject) => {
        otherAudio!.addEventListener("open", () => resolve(), { once: true });
        otherAudio!.addEventListener("error", () => reject(new Error("Other audio connect failed")), { once: true });
      });
    }
    client = mqtt.connect(`mqtt://127.0.0.1:${mqttPort}`, { username: "stackchan-device", password: deviceToken, reconnectPeriod: 0 });
    await new Promise<void>((resolve, reject) => { client!.once("connect", () => resolve()); client!.once("error", reject); });
    device.send(JSON.stringify({ type: "hello" }));
    await until(() => messages.some((m) => m.type === "hello"));
    device.send(JSON.stringify({ type: "listen", state: "start" }));
    device.send(JSON.stringify({ type: "listen", state: "stop" }));
    await until(() => messages.some((m) => isReply(m) && m.text === firstText));
    if (mode === "open-jtalk") {
      await until(() => messages.some((m) => m.type === "audio.stop"));
      // The device closes its audio socket at stop: one reply must use one stream.
      expect(messages.filter((m) => m.type === "audio.start").map((m) => m.text)).toEqual([firstText]);
      expect(messages.filter((m) => m.type === "audio.stop")).toHaveLength(1);
    }
    const health = z.object({ audio: z.object({ provider: z.string(),
      last: z.record(z.string(), z.unknown()).optional() }).passthrough() }).passthrough()
      .parse(await (await fetch(`${url}/health`, { headers: { Authorization: `Bearer ${adminToken}` } })).json());
    expect(health.audio.provider).toBe(provider);
    expect(health.audio.last ?? {}).not.toHaveProperty("text");
    expect(JSON.stringify(health)).not.toContain(deviceToken);
    expect(JSON.stringify(health)).not.toContain(adminToken);
    await client.publishAsync("nukoevi/input/text", JSON.stringify({ id: "different-device-id", type: "input.text", source: "stackchan", text: firstText }), { qos: 1 });
    // Device role must not be able to forge the relay's assistant output.
    client.publish("nukoevi/output/text", JSON.stringify({ text: "forged" }), { qos: 0 });
    await Bun.sleep(50);
    expect(calls().filter((c) => c.method === "turn/start")).toHaveLength(1);
    // Cancel A while the speech upstream is still connecting. Its rejected send
    // must not produce an error sentence during B.
    delayUpgrade = true;
    device.send(JSON.stringify({ type: "listen", state: "start" }));
    await until(() => upgradePending);
    transcript = "hang";
    device.send(JSON.stringify({ type: "listen", state: "start" }));
    device.send(JSON.stringify({ type: "listen", state: "stop" }));
    await until(() => calls().filter((c) => c.method === "turn/start").length === 2);
    releaseUpgrade?.();
    transcript = "B";
    device.send(JSON.stringify({ type: "listen", state: "start" }));
    device.send(JSON.stringify({ type: "listen", state: "stop" }));
    await until(() => messages.some((m) => isReply(m) && m.text === "B"));
    await Bun.sleep(1700); // beyond A's timeout and all delayed closes
    expect(calls().filter((c) => c.method === "turn/start")).toHaveLength(3);
    expect(calls().filter((c) => c.method === "turn/interrupt")).toHaveLength(1);
    expect(messages.filter(isReply).map((m) => m.text)).toEqual([firstText, "B"]);
    expect(messages.filter((m) => m.type === "stt").map((m) => m.text)).toEqual([firstText, "hang", "B"]);
    expect(sttCount).toBe(3);
    expect(device.readyState).toBe(WebSocket.OPEN);
    expect(messages.some((m) => (m.payload as { method?: string } | undefined)?.method === "tools/call")).toBe(false);
    if (withTts) {
      transcript = "slow";
      device.send(JSON.stringify({ type: "listen", state: "start" }));
      device.send(JSON.stringify({ type: "listen", state: "stop" }));
      await until(() => slowSynthesis);
      transcript = "C";
      device.send(JSON.stringify({ type: "listen", state: "start" }));
      device.send(JSON.stringify({ type: "listen", state: "stop" }));
      await until(() => messages.some((m) => isReply(m) && m.text === "C"));
      expect(messages.filter(isReply).map((m) => m.text)).toEqual([firstText, "B", "C"]);
      expect(slowFinished).toBe(false);
      expect(otherAudioMessages).toBe(0);
    }
  } finally {
    device?.close(); audio?.close(); otherAudio?.close(); client?.end(true);
    relay.kill("SIGTERM");
    await relay.exited;
    releaseSlow?.();
    releaseUpgrade?.();
    upstream.stop(true); tts.stop(true);
    const diagnostics = await stderr;
    rmSync(directory, { recursive: true, force: true });
    if (relay.exitCode && relay.exitCode !== 143) throw new Error(`Relay exited: ${diagnostics}`);
  }
}, 15000);
