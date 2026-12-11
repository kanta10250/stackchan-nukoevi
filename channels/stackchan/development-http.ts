import { z } from "zod";
import { admissionIdentity, DevelopmentError, DevelopmentJobs, developmentRequest } from "./development-jobs";
import { isLoopback, normalizeAddress, sameSecret } from "./relay-security";

type Options = {
  jobs: DevelopmentJobs; token: string; projectIds: string[];
  ready: () => Promise<boolean>;
  phase?: (id: string) => string | undefined;
};
const deviceId = z.string().regex(/^[0-9a-f]{12}$/);
export function createDevelopmentHandler(options: Options) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(options.token)) throw new Error("Invalid development control token");
  const json = (value: unknown, status = 200) => Response.json(value, { status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  const ready = async () => options.jobs.accepting() && await options.ready();
  return async (request: Request, address: string): Promise<Response> => {
    if (!isLoopback(normalizeAddress(address)) || request.headers.has("origin") ||
        !sameSecret(request.headers.get("authorization") ?? "", "Bearer " + options.token))
      return json({ error: "unauthorized" }, 401);
    const url = new URL(request.url);
    try {
      if (url.pathname === "/status" && request.method === "GET")
        return json({ ready: await ready(), busy: options.jobs.busy(), projects: options.projectIds });
      if (url.pathname === "/jobs" && request.method === "GET") {
        const device = deviceId.parse(url.searchParams.get("deviceId"));
        const job = options.jobs.latest(device);
        return json({ job: job ?? null, phase: job?.state === "running" ? options.phase?.(job.id) ?? null : null });
      }
      if (request.method === "POST") {
        const body = await request.arrayBuffer();
        if (body.byteLength > 16384) return json({ error: "too_large" }, 413);
        let input: unknown;
        try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
        catch { return json({ error: "invalid_request" }, 400); }
        if (url.pathname === "/admissions/cancel") {
          options.jobs.cancelAdmission(admissionIdentity.parse(input));
          return json({ cancelled: true });
        }
        if (url.pathname === "/jobs") {
          const value = developmentRequest.parse(input);
          if (!options.projectIds.includes(value.projectId)) return json({ error: "unknown_project" }, 400);
          if (!await ready()) return json({ error: "not_ready" }, 503);
          return json({ job: options.jobs.submit(value) }, 202);
        }
        const cancel = /^\/jobs\/(job-[0-9a-f-]{36})\/cancel$/.exec(url.pathname);
        if (cancel) {
          const value = z.object({ deviceId }).strict().parse(input);
          return json({ job: options.jobs.cancel(cancel[1], value.deviceId) });
        }
      }
      return json({ error: "not_found" }, 404);
    } catch (error) {
      if (error instanceof z.ZodError) return json({ error: "invalid_request" }, 400);
      if (error instanceof DevelopmentError)
        return json({ error: error.code }, error.code === "missing" ? 404 : error.code === "closed" ? 503 : 409);
      return json({ error: "unavailable" }, 503);
    }
  };
}
