import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalendarBridge } from "../calendar-bridge";
import { calendarDateText, validateCalendarAction, type CalendarCreation } from "../calendar-contract";
import { GoogleCalendar, calendarScope } from "../google-calendar";
import { startCalendarAuthorization } from "../calendar-auth";
import { writePrivate } from "../private-state";

const roots: string[] = [];
const directory = () => { const path = mkdtempSync(join(tmpdir(), "stackchan-calendar-test-")); roots.push(path); return path; };
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });
const now = Date.parse("2026-12-11T12:00:00+09:00");
const event: CalendarCreation = { kind: "create", title: "面接", start: "2026-12-12T15:00:00+09:00", end: "2026-12-12T15:30:00+09:00" };
const owner = { deviceId: "44:1b:f6:e2:83:d8", connectionId: "connection-one", requestId: "proposal-one" };
const signal = () => new AbortController().signal;

test("calendar validates real dates, bounds and external fields before dispatch", () => {
  expect(validateCalendarAction(event, now)).toEqual(event);
  expect(calendarDateText("2027-01-01T00:30:00+09:00")).toBe("2027年1月1日（金）0時30分");
  for (const input of [{ ...event, start: "2026-02-30T12:00:00+09:00" },
    { ...event, end: event.start }, { ...event, title: "name\ncommand" },
    { ...event, title: "a".repeat(121) }, { ...event, attendees: ["unexpected@example.com"] },
    { ...event, start: "2026-12-12T06:00:00Z" },
    { kind: "list", from: "2026-12-11T00:00:00+09:00", to: "2027-02-01T00:00:00+09:00" }])
    expect(() => validateCalendarAction(input, now)).toThrow();
});

function bridgeFixture() {
  const root = directory();
  let time = now;
  const writes: Array<{ id: string; event: CalendarCreation }> = [];
  const client = { configured: () => true,
    async create(id: string, event: CalendarCreation) { writes.push({ id, event }); return { id, summary: event.title, start: { dateTime: event.start }, end: { dateTime: event.end } }; },
    async list() { return { events: [], more: false }; } };
  const bridge = new CalendarBridge(client, root, () => time);
  return { bridge, client, writes, root, advance: () => { time += 120001; } };
}
test("calendar proposes and reads back before one explicitly confirmed insertion", async () => {
  const { bridge, writes, root } = bridgeFixture();
  expect(await bridge.perform(event, "明日の予定を追加して", owner, signal())).toContain("はい、追加して");
  expect(writes).toHaveLength(0);
  bridge.offered(owner.requestId);
  expect(await bridge.consume("はい、追加して", { ...owner, requestId: "confirmation" }, signal())).toContain("追加したよ");
  expect(writes).toHaveLength(1);
  expect(await bridge.consume("はい、追加して", owner, signal())).toBeUndefined();
  expect(writes).toHaveLength(1);
  const state = join(root, "operations.json");
  expect(statSync(state).mode & 0o777).toBe(0o600);
  expect(readFileSync(state, "utf8")).not.toContain(event.title);
});
test("unoffered, expired, cancelled and different-connection proposals cannot write", async () => {
  for (const variant of ["unoffered", "expired", "disconnected", "wrong-connection", "cancelled", "ambiguous"]) {
    const { bridge, writes, advance } = bridgeFixture();
    await bridge.perform(event, "予定を追加して", owner, signal());
    if (variant !== "unoffered") bridge.offered(owner.requestId);
    if (variant === "expired") advance();
    if (variant === "disconnected") bridge.disconnect(owner.connectionId);
    const requestOwner = variant === "wrong-connection" ? { ...owner, connectionId: "other" } : owner;
    await bridge.consume(variant === "cancelled" ? "キャンセル" : variant === "ambiguous" ? "はい" : "はい、追加して", requestOwner, signal());
    expect(writes).toHaveLength(0);
  }
});
test("calendar rejects stale turns and does not treat model proposals as user authorization", async () => {
  const { bridge, writes } = bridgeFixture();
  expect(await bridge.perform(event, "こんにちは", owner, signal())).toContain("日時と内容");
  const abort = new AbortController(); abort.abort();
  await expect(bridge.perform(event, "予定を追加して", owner, abort.signal)).rejects.toThrow();
  expect(writes).toHaveLength(0);
});
test("a failed confirmed insertion is recorded and never automatically repeated", async () => {
  const { bridge, client, writes, root } = bridgeFixture();
  client.create = async (id, event) => { writes.push({ id, event }); throw new Error("private upstream error"); };
  await bridge.perform(event, "予定を追加して", owner, signal()); bridge.offered(owner.requestId);
  const reply = await bridge.consume("追加して", owner, signal());
  expect(reply).toContain("自動では再登録しない"); expect(reply).not.toContain("private");
  const restart = new CalendarBridge(client, root, () => now);
  expect(await restart.consume("追加して", owner, signal())).toBeUndefined();
  expect(writes).toHaveLength(1);
});

function credentials() {
  const path = join(directory(), "google.json");
  writePrivate(path, JSON.stringify({ client_id: "test-client", client_secret: "private-client-secret", refresh_token: "private-refresh-token" }));
  return path;
}
const responseEvent = (id: string) => ({ id, summary: event.title, status: "confirmed",
  start: { dateTime: event.start }, end: { dateTime: event.end } });
