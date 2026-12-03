import { mock } from "bun:test";

// Only the native synthesizer is replaced; the relay still encodes and sends audio.
mock.module("../open-jtalk", () => ({
  synthesizeOpenJtalk: async (text: string) => {
    const url = new URL(process.env.STACKCHAN_IRODORI_TTS_URL!);
    url.searchParams.set("text", text);
    const result = await (await fetch(url)).json() as { mp3DownloadUrl: string };
    return new Uint8Array(await (await fetch(result.mp3DownloadUrl)).arrayBuffer());
  },
}));
