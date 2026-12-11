import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { privateDirectory, writePrivate } from "./private-state";

export const developmentRequest = z.object({
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/),
  deviceId: z.string().regex(/^[0-9a-f]{12}$/),
  projectId: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  text: z.string().trim().min(1).max(6000).refine((text) => Buffer.byteLength(text) <= 8192),
}).strict();
export type DevelopmentRequest = z.infer<typeof developmentRequest>;
export const admissionIdentity = developmentRequest.pick({ requestId: true, deviceId: true }).strict();
const jobSchema = developmentRequest.extend({
  id: z.string().regex(/^job-[0-9a-f-]{36}$/),
  state: z.enum(["running", "cancelling", "succeeded", "failed", "cancelled", "interrupted"]),
  createdAt: z.number(), updatedAt: z.number(),
  summary: z.string().max(2000).optional(),
  errorCode: z.enum(["runner", "timeout", "restart", "storage", "cleanup"]).optional(),
});
type Job = z.infer<typeof jobSchema>;
export type DevelopmentResult = { summary: string };
export type DevelopmentJob = Omit<Job, "text">;
export const developmentJobView = jobSchema.omit({ text: true }).strict();
export type DevelopmentWork = (job: DevelopmentRequest & { id: string }, signal: AbortSignal) => Promise<DevelopmentResult>;
export class DevelopmentError extends Error {
  constructor(readonly code: "busy" | "conflict" | "closed" | "missing" | "cancelled") { super(code); }
}
export class DevelopmentCleanupError extends Error {
  constructor() { super("Development cleanup could not be confirmed"); }
}
const publicJob = ({ text: _text, ...job }: Job): DevelopmentJob => ({ ...job });

export class DevelopmentJobs {
  private readonly path: string;
  private readonly jobs: Job[];
  private readonly cancellationPath: string;
  private readonly cancellations: Array<z.infer<typeof admissionIdentity>>;
  private active?: { job: Job; controller: AbortController; timer: ReturnType<typeof setTimeout>; done?: Promise<void> };
  private closed = false;

  constructor(stateDirectory: string, private readonly work: DevelopmentWork, private readonly timeoutMs = 600000) {
    this.path = join(privateDirectory(stateDirectory), "jobs.json");
    this.cancellationPath = join(stateDirectory, "cancelled-admissions.json");
    this.cancellations = existsSync(this.cancellationPath)
      ? z.array(admissionIdentity).max(100).parse(JSON.parse(readFileSync(this.cancellationPath, "utf8"))) : [];
    this.jobs = existsSync(this.path)
      ? z.array(jobSchema).max(100).parse(JSON.parse(readFileSync(this.path, "utf8"))) : [];
    for (const job of this.jobs) {
      if (job.state === "running" || job.state === "cancelling") {
        job.state = "interrupted"; job.errorCode = "restart"; job.updatedAt = Date.now();
      }
    }
    this.save();
  }

  latest(deviceId: string) {
    const job = this.jobs.findLast((job) => job.deviceId === deviceId);
    return job ? publicJob(job) : undefined;
  }
  get(id: string, deviceId: string) {
    const job = this.jobs.find((job) => job.id === id && job.deviceId === deviceId);
    return job ? publicJob(job) : undefined;
  }
  busy() { return Boolean(this.active); }
  accepting() { return !this.closed; }

  submit(input: DevelopmentRequest): DevelopmentJob {
    const request = developmentRequest.parse(input);
    if (this.closed) throw new DevelopmentError("closed");
    const previous = this.jobs.find((job) => job.requestId === request.requestId && job.deviceId === request.deviceId);
    if (previous) {
      if (previous.projectId !== request.projectId || previous.text !== request.text) throw new DevelopmentError("conflict");
      return publicJob(previous);
    }
    if (this.cancellations.some((entry) => entry.requestId === request.requestId && entry.deviceId === request.deviceId))
      throw new DevelopmentError("cancelled");
    if (this.active) throw new DevelopmentError("busy");
    const now = Date.now();
    const job: Job = { ...request, id: "job-" + randomUUID(), state: "running", createdAt: now, updatedAt: now };
    this.jobs.push(job);
    while (this.jobs.length > 100) this.jobs.shift();
    this.save();
    const controller = new AbortController();
    const active = { job, controller, timer: setTimeout(() => {
      if (this.active !== active) return;
      job.errorCode = "timeout";
      this.stop(active);
    }, this.timeoutMs), done: undefined as Promise<void> | undefined };
    this.active = active;
    active.done = this.execute(active);
    return publicJob(job);
  }

  cancel(id: string, deviceId: string) {
    const job = this.get(id, deviceId);
    if (!job) throw new DevelopmentError("missing");
    if (this.active?.job.id === id) this.stop(this.active);
    return this.get(id, deviceId)!;
  }

  cancelAdmission(input: z.infer<typeof admissionIdentity>) {
    const identity = admissionIdentity.parse(input);
    const matches = (entry: z.infer<typeof admissionIdentity>) => entry.requestId === identity.requestId && entry.deviceId === identity.deviceId;
    if (!this.cancellations.some(matches)) this.cancellations.push(identity);
    while (this.cancellations.length > 100) this.cancellations.shift();
    try { writePrivate(this.cancellationPath, JSON.stringify(this.cancellations)); }
    catch (error) { this.closed = true; throw error; }
    finally {
      const job = this.jobs.find(matches);
      if (job) this.cancel(job.id, identity.deviceId);
    }
  }

  async close() {
    this.closed = true;
    const active = this.active;
    if (active) { this.stop(active); await active.done; }
  }

  private save() {
    try { writePrivate(this.path, JSON.stringify(this.jobs)); }
    catch (error) { this.closed = true; throw error; }
  }
  private stop(active: NonNullable<DevelopmentJobs["active"]>) {
    if (active.controller.signal.aborted) return;
    active.job.state = "cancelling"; active.job.updatedAt = Date.now();
    try { this.save(); }
    catch { active.job.errorCode = "storage"; }
    finally { active.controller.abort(); }
  }
  private async execute(active: NonNullable<DevelopmentJobs["active"]>) {
    const { job, controller } = active;
    try {
      const { id, requestId, deviceId, projectId, text } = job;
      const result = await this.work({ id, requestId, deviceId, projectId, text }, controller.signal);
      if (!controller.signal.aborted) {
        job.summary = z.string().trim().min(1).max(2000).parse(result.summary);
        job.state = "succeeded";
      }
    } catch (error) {
      if (error instanceof DevelopmentCleanupError) {
        this.closed = true; job.state = "failed"; job.errorCode = "cleanup";
      }
      else if (!controller.signal.aborted) { job.state = "failed"; job.errorCode = "runner"; }
    } finally {
      clearTimeout(active.timer);
      if (controller.signal.aborted) job.state = ["timeout", "storage", "cleanup"].includes(job.errorCode ?? "") ? "failed" : "cancelled";
      job.updatedAt = Date.now();
      // Retain ownership until the runner and its cleanup have actually stopped.
      if (this.active === active) this.active = undefined;
      try { this.save(); }
      catch { job.state = "failed"; job.errorCode = "storage"; job.summary = undefined; }
    }
  }
}
