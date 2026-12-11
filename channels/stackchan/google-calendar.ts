import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { writePrivate } from "./private-state";
import { boundedJson } from "./bounded-json";
import { calendarTimeZone, validateCalendarAction, type CalendarCreation } from "./calendar-contract";

export const calendarScope = "https://www.googleapis.com/auth/calendar.events.owned";
export const calendarCredentialMaxBytes = 16 * 1024;
export const calendarRequestTimeoutMs = 10 * 1000;
const tokenRefreshSkewMs = 30 * 1000;
// Fetch one extra event to announce more results without reading every page aloud.
const spokenEventLimit = 5;
const eventFetchLimit = spokenEventLimit + 1;
export const calendarCredentialsSchema = z.object({
  client_id: z.string().min(1).max(512), client_secret: z.string().min(1).max(512),
  refresh_token: z.string().min(1).max(4096),
}).strict();
export type CalendarCredentials = z.infer<typeof calendarCredentialsSchema>;
export type CalendarFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export class CalendarError extends Error {
  constructor(readonly code: "not_configured" | "authorization" | "unavailable" | "invalid_response" | "conflict") {
    super(`Calendar operation failed (${code})`);
  }
}
export function readCalendarCredentials(path: string) {
  if (!existsSync(path)) throw new CalendarError("not_configured");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > calendarCredentialMaxBytes || (stat.mode & 0o077) ||
      (process.getuid && stat.uid !== process.getuid())) throw new CalendarError("not_configured");
  try { return calendarCredentialsSchema.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch { throw new CalendarError("not_configured"); }
}

const tokenSchema = z.object({ access_token: z.string().min(1).max(8192),
  expires_in: z.number().int().min(30).max(86400), token_type: z.literal("Bearer"),
  refresh_token: z.string().min(1).max(4096).optional() });
const eventSchema = z.object({ id: z.string().min(1).max(1024), summary: z.string().max(2048).optional(),
  status: z.enum(["confirmed", "tentative", "cancelled"]).optional(),
  start: z.object({ date: z.iso.date().optional(), dateTime: z.iso.datetime({ offset: true }).optional() }),
  end: z.object({ date: z.iso.date().optional(), dateTime: z.iso.datetime({ offset: true }).optional() }),
}).refine((event) => Boolean((event.start.date || event.start.dateTime) && (event.end.date || event.end.dateTime)));
export type CalendarEvent = z.infer<typeof eventSchema>;
export class GoogleCalendar {
  private token?: { value: string; expires: number };
  private refreshing?: Promise<string>;
  private credentialStamp?: string;
  constructor(private readonly options: { credentialsPath: string; fetch?: CalendarFetch; now?: () => number }) {}
  private now() { return this.options.now?.() ?? Date.now(); }
  private credentials() {
    const credentials = readCalendarCredentials(this.options.credentialsPath);
    const stamp = createHash("sha256").update(JSON.stringify(credentials)).digest("hex");
    // Reauthorizing another account requires a restart, which also clears all
    // pending voice confirmations. Never reuse a previous account's token.
    if (this.credentialStamp && this.credentialStamp !== stamp) throw new CalendarError("authorization");
    this.credentialStamp = stamp;
    return credentials;
  }
  configured() { try { this.credentials(); return true; } catch { return false; } }
  private async accessToken() {
    const credentials = this.credentials();
    if (this.token && this.token.expires > this.now() + tokenRefreshSkewMs) return this.token.value;
    if (this.refreshing) return this.refreshing;
    const work = (async () => {
      const response = await (this.options.fetch ?? fetch)("https://oauth2.googleapis.com/token", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(calendarRequestTimeoutMs),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...credentials, grant_type: "refresh_token" }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        const temporaryFailure = response.status === 429 || response.status >= 500;
        throw new CalendarError(temporaryFailure ? "unavailable" : "authorization");
      }
      const token = tokenSchema.parse(await boundedJson(response));
      this.credentials();
      if (token.refresh_token) {
        const rotated = { ...credentials, refresh_token: token.refresh_token };
        writePrivate(this.options.credentialsPath, JSON.stringify(rotated));
        this.credentialStamp = createHash("sha256").update(JSON.stringify(rotated)).digest("hex");
      }
      this.token = { value: token.access_token, expires: this.now() + token.expires_in * 1000 };
      return token.access_token;
    })();
    this.refreshing = work;
    try { return await work; }
    catch (error) { throw error instanceof CalendarError ? error : new CalendarError("unavailable"); }
    finally { if (this.refreshing === work) this.refreshing = undefined; }
  }
  private async request(path: string, init: RequestInit, signal?: AbortSignal) {
    signal?.throwIfAborted();
    try {
      const token = await this.accessToken();
      signal?.throwIfAborted();
      const response = await (this.options.fetch ?? fetch)(`https://www.googleapis.com/calendar/v3/calendars/primary/events${path}`, {
        ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(calendarRequestTimeoutMs)]) : AbortSignal.timeout(calendarRequestTimeoutMs),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401) this.token = undefined;
        throw new CalendarError([401, 403].includes(response.status) ? "authorization" : response.status === 409 ? "conflict" : "unavailable");
      }
      return await boundedJson(response);
    } catch (error) { throw error instanceof CalendarError ? error : new CalendarError("unavailable"); }
  }
  async list(from: string, to: string, signal?: AbortSignal) {
    validateCalendarAction({ kind: "list", from, to }, this.now());
    const query = new URLSearchParams({ timeMin: from, timeMax: to, singleEvents: "true", orderBy: "startTime",
      maxResults: String(eventFetchLimit), timeZone: calendarTimeZone, fields: "items(id,summary,start,end,status),nextPageToken" });
    try {
      const result = z.object({ items: z.array(eventSchema).max(eventFetchLimit).optional(), nextPageToken: z.string().max(4096).optional() })
        .parse(await this.request("?" + query, { method: "GET" }, signal));
      const events = (result.items ?? []).filter((event) => event.status !== "cancelled");
      return { events: events.slice(0, spokenEventLimit), more: events.length > spokenEventLimit || Boolean(result.nextPageToken) };
    } catch (error) { throw error instanceof CalendarError ? error : new CalendarError("invalid_response"); }
  }
  async create(id: string, event: CalendarCreation, signal?: AbortSignal): Promise<CalendarEvent> {
    if (!/^[0-9a-f]{32,64}$/.test(id)) throw new CalendarError("invalid_response");
    validateCalendarAction(event, this.now());
    let result: unknown;
    try {
      result = await this.request("?sendUpdates=none&fields=id,summary,start,end,status", { method: "POST",
        body: JSON.stringify({ id, summary: event.title,
          start: { dateTime: event.start, timeZone: calendarTimeZone },
          end: { dateTime: event.end, timeZone: calendarTimeZone } }) }, signal);
    } catch (error) {
      if (!(error instanceof CalendarError) || error.code !== "conflict") throw error;
      result = await this.request("/" + id + "?fields=id,summary,start,end,status", { method: "GET" }, signal);
    }
    try {
      const stored = eventSchema.parse(result);
      if (stored.id !== id || stored.summary !== event.title || stored.status === "cancelled" ||
          Date.parse(stored.start.dateTime ?? "") !== Date.parse(event.start) ||
          Date.parse(stored.end.dateTime ?? "") !== Date.parse(event.end)) throw new Error("Different event");
      return stored;
    } catch { throw new CalendarError("invalid_response"); }
  }
}
