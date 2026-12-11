import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import mqtt from "mqtt";
import { z } from "zod";
import { DevelopmentJobs } from "../development-jobs";
import { createDevelopmentHandler } from "../development-http";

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

for (const mode of ["off", "stackchan-api", "open-jtalk", "voicevox"] as const) test(`relay isolates STT, cancellation and output (TTS=${mode})`, async () => {
  const withTts = mode !== "off";
  const provider = mode === "open-jtalk" ? "open-jtalk" : mode === "voicevox" ? "voicevox" : "stackchan-api";
  const firstText = ["open-jtalk", "voicevox"].includes(mode) ? "こんにちは。今日は音声を確認します。" : "first";
  const directory = mkdtempSync(join(tmpdir(), "stackchan-relay-test-"));
  let transcript = firstText;
  let sttCount = 0;
  let slowSynthesis = false;
  let voicevoxQueries = 0, voicevoxSyntheses = 0;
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
    if (mode === "voicevox") {
      if (url.pathname === "/audio_query") {
        voicevoxQueries++;
        return Response.json({ accent_phrases: [], speedScale: 1, outputSamplingRate: 24000,
          outputStereo: false, kana: url.searchParams.get("text") });
      }
      if (url.pathname === "/cancellable_synthesis") {
        voicevoxSyntheses++;
        const query = await req.json() as { kana: string; outputSamplingRate: number; outputStereo: boolean };
        expect(query).toMatchObject({ outputSamplingRate: 16000, outputStereo: false });
        if (query.kana === "tts-failure") return new Response("private engine diagnostics", { status: 500 });
        if (query.kana === "slow" && !slowSynthesis) {
          slowSynthesis = true;
          await new Promise<void>((resolve) => { releaseSlow = resolve; });
          slowFinished = true;
        }
        return new Response(wav);
      }
      return new Response("not found", { status: 404 });
    }
    if (url.pathname === "/audio") return new Response(wav);
    if (url.searchParams.get("text") === "slow") { slowSynthesis = true; await new Promise<void>((resolve) => { releaseSlow = resolve; }); slowFinished = true; }
    return Response.json({ mp3DownloadUrl: `http://127.0.0.1:${tts.port}/audio` });
  } });
  let upstreamSession = 0;
  const upstream = Bun.serve<{ session: string }>({ hostname: "127.0.0.1", port: 0,
    async fetch(req, server) {
      if (new URL(req.url).pathname === "/ota/") {
        for (const name of ["authorization", "cookie", "x-forwarded-for"])
          expect(req.headers.has(name)).toBe(false);
        expect(req.headers.get("host")).toBe(`127.0.0.1:${server.port}`);
        return Response.json({ websocket: { url: `ws://127.0.0.1:${server.port}`, token: "fake-upstream-token", version: 1 },
          firmware: { url: "https://invalid.example/not-a-firmware" }, mqtt: { ignored: true } });
      }
      if (delayUpgrade) {
        delayUpgrade = false;
        upgradePending = true;
        await new Promise<void>((resolve) => { releaseUpgrade = resolve; });
      }
      return server.upgrade(req, { data: { session: `upstream-session-${++upstreamSession}` } }) ? undefined : new Response("not found", { status: 404 });
    },
    websocket: { message(ws, raw) {
      const input = JSON.parse(String(raw));
      if (input.type === "hello") {
        ws.send("null");
        ws.send(JSON.stringify({ type: "stt", text: { invalid: true } }));
        ws.send(JSON.stringify({ type: "stt", text: "あ".repeat(8001) })); // byte limit, not character count
        ws.send(JSON.stringify({ type: "hello", session_id: ws.data.session }));
        ws.send(JSON.stringify({ type: "mcp", payload: { id: 99, method: "tools/call", params: { name: "self.camera.take_photo" } } }));
      }
      if (input.type === "listen" && input.state === "stop") {
        // A reconnect changes the upstream session even while the device's
        // persistent socket still sends an older session ID (or none).
        if (input.session_id !== ws.data.session) return;
        sttCount++;
        const message = JSON.stringify({ type: "stt", text: transcript });
        ws.send(message);
        ws.send(message); // duplicate STT notification from the same upstream
      }
    } },
  });
  const httpPort = await freePort();
  const mqttPort = await freePort();
  const remotePort = await freePort();
  const deviceToken = "d".repeat(40), adminToken = "a".repeat(40), remoteToken = "r".repeat(40);
  const requests = join(directory, "requests.jsonl");
  const wrapper = join(directory, "fake-codex");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(import.meta.dir, "fake-codex-server.ts"))} ${shellQuote(requests)}\n`);
  chmodSync(wrapper, 0o700);
  const statePath = join(directory, "upstream.json");
  writeFileSync(statePath, JSON.stringify({ stackchan: { url: `ws://127.0.0.1:${upstream.port}`, token: "cloud-fixture", version: 1 } }));
  const preload = mode === "open-jtalk" ? ["--preload", join(import.meta.dir, "mock-open-jtalk.ts")]
    : mode === "off" ? ["--preload", join(import.meta.dir, "mock-google-calendar.ts")] : [];
  const credentialsPath = join(directory, "google.json"), calendarWrites = join(directory, "calendar-writes.jsonl");
  writeFileSync(credentialsPath, JSON.stringify({ client_id: "fixture-client", client_secret: "fixture-secret",
    refresh_token: "fixture-refresh" }), { mode: 0o600 });
  let developmentCalls = 0, developmentAborted = false;
  let finishDevelopment: (() => void) | undefined;
  const developmentToken = "e".repeat(48);
  const developmentJobs = mode === "off" ? new DevelopmentJobs(join(directory, "development"), async (_job, signal) => {
    developmentCalls++;
    signal.addEventListener("abort", () => { developmentAborted = true; }, { once: true });
    await new Promise<void>((resolve) => { finishDevelopment = resolve; });
    return { summary: "application created on the Pi fixture" };
  }) : undefined;
  const developmentHandler = developmentJobs ? createDevelopmentHandler({
    jobs: developmentJobs, token: developmentToken, projectIds: ["web-app"], ready: async () => true,
  }) : undefined;
  const developmentServer = developmentHandler ? Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: (request) => developmentHandler(request, "127.0.0.1") }) : undefined;
  const relay = Bun.spawn([process.execPath, ...preload, "server.ts"], {
    cwd: join(import.meta.dir, ".."), stdout: "ignore", stderr: "pipe",
    env: { ...process.env, STACKCHAN_AGENT_TRANSPORT: "codex", STACKCHAN_CHANNEL_HOST: "127.0.0.1",
      STACKCHAN_CHANNEL_PORT: String(httpPort), STACKCHAN_PUBLIC_HOST: "127.0.0.1",
      NUKOEVI_MQTT_BROKER_HOST: "127.0.0.1", NUKOEVI_MQTT_PORT: String(mqttPort),
      NUKOEVI_MQTT_URL: `mqtt://127.0.0.1:${mqttPort}`, STACKCHAN_DEVICE_IP: "127.0.0.1",
      STACKCHAN_DEVICE_TOKEN: deviceToken, STACKCHAN_ADMIN_TOKEN: adminToken,
      STACKCHAN_RELAY_STATE_PATH: statePath, STACKCHAN_CODEX_STATE_DIR: join(directory, "conversation"),
      STACKCHAN_UPSTREAM_OTA_URL: `http://127.0.0.1:${upstream.port}/ota/`,
      STACKCHAN_REMOTE_ENABLED: mode === "off" ? "1" : "0", STACKCHAN_REMOTE_PORT: String(remotePort),
      STACKCHAN_REMOTE_ORIGIN: "https://example.tailnet.ts.net:8443", STACKCHAN_REMOTE_DEVICE_ID: "441bf6e283d8",
      STACKCHAN_REMOTE_DEVICE_TOKEN: remoteToken,
      STACKCHAN_CALENDAR_ENABLED: mode === "off" ? "1" : "0", STACKCHAN_GOOGLE_CALENDAR_CREDENTIALS: credentialsPath,
      STACKCHAN_CALENDAR_STATE_DIR: join(directory, "calendar-state"), STACKCHAN_TEST_GOOGLE_LOG: calendarWrites,
      STACKCHAN_CODEX_BIN: wrapper, STACKCHAN_IRODORI_TTS_ENABLED: withTts ? "1" : "0",
      STACKCHAN_IRODORI_TTS_URL: `http://127.0.0.1:${tts.port}/synthesis`,
      STACKCHAN_VOICEVOX_URL: `http://127.0.0.1:${tts.port}`,
      STACKCHAN_IRODORI_TTS_PROVIDER: provider, STACKCHAN_IRODORI_TTS_AUDIO_TRANSPORT: "websocket",
      STACKCHAN_AUDIO_MQTT_FALLBACK: "0", STACKCHAN_FAST_PROVISIONAL_MQTT_FALLBACK: "0",
      STACKCHAN_REPLY_TIMEOUT_MS: "1500", STACKCHAN_FAST_PROVISIONAL_REPLY: "0",
      STACKCHAN_LOG_CONTENT: "0",
      STACKCHAN_DEVELOPMENT_URL: developmentServer ? "http://127.0.0.1:" + developmentServer.port : "",
      STACKCHAN_DEVELOPMENT_TOKEN: developmentServer ? developmentToken : "",
      STACKCHAN_DEVELOPMENT_PROJECT: "web-app" },
  });
  const stderr = new Response(relay.stderr).text();
  const messages: Record<string, unknown>[] = [];
  const mqttReplies: Record<string, unknown>[] = [];
  let device: WebSocket | undefined;
  let remotePeer: WebSocket | undefined;
  const remoteMessages: Record<string, unknown>[] = [];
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
    if (mode === "off") {
      const remoteUrl = `http://127.0.0.1:${remotePort}`;
      const deviceHeaders = { Authorization: `Bearer ${remoteToken}`, "Device-Id": "441BF6E283D8" };
      expect((await fetch(remoteUrl + "/device/development", {
        headers: { ...deviceHeaders, Authorization: `Bearer ${deviceToken}` },
      })).status).toBe(401);
      for (const path of ["/health", "/v1/chat/completions", "/debug/stackchan/voice-turn"])
        expect((await fetch(remoteUrl + path, { headers: deviceHeaders })).status).toBe(401);
      expect((await fetch(remoteUrl + "/health", { headers: { ...deviceHeaders, Authorization: `Bearer ${adminToken}` } })).status).toBe(401);
      const ota = await (await fetch(remoteUrl + "/ota/", { method: "POST",
        headers: { ...deviceHeaders, Cookie: "private-cookie", "X-Forwarded-For": "private-origin" }, body: "{}" })).json() as any;
      expect(ota.websocket.url).toBe("wss://example.tailnet.ts.net:8443/xiaozhi");
      expect(ota.websocket.token).toBe(remoteToken);
      expect(ota).not.toHaveProperty("firmware"); expect(ota).not.toHaveProperty("mqtt");
      remotePeer = new WebSocket(`ws://127.0.0.1:${remotePort}/device/events`, { headers: deviceHeaders });
      remotePeer.onmessage = (event) => remoteMessages.push(JSON.parse(String(event.data)));
      await new Promise<void>((resolve, reject) => {
        remotePeer!.onopen = () => resolve(); remotePeer!.onerror = () => reject(new Error("Remote event channel failed"));
      });
      remotePeer.send(JSON.stringify({ topic: "nukoevi/input/text", payload: JSON.stringify({ type: "input.text",
        device_id: "441bf6e283d8", text: "legacy-not-a-second-provider-input" }) }));
      await Bun.sleep(30);
      expect(calls().filter((call) => call.method === "turn/start")).toHaveLength(0);
    }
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
    client = mqtt.connect(`mqtt://127.0.0.1:${mqttPort}`, { username: "stackchan-device", password: deviceToken,
      clientId: "nukoevi-stackchan-441BF6E283D8", reconnectPeriod: 0 });
    await new Promise<void>((resolve, reject) => { client!.once("connect", () => resolve()); client!.once("error", reject); });
    if (developmentJobs || mode === "voicevox") {
      client.on("message", (_topic, payload) => mqttReplies.push(JSON.parse(payload.toString())));
      await client.subscribeAsync("nukoevi/output/text");
    }
    device.send(JSON.stringify({ type: "hello" }));
    await until(() => messages.some((m) => m.type === "hello"));
    device.send(JSON.stringify({ type: "listen", state: "start" }));
    device.send(JSON.stringify({ type: "listen", state: "stop" }));
    await until(() => messages.some((m) => isReply(m) && m.text === firstText));
    if (remotePeer) {
      await until(() => remoteMessages.some((m) => m.topic === "nukoevi/output/text"));
      expect(remoteMessages.some((m) => JSON.parse(String(m.payload)).text === firstText)).toBe(true);
    }
    if (["open-jtalk", "voicevox"].includes(mode)) {
      await until(() => messages.some((m) => m.type === "audio.stop"));
      // The device closes its audio socket at stop: one reply must use one stream.
      expect(messages.filter((m) => m.type === "audio.start").map((m) => m.text)).toEqual([firstText]);
      expect(messages.filter((m) => m.type === "audio.stop")).toHaveLength(1);
    }
    const health = z.object({ audio: z.object({ provider: z.string(),
      last: z.record(z.string(), z.unknown()).optional() }).passthrough() }).passthrough()
      .parse(await (await fetch(`${url}/health`, { headers: { Authorization: `Bearer ${adminToken}` } })).json());
    expect(health.audio.provider).toBe(provider);
    if (mode === "voicevox") {
      expect(voicevoxQueries).toBe(2);
      expect(voicevoxSyntheses).toBe(2);
      expect(health.audio.credit).toBe("VOICEVOX:雨晴はう");
      expect(typeof health.audio.last?.synthesisMs).toBe("number");
      expect(mqttReplies.some((reply) => reply.type === "audio.prepare" && reply.text === "...")).toBe(true);
      expect(mqttReplies.filter((reply) => reply.type === "output.text" && reply.text === firstText)).toHaveLength(1);
    }
    expect(health.audio.last ?? {}).not.toHaveProperty("text");
    expect(JSON.stringify(health)).not.toContain(deviceToken);
    expect(JSON.stringify(health)).not.toContain(adminToken);
    const strings = (value: unknown): string[] => typeof value === "string" ? [value] : value && typeof value === "object"
      ? Object.values(value).flatMap(strings) : [];
    expect(strings(health).join("\n")).not.toContain(firstText);
    await client.publishAsync("nukoevi/input/text", JSON.stringify({ id: "different-device-id", type: "input.text", source: "stackchan", text: firstText }), { qos: 1 });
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
      if (mode === "voicevox") {
        // The caption is withheld while the real audio pipeline is waiting.
        expect(mqttReplies.some((reply) => reply.type === "output.text" && reply.text === "slow")).toBe(false);
      }
      // Repeating the same text must not reuse the cancelled VOICEVOX request.
      const nextText = mode === "voicevox" ? "slow" : "C";
      transcript = nextText;
      device.send(JSON.stringify({ type: "listen", state: "start" }));
      device.send(JSON.stringify({ type: "listen", state: "stop" }));
      await until(() => messages.some((m) => isReply(m) && m.text === nextText));
      expect(messages.filter(isReply).map((m) => m.text)).toEqual([firstText, "B", nextText]);
      expect(slowFinished).toBe(false);
      expect(otherAudioMessages).toBe(0);
      if (mode === "voicevox") {
        await until(() => mqttReplies.some((reply) => reply.type === "output.text" && reply.text === nextText));
        expect(mqttReplies.filter((reply) => reply.type === "output.text" && reply.text === nextText)).toHaveLength(1);
        const offset = messages.length;
        transcript = "tts-failure";
        device.send(JSON.stringify({ type: "listen", state: "start" }));
        device.send(JSON.stringify({ type: "listen", state: "stop" }));
        await until(() => mqttReplies.some((reply) => reply.type === "output.text" && reply.text === "tts-failure"));
        expect(messages.slice(offset).some((message) => isReply(message) && message.text === "tts-failure")).toBe(false);
        expect(mqttReplies.filter((reply) => reply.type === "output.text" && reply.text === "tts-failure")).toHaveLength(1);
      }
    }
    if (developmentJobs) {
      const insertions = () => {
        try { return readFileSync(calendarWrites, "utf8").trim().split("\n").map((line) => JSON.parse(line)); }
        catch { return []; }
      };
      const calendarVoice = async (text: string, expected: string) => {
        const offset = messages.length;
        transcript = text;
        device!.send(JSON.stringify({ type: "listen", state: "start" }));
        device!.send(JSON.stringify({ type: "listen", state: "stop" }));
        await until(() => messages.slice(offset).some((message) => isReply(message) && String(message.text).includes(expected)));
      };
      const beforeCalendar = calls().filter((call) => call.method === "turn/start").length;
      await calendarVoice("calendar-runtime-list", "サンプル予定");
      await calendarVoice("calendar-runtime-create 予定を追加して", "はい、追加して");
      expect(insertions()).toHaveLength(0);
      await calendarVoice("はい", "はい");
      expect(insertions()).toHaveLength(0);
      await calendarVoice("calendar-runtime-create 予定を追加して", "はい、追加して");
      const beforeConfirmation = calls().filter((call) => call.method === "turn/start").length;
      await calendarVoice("はい、追加して", "追加したよ");
      expect(insertions()).toHaveLength(1);
      expect(insertions()[0].summary).toBe("面接");
      expect(calls().filter((call) => call.method === "turn/start")).toHaveLength(beforeConfirmation);
      expect(beforeConfirmation - beforeCalendar).toBe(4);
      await client.publishAsync("nukoevi/input/text", JSON.stringify({ id: "legacy-calendar", type: "input.text",
        device_id: "441bf6e283d8", text: "はい、追加して" }));
      await calendarVoice("はい、追加して", "はい、追加して");
      expect(insertions()).toHaveLength(1);
      const control = (action: string, extra: Record<string, string> = {}) => fetch(url + "/device/development", {
        method: "POST", headers: { Authorization: "Bearer " + deviceToken,
          "Device-Id": "44:1b:f6:e2:83:d8", "Content-Type": "application/json", ...extra },
        body: JSON.stringify({ action }),
      });
      expect((await control("arm", { Origin: "https://preview.example.ts.net" })).status).toBe(401);
      expect((await control("arm", { Authorization: "Bearer " + adminToken })).status).toBe(401);
      expect((await control("arm")).status).toBe(200);
      const before = calls().filter((call) => call.method === "turn/start").length;
      const voice = async (text: string, expected: string) => {
        const offset = messages.length;
        transcript = text;
        device!.send(JSON.stringify({ type: "listen", state: "start" }));
        device!.send(JSON.stringify({ type: "listen", state: "stop" }));
        await until(() => messages.slice(offset).some((message) => isReply(message) && String(message.text).includes(expected)));
      };
      await voice("ラズパイでアプリを作って", "受け付けた");
      expect(developmentCalls).toBe(1);
      expect(calls().filter((call) => call.method === "turn/start")).toHaveLength(before);
      await client.publishAsync("nukoevi/input/text", JSON.stringify({
        id: "legacy-another-id", type: "input.text", source: "stackchan", text: transcript,
      }));
      await voice("開発状況を教えて", "開発を進めて");
      await voice("普段の会話", "普段の会話");
      expect(calls().filter((call) => call.method === "turn/start")).toHaveLength(before + 1);
      expect(developmentJobs.busy()).toBe(true);
      expect(developmentAborted).toBe(false);
      expect(developmentCalls).toBe(1);
      expect((await control("cancel")).status).toBe(200);
      expect(developmentAborted).toBe(true);
      const beforeCompletion = messages.length;
      device.send(JSON.stringify({ type: "listen", state: "start" }));
      await Bun.sleep(50);
      finishDevelopment?.();
      await until(() => !developmentJobs.busy());
      expect(developmentJobs.latest("441bf6e283d8")?.state).toBe("cancelled");
      await Bun.sleep(2200); // completion polling must not steal a turn awaiting STT
      expect(messages.slice(beforeCompletion).some((message) => isReply(message))).toBe(false);
      await voice("続きの会話", "続きの会話");
      // Idle devices keep MQTT connected after closing the speech socket.
      device.close();
      await until(() => device!.readyState === WebSocket.CLOSED);
      await until(() => mqttReplies.some((reply) => String(reply.text).includes("開発を停止した")));
      expect(mqttReplies.filter((reply) => String(reply.text).includes("開発を停止した"))).toHaveLength(1);
    }
    // The broker disconnects a device that forges assistant output. Keep this
    // after the legitimate legacy-input checks on the same connection.
    client.publish("nukoevi/output/text", JSON.stringify({ text: "forged" }), { qos: 0 });
    await Bun.sleep(50);
    expect(messages.some((message) => message.text === "forged")).toBe(false);
    expect(mqttReplies.some((message) => message.text === "forged")).toBe(false);
  } finally {
    device?.close(); audio?.close(); otherAudio?.close(); remotePeer?.close(); client?.end(true);
    relay.kill("SIGTERM");
    await relay.exited;
    releaseSlow?.();
    releaseUpgrade?.();
    finishDevelopment?.();
    await developmentJobs?.close();
    await developmentServer?.stop(true);
    upstream.stop(true); tts.stop(true);
    const diagnostics = await stderr;
    rmSync(directory, { recursive: true, force: true });
    if (relay.exitCode && relay.exitCode !== 143) throw new Error(`Relay exited: ${diagnostics}`);
  }
}, 15000);
