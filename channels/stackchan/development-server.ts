import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DevelopmentJobs } from "./development-jobs";
import { createDevelopmentHandler } from "./development-http";
import { codexDevelopmentReady, launchDevelopmentTask, loadDevelopmentSettings, stopDevelopmentUnits } from "./development-runtime";

async function main() {
  const settings = loadDevelopmentSettings();
  const token = process.env.YONARO_DEVELOPMENT_TOKEN ?? "";
  // A supervisor restart must stop the previous job's cgroup before reopening admission.
  await stopDevelopmentUnits();
  const jobs = new DevelopmentJobs(settings.stateDir, (job, signal) => launchDevelopmentTask(settings, job, signal));
  const phases = z.object({ phase: z.enum(["editing", "testing", "building", "publishing"]) }).strict();
  const handler = createDevelopmentHandler({
    jobs, token, projectIds: settings.projects.map((project) => project.id),
    ready: async () => settings.enabled && await codexDevelopmentReady(),
    phase: (id) => {
      const path = join(settings.stateDir, "requests", id + ".progress.json");
      if (!existsSync(path)) return undefined;
      const bytes = readFileSync(path);
      if (bytes.byteLength > 1024) return undefined;
      return phases.parse(JSON.parse(bytes.toString())).phase;
    },
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 18081, maxRequestBodySize: 16384,
    fetch: (request, server) => handler(request, server.requestIP(request)?.address ?? "") });
  console.log("Development supervisor listening on loopback; content logging disabled");
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    void (async () => {
      await server.stop(true);
      await jobs.close();
      await stopDevelopmentUnits();
      process.exit(0);
    })().catch(() => process.exit(1));
  });
}

if (import.meta.main) await main().catch(() => {
  console.error("Development supervisor could not start; private state and diagnostics omitted");
  process.exitCode = 1;
});
