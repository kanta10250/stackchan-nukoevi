import { appendFileSync } from "node:fs";

// Loaded only by the relay integration test. Production keeps Google's fixed origins.
const originalFetch = globalThis.fetch;
const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "object" && "url" in input ? input.url : String(input));
  if (url.href === "https://oauth2.googleapis.com/token")
    return Response.json({ access_token: "fixture-access", expires_in: 3600, token_type: "Bearer" });
  if (url.origin !== "https://www.googleapis.com") return originalFetch(input, init);
  if (url.pathname !== "/calendar/v3/calendars/primary/events")
    throw new Error("Unexpected Google Calendar route");
  if (new Headers(init?.headers).get("authorization") !== "Bearer fixture-access")
    throw new Error("Unexpected Google Calendar authorization");
  const insertion = init?.method === "POST";
  if (insertion) {
    const body = JSON.parse(String(init?.body));
    appendFileSync(process.env.STACKCHAN_TEST_GOOGLE_LOG!, JSON.stringify(body) + "\n");
    return Response.json({ ...body, status: "confirmed" });
  }
  return Response.json({ items: [{ id: "fixture-event", summary: "サンプル予定",
    start: { date: "2026-12-12" }, end: { date: "2026-12-13" } }] });
};
globalThis.fetch = Object.assign(mockFetch, { preconnect: originalFetch.preconnect });
