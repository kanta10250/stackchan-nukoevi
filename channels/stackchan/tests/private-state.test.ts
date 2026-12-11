import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePrivate } from "../private-state";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const directory = () => {
  const path = mkdtempSync(join(tmpdir(), "stackchan-private-state-"));
  directories.push(path);
  return path;
};

test("private state replaces a complete record and keeps its contents owner-only", () => {
  const root = directory(), path = join(root, "state.json");
  writePrivate(path, JSON.stringify({ operation: "submitting" }));
  writePrivate(path, JSON.stringify({ operation: "succeeded" }));
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ operation: "succeeded" });
  expect(statSync(root).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(root)).toEqual(["state.json"]);
});

test("private state refuses a linked destination without replacing the original", () => {
  const root = directory(), original = join(root, "credentials"), linked = join(root, "state.json");
  writeFileSync(original, "original private value");
  symlinkSync(original, linked);
  expect(() => writePrivate(linked, "replacement")).toThrow("linked");
  expect(readFileSync(original, "utf8")).toBe("original private value");
  expect(readdirSync(root).sort()).toEqual(["credentials", "state.json"]);
});
