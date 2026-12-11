import { expect, test } from "bun:test";
import { boundedJson } from "../bounded-json";

test("external JSON is bounded by bytes and malformed content never appears in errors", async () => {
  expect(await boundedJson(Response.json({ text: "日本語" }))).toEqual({ text: "日本語" });
  for (const response of [new Response("private-invalid-json"), new Response(new Uint8Array([0xff])),
    new Response("x".repeat(65537)), new Response(null)]) {
    let message = "";
    try { await boundedJson(response); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("JSON");
    expect(message).not.toContain("private-invalid-json");
  }
});
test("an oversized chunked response is cancelled without reading its remaining data", async () => {
  let cancelled = false;
  const stream = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(100)); },
    cancel() { cancelled = true; } });
  await expect(boundedJson(new Response(stream), 32)).rejects.toThrow("too large");
  expect(cancelled).toBe(true);
  const brokenCleanup = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(100)); },
    cancel() { throw new Error("private upstream details"); } });
  await expect(boundedJson(new Response(brokenCleanup), 32)).rejects.toThrow("JSON response could not be closed");
});
