import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevelopmentJobs } from "../development-jobs";
import { createDevelopmentHandler } from "../development-http";

const directories: string[] = [], instances: DevelopmentJobs[] = [];
afterEach(async () => {
  for (const jobs of instances.splice(0)) await jobs.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const token = "t".repeat(48);
const input = { requestId: "turn-one", deviceId: "441bf6e283d8", projectId: "web-app", text: "private application request" };
function setup(ready = true) {
  const directory = mkdtempSync(join(tmpdir(), "yonaro-dev-http-"));
  directories.push(directory);
  const jobs = new DevelopmentJobs(directory, async () => ({ summary: "done" }));
  instances.push(jobs);
  const handler = createDevelopmentHandler({ jobs, token, projectIds: ["web-app"], ready: async () => ready });
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}, address = "127.0.0.1") =>
    handler(new Request("http://127.0.0.1:18081" + path, { method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + token, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), address);
  return { jobs, request };
}

test("requires loopback, a separate token and no browser origin", async () => {
  const { request } = setup();
  expect((await request("/status", undefined, { authorization: "Bearer wrong" })).status).toBe(401);
  expect((await request("/status", undefined, { origin: "https://preview.example.ts.net" })).status).toBe(401);
  expect((await request("/status", undefined, {}, "100.64.0.2")).status).toBe(401);
  expect(await (await request("/status")).json()).toMatchObject({ ready: true, projects: ["web-app"] });
});

test("fails closed before owner authentication or for unregistered projects", async () => {
  const disabled = setup(false);
  expect((await disabled.request("/jobs", input)).status).toBe(503);
  const enabled = setup();
  expect((await enabled.request("/jobs", { ...input, projectId: "other" })).status).toBe(400);
  expect((await enabled.request("/jobs", { ...input, command: "sudo" })).status).toBe(400);
  expect((await enabled.request("/jobs", { ...input, text: "あ".repeat(6000) })).status).toBe(413);
});

test("returns bounded metadata without input text or tokens and separates devices", async () => {
  const { request, jobs } = setup();
  const response = await request("/jobs", input);
  expect(response.status).toBe(202);
  const submitted = await response.json() as { job: { id: string } };
  while (jobs.busy()) await Bun.sleep(1);
  const status = await (await request("/jobs?deviceId=" + input.deviceId)).text();
  expect(status).toContain("succeeded");
  expect(status).not.toContain(input.text);
  expect(status).not.toContain(token);
  expect(await (await request("/jobs?deviceId=000000000000")).json()).toMatchObject({ job: null });
  expect((await request("/jobs/" + submitted.job.id + "/cancel", { deviceId: "000000000000" })).status).toBe(404);
});
