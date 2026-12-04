import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevelopmentCleanupError, DevelopmentJobs, developmentRequest } from "../development-jobs";

const directories: string[] = [];
const instances: DevelopmentJobs[] = [];
afterEach(async () => {
  for (const jobs of instances.splice(0)) await jobs.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});
const input = { requestId: "turn-first", deviceId: "441bf6e283d8", projectId: "web-app", text: "アプリを作って" };
function directory() { const path = mkdtempSync(join(tmpdir(), "yonaro-jobs-")); directories.push(path); return path; }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }

test("accepts an utterance once and keeps private prompts out of the public result", async () => {
  const state = directory(), finish = deferred<{ summary: string }>();
  let calls = 0;
  const jobs = new DevelopmentJobs(state, async () => { calls++; return finish.promise; });
  instances.push(jobs);
  const first = jobs.submit(input);
  expect(jobs.submit(input).id).toBe(first.id);
  expect(calls).toBe(1);
  expect(first).not.toHaveProperty("text");
  expect(() => jobs.submit({ ...input, text: "別の依頼" })).toThrow("conflict");
  expect(() => jobs.submit({ ...input, requestId: "second" })).toThrow("busy");
  finish.resolve({ summary: "作成しました" });
  while (jobs.busy()) await Bun.sleep(1);
  expect(jobs.get(first.id, input.deviceId)?.state).toBe("succeeded");
  expect(jobs.get(first.id, "000000000000")).toBeUndefined();
  expect(statSync(join(state, "jobs.json")).mode & 0o777).toBe(0o600);
});

test("the runner receives the strict request contract without stored job metadata", async () => {
  const jobs = new DevelopmentJobs(directory(), async ({ id, ...request }) => {
    expect(id).toMatch(/^job-/);
    expect(developmentRequest.parse(request)).toEqual(input);
    return { summary: "strict runner accepted the task" };
  });
  instances.push(jobs);
  const job = jobs.submit(input);
  while (jobs.busy()) await Bun.sleep(1);
  expect(jobs.get(job.id, input.deviceId)?.state).toBe("succeeded");
});

test("cancellation waits for cleanup before the next job may start", async () => {
  const finish = deferred<{ summary: string }>(), aborted = deferred<void>();
  const jobs = new DevelopmentJobs(directory(), async (_job, signal) => {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    return finish.promise;
  });
  instances.push(jobs);
  const first = jobs.submit(input);
  expect(jobs.cancel(first.id, input.deviceId).state).toBe("cancelling");
  await aborted.promise;
  expect(() => jobs.submit({ ...input, requestId: "second" })).toThrow("busy");
  finish.resolve({ summary: "late response must not succeed" });
  while (jobs.busy()) await Bun.sleep(1);
  expect(jobs.get(first.id, input.deviceId)?.state).toBe("cancelled");
  const next = jobs.submit({ ...input, requestId: "second" });
  expect(next.id).not.toBe(first.id);
  while (jobs.busy()) await Bun.sleep(1);
});

test("timeout aborts work and becomes terminal only after cleanup", async () => {
  const jobs = new DevelopmentJobs(directory(), async (_job, signal) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    throw new Error("stopped");
  }, 20);
  instances.push(jobs);
  const job = jobs.submit(input);
  while (jobs.busy()) await Bun.sleep(5);
  expect(jobs.get(job.id, input.deviceId)).toMatchObject({ state: "failed", errorCode: "timeout" });
});

test("restart records interrupted work without executing it again", () => {
  const state = directory();
  writeFileSync(join(state, "jobs.json"), JSON.stringify([{ ...input, id: "job-00000000-0000-0000-0000-000000000001", state: "running", createdAt: 1, updatedAt: 1 }]));
  const jobs = new DevelopmentJobs(state, async () => { throw new Error("must not run"); });
  instances.push(jobs);
  expect(jobs.latest(input.deviceId)?.state).toBe("interrupted");
  expect(JSON.parse(readFileSync(join(state, "jobs.json"), "utf8"))[0].errorCode).toBe("restart");
});

test("rejects command, environment, directory and oversized external inputs", () => {
  for (const extra of [{ command: "sudo" }, { cwd: "/etc" }, { env: {} }])
    expect(developmentRequest.safeParse({ ...input, ...extra }).success).toBe(false);
  expect(developmentRequest.safeParse({ ...input, text: "あ".repeat(3000) }).success).toBe(false);
  expect(developmentRequest.safeParse({ ...input, text: "x".repeat(6001) }).success).toBe(false);
});

test("a cancellation fence survives restart and stays scoped to its device", async () => {
  const state = directory();
  const first = new DevelopmentJobs(state, async () => ({ summary: "done" }));
  instances.push(first);
  first.cancelAdmission({ requestId: input.requestId, deviceId: input.deviceId });
  await first.close();
  const restarted = new DevelopmentJobs(state, async () => ({ summary: "done" }));
  instances.push(restarted);
  expect(() => restarted.submit(input)).toThrow("cancelled");
  expect(restarted.submit({ ...input, deviceId: "441bf6e283d9" }).state).toBe("running");
  while (restarted.busy()) await Bun.sleep(1);
  expect(statSync(join(state, "cancelled-admissions.json")).mode & 0o777).toBe(0o600);
});

test("a broken state store still stops work and fails closed", async () => {
  const state = directory();
  const jobs = new DevelopmentJobs(state, async (_job, signal) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    throw new Error("stopped");
  });
  instances.push(jobs);
  const job = jobs.submit(input);
  const outside = join(directory(), "canary");
  writeFileSync(outside, "must stay unchanged");
  rmSync(join(state, "jobs.json"));
  symlinkSync(outside, join(state, "jobs.json"));
  jobs.cancel(job.id, input.deviceId);
  while (jobs.busy()) await Bun.sleep(1);
  expect(jobs.get(job.id, input.deviceId)).toMatchObject({ state: "failed", errorCode: "storage" });
  expect(jobs.accepting()).toBe(false);
  expect(readFileSync(outside, "utf8")).toBe("must stay unchanged");
});

test("uncertain process cleanup closes admission even after a cancellation", async () => {
  const jobs = new DevelopmentJobs(directory(), async (_job, signal) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    throw new DevelopmentCleanupError();
  });
  instances.push(jobs);
  const job = jobs.submit(input);
  jobs.cancel(job.id, input.deviceId);
  while (jobs.busy()) await Bun.sleep(1);
  expect(jobs.get(job.id, input.deviceId)).toMatchObject({ state: "failed", errorCode: "cleanup" });
  expect(jobs.accepting()).toBe(false);
  expect(() => jobs.submit({ ...input, requestId: "next" })).toThrow("closed");
});
