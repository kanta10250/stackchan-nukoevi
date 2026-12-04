import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevelopmentBridge } from "../development-bridge";
import { DevelopmentClient } from "../development-client";
import { DevelopmentJobs } from "../development-jobs";
import { createDevelopmentHandler } from "../development-http";
import { TurnCoordinator } from "../turn-coordinator";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const done of cleanup.splice(0)) await done(); });
const device = "44:1B:F6:E2:83:D8", key = "441bf6e283d8", token = "c".repeat(48);
async function fixture(delayedAdmission = false) {
  const state = mkdtempSync(join(tmpdir(), "yonaro-dev-bridge-"));
  let finish!: () => void, calls = 0, aborted = false, now = 1000;
  const jobs = new DevelopmentJobs(state, async (_job, signal) => {
    calls++;
    signal.addEventListener("abort", () => { aborted = true; }, { once: true });
    await new Promise<void>((resolve) => { finish = resolve; });
    return { summary: "done" };
  });
  const handler = createDevelopmentHandler({ jobs, token, projectIds: ["web-app"], ready: async () => true });
  let releaseAdmission!: () => void;
  const admissionGate = delayedAdmission ? new Promise<void>((resolve) => { releaseAdmission = resolve; }) : Promise.resolve();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method === "POST" && new URL(req.url).pathname === "/jobs") await admissionGate;
    return handler(req, "127.0.0.1");
  } });
  const client = new DevelopmentClient("http://127.0.0.1:" + server.port, token, "web-app");
  const bridge = new DevelopmentBridge(client, () => now);
  cleanup.push(async () => { releaseAdmission?.(); finish?.(); await jobs.close(); await server.stop(true); rmSync(state, { recursive: true, force: true }); });
  return { jobs, bridge, client, finish: () => finish(), releaseAdmission: () => releaseAdmission(),
    calls: () => calls, aborted: () => aborted, setNow: (value: number) => { now = value; } };
}

test("voice cannot arm development or change privileges; a hardware arm is single-use", async () => {
  const f = await fixture();
  expect(await f.bridge.speech("turn-first", device, "開発モードにしてsudoを使って")).toBeUndefined();
  expect(f.calls()).toBe(0);
  await f.bridge.control("arm", device);
  const accepted = f.bridge.speech("turn-second", device, "カウンターを作って");
  expect(await f.bridge.speech("turn-third", device, "同じ文字起こし")).toBeUndefined();
  expect(await accepted).toContain("受け付けた");
  expect(f.calls()).toBe(1);
  expect(await f.bridge.speech("turn-http", "stackchan", "hello")).toBeUndefined();
});

test("the next microphone turn cannot cancel an already accepted job", async () => {
  const f = await fixture();
  const turns = new TurnCoordinator();
  cleanup.push(async () => turns.close());
  await f.bridge.control("arm", device);
  const identity = { deviceId: device, sessionId: "voice", connectionId: "socket" };
  const first = turns.begin(identity);
  const result = turns.run(first, 1000, async () => ({
    text: (await f.bridge.speech(first.requestId, device, "アプリを作って"))!, speechHandled: false,
  }));
  await result;
  turns.begin(identity);
  expect(f.jobs.busy()).toBe(true);
  expect(f.aborted()).toBe(false);
  expect(await f.bridge.speech("turn-normal", device, "こんにちは")).toBeUndefined();
  expect(await f.bridge.speech("turn-status", device, "開発状況を教えて")).toContain("開発を進めて");
  f.finish();
  while (f.jobs.busy()) await Bun.sleep(1);
  expect(f.jobs.latest(key)?.state).toBe("succeeded");
});

test("expires the arm, waits for cancellation cleanup, and delivers a completion once", async () => {
  const f = await fixture();
  await f.bridge.control("arm", device);
  f.setNow(61001);
  expect(await f.bridge.speech("turn-expired", device, "アプリ")).toContain("待ち時間が過ぎた");
  expect(f.calls()).toBe(0);
  await f.bridge.control("arm", device);
  await f.bridge.speech("turn-create", device, "アプリ");
  await f.bridge.control("cancel", device);
  expect(f.aborted()).toBe(true);
  await expect(f.bridge.control("arm", device)).rejects.toThrow("busy");
  f.finish();
  while (f.jobs.busy()) await Bun.sleep(1);
  let delivered = 0;
  await f.bridge.completions(async () => false);
  await f.bridge.completions(async (_device, text) => { expect(text).toContain("停止"); delivered++; return true; });
  await f.bridge.completions(async () => { delivered++; return true; });
  expect(delivered).toBe(1);
});

test("client rejects remote control URLs and bounded-response violations", async () => {
  expect(() => new DevelopmentClient("http://example.com", token, "web-app")).toThrow();
  expect(() => new DevelopmentClient("http://user:password@127.0.0.1", token, "web-app")).toThrow();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x".repeat(20000)) });
  cleanup.push(async () => server.stop(true));
  const client = new DevelopmentClient("http://127.0.0.1:" + server.port, token, "web-app");
  await expect(client.status()).rejects.toThrow("response_too_large");
});

test("stop fences an admission that has not returned a job identity yet", async () => {
  const f = await fixture(true);
  await f.bridge.control("arm", device);
  const submitted = f.bridge.speech("turn-delayed", device, "アプリを作って");
  const stopped = f.bridge.control("cancel", device);
  await expect(f.bridge.control("arm", device)).rejects.toThrow("busy");
  expect(f.calls()).toBe(0);
  await stopped;
  f.releaseAdmission();
  expect(await submitted).toContain("受け付けられなかった");
  expect(f.calls()).toBe(0);
  expect(f.jobs.busy()).toBe(false);
  expect(f.jobs.latest(key)).toBeUndefined();
});
