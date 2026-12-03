import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { synthesizeOpenJtalk, type OpenJtalkOptions } from "../open-jtalk";

const directories: string[] = [];
function fixture(mode = "valid") {
  const directory = mkdtempSync(join(tmpdir(), "stackchan-jtalk-test-"));
  directories.push(directory);
  const report = join(directory, "report.json");
  const options: OpenJtalkOptions = {
    command: [process.execPath, join(import.meta.dir, "fake-open-jtalk.ts"), mode, report],
    timeoutMs: 2000,
  };
  return { options, report };
}
function assertCleaned(report: string) {
  const data = JSON.parse(readFileSync(report, "utf8"));
  expect(existsSync(dirname(data.output))).toBe(false);
  return data;
}
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

test("Japanese text is passed only over stdin and WAV resources are cleaned", async () => {
  const { options, report } = fixture();
  const text = "こんにちは。'; $(touch should-not-run)";
  const wav = await synthesizeOpenJtalk(text, options);
  expect(Buffer.from(wav).toString("ascii", 0, 4)).toBe("RIFF");
  const data = assertCleaned(report);
  expect(data.input).toBe(text + "\n");
  expect(data.args).not.toContain(text);
});

test("invalid text and speed are rejected before invoking a process", async () => {
  const { options, report } = fixture();
  for (const text of [" ", "a\0b", "あ".repeat(8001)])
    await expect(synthesizeOpenJtalk(text, options)).rejects.toThrow("1–24000 bytes");
  await expect(synthesizeOpenJtalk("test", { ...options, speed: NaN })).rejects.toThrow("speed");
  expect(existsSync(report)).toBe(false);
});

for (const mode of ["failed", "invalid"]) test(`native synthesis ${mode} fails without leaving audio files`, async () => {
  const { options, report } = fixture(mode);
  await expect(synthesizeOpenJtalk("test", options)).rejects.toThrow();
  assertCleaned(report);
});

test("a stalled synthesizer is timed out and cleaned", async () => {
  const { options, report } = fixture("hang");
  await expect(synthesizeOpenJtalk("test", { ...options, timeoutMs: 300 })).rejects.toThrow("timed out");
  assertCleaned(report);
});

test("cancellation stops native synthesis and removes temporary audio", async () => {
  const { options, report } = fixture("hang");
  const abort = new AbortController();
  const result = synthesizeOpenJtalk("test", { ...options, signal: abort.signal }).catch((error: Error) => error);
  const deadline = Date.now() + 1500;
  while (!existsSync(report) && Date.now() < deadline) await Bun.sleep(5);
  abort.abort();
  expect(String(await result)).toContain("canceled");
  assertCleaned(report);
});
