import { timingSafeEqual } from "node:crypto";

export function sameSecret(actual: string, expected: string) {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return b.length >= 32 && a.length === b.length && timingSafeEqual(a, b);
}

export function normalizeAddress(address = "") { return address.replace(/^::ffff:/, ""); }
export function isLoopback(address: string) {
  return address === "127.0.0.1" || address === "::1";
}

export class RelaySecurity {
  constructor(readonly deviceIp: string, private readonly deviceToken: string, private readonly adminToken: string) {
    for (const token of [deviceToken, adminToken]) {
      if (token && (!/^[A-Za-z0-9_-]{32,128}$/.test(token)))
        throw new Error("Relay tokens must be 32–128 URL-safe characters");
    }
    if (deviceToken && deviceToken === adminToken) throw new Error("Device and admin tokens must differ");
  }

  device(req: Request, address: string) {
    return !req.headers.has("origin") && normalizeAddress(address) === this.deviceIp &&
      sameSecret(req.headers.get("authorization") ?? "", `Bearer ${this.deviceToken}`) && Boolean(this.deviceToken);
  }

  admin(req: Request, address: string) {
    // Browser origins are never accepted, including localhost pages (DNS rebinding/CSRF).
    return !req.headers.has("origin") && sameSecret(req.headers.get("authorization") ?? "", `Bearer ${this.adminToken}`) &&
      Boolean(this.adminToken) && isLoopback(normalizeAddress(address));
  }

  authorize(request: Request, address: string) {
    const path = new URL(request.url).pathname;
    const deviceRoute = ["/camera", "/xiaozhi", "/audio", "/device/approval", "/device/development"].includes(path) || /^\/ota(?:\/activate)?\/?$/.test(path);
    return deviceRoute ? this.device(request, address) : this.admin(request, address);
  }
}
