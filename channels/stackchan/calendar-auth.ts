import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { calendarCredentialsSchema, calendarScope, calendarCredentialMaxBytes, calendarRequestTimeoutMs, type CalendarFetch } from "./google-calendar";
import { boundedJson } from "./bounded-json";
import { writePrivate } from "./private-state";

const desktopClientSchema = z.object({ installed: z.object({
  client_id: z.string().min(1).max(512), client_secret: z.string().min(1).max(512),
}) });
const authorizationPort = 18765;
const authorizationTimeoutMs = 5 * 60 * 1000;
const oauthStateBytes = 32; // 256-bit unpredictable nonce, unrelated to conversation state.
const pkceVerifierBytes = 48; // Base64url produces a 64-character RFC 7636 verifier.
const authorizationCodeMaxChars = 4096;

export function startCalendarAuthorization(options: { clientId: string; clientSecret: string;
  credentialsPath: string; port?: number; timeoutMs?: number; fetch?: CalendarFetch }) {
  const state = randomBytes(oauthStateBytes).toString("base64url");
  const verifier = randomBytes(pkceVerifierBytes).toString("base64url");
  let settled = false;
  let accepted = false;
  let complete!: () => void;
  let fail!: (error: Error) => void;
  const completed = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
  // The CLI and callers still receive the rejection, including early timeout.
  void completed.catch(() => {});
  const server = Bun.serve({ hostname: "127.0.0.1", port: options.port ?? authorizationPort, maxRequestBodySize: 1024,
    async fetch(request, server) {
      const url = new URL(request.url);
      const address = server.requestIP(request)?.address;
      if (request.method !== "GET" || url.pathname !== "/callback" || request.headers.has("origin") ||
          !["127.0.0.1", "::1"].includes(address ?? "") ||
          request.headers.get("host") !== `127.0.0.1:${server.port}`) return new Response("Not found", { status: 404 });
      const actual = Buffer.from(url.searchParams.get("state") ?? "");
      const expected = Buffer.from(state);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return new Response("Invalid state", { status: 400 });
      if (settled || accepted) return new Response("Authorization already handled", { status: 409 });
      accepted = true;
      const code = url.searchParams.get("code");
      if (url.searchParams.has("error") || !code || code.length > authorizationCodeMaxChars) {
        settled = true;
        fail(new Error("Google authorization was not completed"));
        return new Response("Google authorization was not completed", { status: 400 });
      }
      try {
        const response = await (options.fetch ?? fetch)("https://oauth2.googleapis.com/token", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(calendarRequestTimeoutMs),
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: options.clientId, client_secret: options.clientSecret,
            code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: `http://127.0.0.1:${server.port}/callback` }),
        });
        if (!response.ok) { await response.body?.cancel(); throw new Error("Token exchange failed"); }
        const tokens = z.object({ refresh_token: z.string().min(1).max(4096), scope: z.string().optional() })
          .parse(await boundedJson(response));
        if (tokens.scope && !tokens.scope.split(" ").includes(calendarScope)) throw new Error("Calendar scope was not granted");
        if (settled) throw new Error("Authorization expired");
        writePrivate(options.credentialsPath, JSON.stringify(calendarCredentialsSchema.parse({
          client_id: options.clientId, client_secret: options.clientSecret, refresh_token: tokens.refresh_token,
        })));
        settled = true;
        complete();
        return new Response("Google Calendar connected. You can close this page.", {
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
        });
      } catch {
        if (!settled) { settled = true; fail(new Error("Google authorization could not be saved")); }
        return new Response("Google authorization could not be completed. Check the saved credentials before retrying.", { status: 400 });
      }
    },
  });
  const timer = setTimeout(() => {
    if (!settled) { settled = true; fail(new Error("Google authorization timed out")); }
    void server.stop(true);
  }, options.timeoutMs ?? authorizationTimeoutMs);
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({ client_id: options.clientId, redirect_uri: `http://127.0.0.1:${server.port}/callback`,
    response_type: "code", scope: calendarScope, access_type: "offline", prompt: "consent", state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
  return { url: url.toString(), completed, async close() {
    clearTimeout(timer);
    if (!settled) { settled = true; fail(new Error("Google authorization cancelled")); }
    await server.stop();
  } };
}

if (import.meta.main) {
  const input = process.argv[2];
  if (!input || input === "--help") {
    console.log("Usage: bun calendar-auth.ts /absolute/path/to/desktop-client.json\nRun on the Pi after forwarding port 18765 over SSH. Open the printed URL on your Mac.\nCredentials remain private on the Pi; do not paste tokens or authorization codes into chat.");
    process.exitCode = input === "--help" ? 0 : 1;
  } else {
    let session: ReturnType<typeof startCalendarAuthorization> | undefined;
    try {
      const stat = lstatSync(input);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > calendarCredentialMaxBytes || (stat.mode & 0o077) ||
          (process.getuid && stat.uid !== process.getuid())) throw new Error("Expected private desktop client configuration");
      const { installed } = desktopClientSchema.parse(JSON.parse(readFileSync(input, "utf8")));
      session = startCalendarAuthorization({ clientId: installed.client_id, clientSecret: installed.client_secret,
        credentialsPath: join(homedir(), ".config/stackchan/google-calendar.json") });
      console.log("Open this URL in your browser; keep the SSH port forward running:\n" + session.url);
      await session.completed;
      console.log("Google Calendar connected. Tokens were saved privately; no event was created.");
    } catch {
      console.error("Google Calendar authorization failed. Check the desktop client file, permissions, port forward and account consent.");
      process.exitCode = 1;
    } finally { await session?.close(); }
  }
}
