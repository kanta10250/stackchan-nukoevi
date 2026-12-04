import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDevelopmentInputs, pruneDevelopmentRequests, pruneIncompleteReleases } from "../development-runtime";

test("request retention removes only old job artifacts and never follows links", () => {
  const root = mkdtempSync(join(tmpdir(), "yonaro-retention-"));
  const retained = "job-00000000-0000-0000-0000-000000000001";
  const expired = "job-00000000-0000-0000-0000-000000000002";
  try {
    for (const suffix of [".json", ".progress.json", ".result.json"])
      for (const id of [retained, expired]) writeFileSync(join(root, id + suffix), "private test artifact");
    const unrelated = join(root, "owner-note.json");
    writeFileSync(unrelated, "must remain");
    rmSync(join(root, expired + ".json"));
    symlinkSync(unrelated, join(root, expired + ".json"));
    pruneDevelopmentRequests(root, [retained]);
    expect(readFileSync(unrelated, "utf8")).toBe("must remain");
    for (const suffix of [".json", ".progress.json", ".result.json"]) {
      expect(existsSync(join(root, retained + suffix))).toBe(true);
      expect(existsSync(join(root, expired + suffix))).toBe(false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("private files and linked inputs stop development before the model or builder sees them", () => {
  const root = mkdtempSync(join(tmpdir(), "yonaro-inputs-"));
  try {
    writeFileSync(join(root, "app.ts"), "export const count = 1;");
    for (const name of [".git", ".codex", ".tmp"]) mkdirSync(join(root, name));
    expect(() => assertDevelopmentInputs(root)).not.toThrow();
    for (const name of [".env", ".npmrc", "private.pem"]) {
      const path = join(root, name);
      writeFileSync(path, "PRIVATE TEST CANARY");
      expect(() => assertDevelopmentInputs(root)).toThrow("Private files");
      rmSync(path);
    }
    symlinkSync(join(root, "app.ts"), join(root, "linked.ts"));
    expect(() => assertDevelopmentInputs(root)).toThrow("Linked");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("crash cleanup removes incomplete publication without changing the selected app", () => {
  const root = mkdtempSync(join(tmpdir(), "yonaro-release-cleanup-"));
  try {
    const selected = join(root, "selected");
    mkdirSync(selected);writeFileSync(join(selected, "index.html"), "selected application");
    symlinkSync(selected, join(root, "current"));
    const staging = join(root, ".staging-" + "a".repeat(32));
    mkdirSync(staging);writeFileSync(join(staging, "partial.js"), "incomplete artifact");
    const temporary = join(root, ".current-" + "b".repeat(32));
    symlinkSync(selected, temporary);
    pruneIncompleteReleases(root);
    expect(existsSync(staging)).toBe(false);
    expect(existsSync(temporary)).toBe(false);
    expect(readFileSync(join(root, "current/index.html"), "utf8")).toBe("selected application");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
