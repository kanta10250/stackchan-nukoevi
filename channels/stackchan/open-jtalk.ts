import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "./child-command";

export type OpenJtalkOptions = {
  command?: string[];
  dictionary?: string;
  voice?: string;
  speed?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
};

// Debian supplies this default NIT ATR503 M001 voice under CC BY 3.0.
// Its attribution and license are installed with hts-voice-nitech-jp-atr503-m001.
export async function synthesizeOpenJtalk(text: string, options: OpenJtalkOptions = {}): Promise<Uint8Array> {
  if (!text.trim() || text.includes("\0") || Buffer.byteLength(text) > 24000)
    throw new Error("Open JTalk text must be 1–24000 bytes without NUL");
  const speed = options.speed ?? 1;
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2)
    throw new Error("Open JTalk speed must be 0.5–2");
  const directory = mkdtempSync(join(tmpdir(), "stackchan-open-jtalk-"));
  const output = join(directory, "speech.wav");
  try {
    await runCommand([
      ...(options.command ?? ["/usr/bin/open_jtalk"]),
      "-x", options.dictionary ?? "/var/lib/mecab/dic/open-jtalk/naist-jdic",
      "-m", options.voice ?? "/usr/share/hts-voice/nitech-jp-atr503-m001/nitech_jp_atr503_m001.htsvoice",
      "-r", String(speed), "-ow", output,
    ], { input: text + "\n", timeoutMs: options.timeoutMs ?? 15000, maxBytes: 65536, signal: options.signal });
    const stat = statSync(output);
    if (!stat.isFile() || stat.size <= 44 || stat.size > 16 * 1024 * 1024)
      throw new Error("Open JTalk returned empty or oversized audio");
    const audio = readFileSync(output);
    if (audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE")
      throw new Error("Open JTalk returned invalid WAV audio");
    return new Uint8Array(audio);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
