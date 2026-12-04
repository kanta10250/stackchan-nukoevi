import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPreviewHandler } from "../app-preview";

const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "yonaro-preview-"));
  directories.push(root);
  const releases = join(root, "releases");
  const release = join(releases, "sample");
  mkdirSync(release, { recursive: true });
  symlinkSync(release, join(releases, "current"));
  writeFileSync(join(release, "index.html"), "<h1>よなろう</h1>");
  writeFileSync(join(release, "app.js"), "console.log('sample')");
  const handler = createPreviewHandler({ releasesDirectory: releases, allowedHosts: ["preview.example.ts.net"] });
  const request = (path: string, init?: RequestInit) => handler(new Request("https://preview.example.ts.net" + path, init));
  return { root, releases, release, request };
}

test("serves only the selected release with browser isolation headers", async () => {
  const { request } = fixture();
  const response = request("/");
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("よなろう");
  expect(response.headers.get("Content-Security-Policy")).toContain("connect-src 'none'");
  expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(request("/app.js", { method: "HEAD" }).headers.get("Content-Type")).toContain("javascript");
  expect(await request("/app.js", { method: "HEAD" }).text()).toBe("");
});

test("rejects unapproved hosts, browser origins and mutations", () => {
  const { request } = fixture();
  expect(request("/", { headers: { host: "attacker.example" } }).status).toBe(403);
  expect(request("/", { headers: { origin: "https://attacker.example" } }).status).toBe(403);
  expect(request("/", { method: "POST" }).status).toBe(405);
  expect(request("/api/jobs").status).toBe(404);
});

test("cannot expose secrets or follow file and directory links out of a release", async () => {
  const { root, release, request } = fixture();
  writeFileSync(join(root, "secret.js"), "PRIVATE CANARY");
  writeFileSync(join(release, ".env"), "PRIVATE CANARY");
  symlinkSync(join(root, "secret.js"), join(release, "linked.js"));
  symlinkSync(root, join(release, "linked-directory"));
  for (const path of ["/.env", "/%2eenv", "/linked.js", "/linked-directory/secret.js", "/../secret.js", "/%00.js"])
    expect(await request(path).text()).not.toContain("PRIVATE CANARY");
  expect(request("/linked.js").status).toBe(404);
  expect(request("/linked-directory/secret.js").status).toBe(404);
});

test("rejects an escaped release selection and oversized assets", () => {
  const { root, releases, release, request } = fixture();
  writeFileSync(join(release, "large.js"), new Uint8Array(2 * 1024 * 1024 + 1));
  expect(request("/large.js").status).toBe(404);
  rmSync(join(releases, "current"));
  symlinkSync(root, join(releases, "current"));
  expect(request("/").status).toBe(503);
});
