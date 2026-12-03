import { writeFileSync } from "node:fs";

const [mode, report, ...args] = process.argv.slice(2);
const output = args[args.indexOf("-ow") + 1];
const input = await Bun.stdin.text();
writeFileSync(report, JSON.stringify({ args, output, input }));
if (mode === "hang") await Bun.sleep(60000);
if (mode === "failed") process.exit(2);
const wav = Buffer.alloc(44 + 3200);
if (mode !== "invalid") {
  wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(3200, 40);
}
writeFileSync(output, wav);
