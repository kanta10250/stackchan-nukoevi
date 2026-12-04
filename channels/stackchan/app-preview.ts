import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative } from "node:path";

export type PreviewOptions = { releasesDirectory: string; allowedHosts: string[] };
const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".png": "image/png", ".webp": "image/webp", ".ico": "image/x-icon",
};
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

function inside(directory: string, path: string) {
  const distance = relative(directory, path);
  return distance !== "" && distance !== ".." && !distance.startsWith("../") && !isAbsolute(distance);
}

export function createPreviewHandler(options: PreviewOptions) {
  if (!isAbsolute(options.releasesDirectory) || options.allowedHosts.length === 0 ||
      options.allowedHosts.some((host) => !/^[a-z0-9][a-z0-9.:-]{0,252}$/.test(host)))
    throw new Error("Preview requires an absolute release directory and explicit host names");
  const hosts = new Set(options.allowedHosts);
  const reply = (body: string | Uint8Array | null, status: number, extra: Record<string, string> = {}) =>
    new Response(body, { status, headers: { ...headers, ...extra } });

  return (request: Request): Response => {
    const url = new URL(request.url);
    const host = (request.headers.get("host") ?? url.host).toLowerCase();
    if (!hosts.has(host)) return reply("Forbidden", 403);
    const origin = request.headers.get("origin");
    if (origin && origin !== `https://${host}` && origin !== `http://${host}`) return reply("Forbidden", 403);
    if (request.method !== "GET" && request.method !== "HEAD") return reply("Method not allowed", 405, { Allow: "GET, HEAD" });

    let path: string;
    try { path = decodeURIComponent(url.pathname); }
    catch { return reply("Invalid path", 400); }
    if (path === "/") path = "/index.html";
    const segments = path.slice(1).split("/");
    if (!/^\/[a-zA-Z0-9_./-]+$/.test(path) || segments.some((part) => !part || part.startsWith(".")))
      return reply("Not found", 404);
    const type = mimeTypes[extname(path)];
    if (!type) return reply("Not found", 404);

    let directory: string;
    try {
      const releases = realpathSync(options.releasesDirectory);
      directory = realpathSync(join(releases, "current"));
      if (!inside(releases, directory)) return reply("Unavailable", 503);
    } catch { return reply("Unavailable", 503); }
    try {
      let file = directory;
      for (const segment of segments) {
        file = join(file, segment);
        if (lstatSync(file).isSymbolicLink()) return reply("Not found", 404);
      }
      const resolved = realpathSync(file);
      const stat = statSync(resolved);
      if (!inside(directory, resolved) || !stat.isFile() || stat.size > 2 * 1024 * 1024) return reply("Not found", 404);
      return reply(request.method === "HEAD" ? null : new Uint8Array(readFileSync(resolved)), 200,
        { "Content-Type": type, "Content-Length": String(stat.size) });
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
        return reply("Not found", 404);
      // Do not expose deployment paths or file contents in the response or logs.
      console.error("App preview could not read the selected release");
      return reply("Unavailable", 503);
    }
  };
}

if (import.meta.main) {
  const config = JSON.parse(readFileSync("/etc/yonaro-development/preview.json", "utf8"));
  const fetch = createPreviewHandler(config);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 3000, maxRequestBodySize: 1024, fetch });
  console.log(`App preview listening on loopback port ${server.port}`);
  const stop = () => { void server.stop(true); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
