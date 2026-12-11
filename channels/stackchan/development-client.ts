import { z } from "zod";
import { developmentJobView, type DevelopmentJob } from "./development-jobs";

export class DevelopmentClientError extends Error {
  constructor(readonly code: string) { super("Development service: " + code); }
}
async function boundedJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new DevelopmentClientError("invalid_response");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) throw new DevelopmentClientError("response_too_large");
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally { await reader.cancel(); }
}
export class DevelopmentClient {
  private readonly url: URL;
  constructor(url: string, private readonly token: string, readonly projectId: string) {
    this.url = new URL(url);
    if (this.url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(this.url.hostname) ||
        this.url.username || this.url.password || this.url.pathname !== "/" || this.url.search || this.url.hash ||
        !/^[A-Za-z0-9_-]{32,128}$/.test(token) || !/^[a-z][a-z0-9-]{0,31}$/.test(projectId))
      throw new Error("Development service must use explicit loopback settings and its own token");
  }
  private async request(path: string, body?: unknown) {
    try {
      const response = await fetch(new URL(path, this.url), { method: body === undefined ? "GET" : "POST",
      redirect: "error", signal: AbortSignal.timeout(5000), headers: {
        Authorization: "Bearer " + this.token, ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      }, body: body === undefined ? undefined : JSON.stringify(body) });
      const value = await boundedJson(response);
      if (!response.ok) {
        const error = z.object({ error: z.enum(["unauthorized", "unknown_project", "not_ready", "busy", "conflict",
          "closed", "missing", "cancelled", "invalid_request", "too_large", "not_found", "unavailable"]) }).strict().safeParse(value);
        throw new DevelopmentClientError(error.success ? error.data.error : "invalid_response");
      }
      return value;
    } catch (error) {
      if (error instanceof DevelopmentClientError) throw error;
      throw new DevelopmentClientError("unavailable");
    }
  }
  async status() {
    return z.object({ ready: z.boolean(), busy: z.boolean(), projects: z.array(z.string()).max(8) }).strict()
      .parse(await this.request("/status"));
  }
  async submit(requestId: string, deviceId: string, text: string) {
    return z.object({ job: developmentJobView }).strict()
      .parse(await this.request("/jobs", { requestId, deviceId, text, projectId: this.projectId })).job;
  }
  async latest(deviceId: string) {
    if (!/^[0-9a-f]{12}$/.test(deviceId)) throw new Error("Invalid development device");
    return z.object({ job: developmentJobView.nullable(),
      phase: z.enum(["editing", "testing", "building", "publishing"]).nullable() }).strict()
      .parse(await this.request("/jobs?deviceId=" + deviceId));
  }
  async cancel(job: DevelopmentJob) {
    return z.object({ job: developmentJobView }).strict()
      .parse(await this.request("/jobs/" + job.id + "/cancel", { deviceId: job.deviceId })).job;
  }
  async cancelAdmission(requestId: string, deviceId: string) {
    z.object({ cancelled: z.literal(true) }).strict().parse(await this.request("/admissions/cancel", { requestId, deviceId }));
  }
}