test("Google API uses only the primary calendar and refresh tokens stay off Calendar requests", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const path = credentials();
  const client = new GoogleCalendar({ credentialsPath: path, now: () => now, fetch: (async (input, init) => {
    const url = String(input); calls.push({ url, init: init! });
    expect(init?.redirect).toBe("error");
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "access-only", token_type: "Bearer", expires_in: 3600 });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access-only");
    expect(String(init?.body)).not.toContain("private-refresh-token");
    if (init?.method === "POST") return Response.json(responseEvent("a".repeat(64)));
    return Response.json({ items: [responseEvent("list-event")] });
  }) });
  expect((await client.list("2026-12-12T00:00:00+09:00", "2026-12-13T00:00:00+09:00")).events).toHaveLength(1);
  await client.create("a".repeat(64), event);
  expect(calls.filter((c) => c.url.includes("/token"))).toHaveLength(1);
  const insertion = calls.find((c) => c.init.method === "POST" && c.url.includes("/events"))!;
  expect(insertion.url).toContain("/calendars/primary/events?sendUpdates=none");
  expect(JSON.parse(String(insertion.init.body))).not.toHaveProperty("attendees");
  chmodSync(path, 0o644);
  expect(client.configured()).toBe(false);
});
test("Google retries a duplicate insertion only by reading and checking its exact event", async () => {
  const methods: string[] = [];
  const client = new GoogleCalendar({ credentialsPath: credentials(), now: () => now, fetch: (async (url, init) => {
    if (String(url).includes("/token")) return Response.json({ access_token: "a", token_type: "Bearer", expires_in: 3600 });
    methods.push(init!.method!);
    return init?.method === "POST" ? new Response("private details", { status: 409 }) : Response.json(responseEvent("b".repeat(64)));
  }) });
  await client.create("b".repeat(64), event);
  expect(methods).toEqual(["POST", "GET"]);
});
test("a conflicting event is never reported as a successful insertion", async () => {
  const methods: string[] = [];
  const client = new GoogleCalendar({ credentialsPath: credentials(), now: () => now, fetch: async (url, init) => {
    if (String(url).includes("/token")) return Response.json({ access_token: "a", token_type: "Bearer", expires_in: 3600 });
    methods.push(init!.method!);
    return init?.method === "POST" ? new Response(null, { status: 409 })
      : Response.json({ ...responseEvent("b".repeat(64)), summary: "different event" });
  } });
  await expect(client.create("b".repeat(64), event)).rejects.toThrow("invalid_response");
  expect(methods).toEqual(["POST", "GET"]);
});
test("reauthorizing another account cannot reuse a cached access token or a pending client's identity", async () => {
  const path = credentials();
  let apiCalls = 0;
  const client = new GoogleCalendar({ credentialsPath: path, now: () => now, fetch: async (url) => {
    if (String(url).includes("/token")) return Response.json({ access_token: "account-a", token_type: "Bearer", expires_in: 3600 });
    apiCalls++;
    return Response.json({ items: [] });
  } });
  await client.list("2026-12-12T00:00:00+09:00", "2026-12-13T00:00:00+09:00");
  writePrivate(path, JSON.stringify({ client_id: "test-client", client_secret: "private-client-secret", refresh_token: "account-b-refresh-token" }));
  await expect(client.list("2026-12-12T00:00:00+09:00", "2026-12-13T00:00:00+09:00")).rejects.toThrow("authorization");
  expect(apiCalls).toBe(1);
});
test("invalid API input and a cancelled request never access Google", async () => {
  let calls = 0;
  const client = new GoogleCalendar({ credentialsPath: credentials(), now: () => now, fetch: async () => { calls++; throw new Error("should not run"); } });
  await expect(client.create("bad/id", event)).rejects.toThrow();
  await expect(client.list("not-a-date", event.end)).rejects.toThrow();
  await expect(client.list("2026-12-12T00:00:00+09:00", "2026-12-13T00:00:00+09:00", AbortSignal.abort())).rejects.toThrow();
  expect(calls).toBe(0);
});
test("OAuth rate limiting is temporary unavailability and does not request reauthorization", async () => {
  const client = new GoogleCalendar({ credentialsPath: credentials(), now: () => now,
    fetch: async () => new Response("private upstream response", { status: 429 }) });
  await expect(client.list("2026-12-12T00:00:00+09:00", "2026-12-13T00:00:00+09:00"))
    .rejects.toThrow("unavailable");
});
test("Google authorization uses PKCE and state before storing private offline credentials", async () => {
  const path = join(directory(), "authorized.json");
  let challenge = "", exchanges = 0;
  const session = startCalendarAuthorization({ clientId: "test-client", clientSecret: "private", credentialsPath: path, port: 0,
    fetch: (async (url, init) => {
      expect(String(url)).toBe("https://oauth2.googleapis.com/token");
      const body = init!.body as URLSearchParams;
      expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(challenge);
      exchanges++;
      return Response.json({ refresh_token: "private-refresh-token", scope: calendarScope });
    }) });
  try {
    const url = new URL(session.url); challenge = url.searchParams.get("code_challenge")!;
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe(calendarScope);
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: "wrong", code: "one-time-code" }).toString();
    expect((await fetch(callback)).status).toBe(400); expect(exchanges).toBe(0);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    expect((await fetch(callback)).status).toBe(200); await session.completed;
    expect(exchanges).toBe(1); expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((await fetch(callback)).status).toBe(409);
  } finally { await session.close(); }
});
test("denied calendar scope preserves existing credentials and fails authorization", async () => {
  const path = credentials(), original = readFileSync(path, "utf8");
  const session = startCalendarAuthorization({ clientId: "fixture-client", clientSecret: "private", credentialsPath: path,
    port: 0, fetch: async () => Response.json({ refresh_token: "unexpected-token", scope: "unrelated-scope" }) });
  try {
    const url = new URL(session.url), callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: url.searchParams.get("state")!, code: "one-time-code" }).toString();
    expect((await fetch(callback)).status).toBe(400);
    await expect(session.completed).rejects.toThrow("authorization");
    expect(readFileSync(path, "utf8")).toBe(original);
  } finally { await session.close(); }
});
