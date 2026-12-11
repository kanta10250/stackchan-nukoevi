// A streaming limit also bounds responses without a Content-Length header.
export const externalJsonMaxBytes = 64 * 1024;

export async function boundedJson(response: Response, limit = externalJsonMaxBytes): Promise<unknown> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("JSON byte limit must be a positive integer");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Remote JSON response had no body");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Remote JSON response exceeded its limit");
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { throw new Error("Remote JSON response was invalid or too large"); }
  finally {
    try { await reader.cancel(); }
    catch { throw new Error("Remote JSON response could not be closed"); }
  }
}
