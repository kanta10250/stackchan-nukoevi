import { z } from "zod";
import { isLoopback, normalizeAddress, sameSecret } from "./relay-security";
import { mqttTopicAllowed } from "./mqtt-access";
import { canonicalDeviceId } from "./device-identity";

export const remoteDeviceKey = canonicalDeviceId;
export const remoteRelayLimits = {
  requestBytes: 64 * 1024,
  eventEnvelopeBytes: 32 * 1024,
  // Match the firmware's bounded publication queue, before JSON wrapping.
  eventPayloadBytes: 24000,
  eventTextChars: 8000,
} as const;
export function remoteOrigin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error("Remote relay requires an HTTPS origin without credentials or a path");
  return url.origin;
}
type Peer = { data: { deviceId: string; kind: string }; close(code?: number, reason?: string): void; send(data: string): number };

export class RemoteRelay {
  readonly origin: string;
  readonly deviceId: string;
  constructor(private readonly options: { origin: string; deviceId: string; token: string; topicPrefix: string }) {
    this.origin = remoteOrigin(options.origin);
    this.deviceId = remoteDeviceKey(options.deviceId);
    if (!this.deviceId || !/^[A-Za-z0-9_-]{32,128}$/.test(options.token))
      throw new Error("Remote relay requires a fixed device identity and a private device token");
  }
  authorize(request: Request, address: string) {
    if (!isLoopback(normalizeAddress(address)) || request.headers.has("origin") ||
        remoteDeviceKey(request.headers.get("device-id") ?? "") !== this.deviceId ||
        !sameSecret(request.headers.get("authorization") ?? "", `Bearer ${this.options.token}`)) return false;
    const url = new URL(request.url);
    if (url.search) return false;
    const length = request.headers.get("content-length");
    if (length && (!/^\d+$/.test(length) || Number(length) > remoteRelayLimits.requestBytes)) return false;
    const get = ["/xiaozhi", "/audio", "/device/events", "/device/development"];
    const post = ["/device/development", "/ota/", "/ota", "/ota/activate", "/ota/activate/"];
    const allowedRead = request.method === "GET" && [...get, "/ota", "/ota/"].includes(url.pathname);
    const allowedWrite = request.method === "POST" && post.includes(url.pathname);
    return allowedRead || allowedWrite;
  }
  input(raw: string) {
    if (Buffer.byteLength(raw) > remoteRelayLimits.eventEnvelopeBytes) throw new Error("Remote event exceeded its byte limit");
    const message = z.object({ topic: z.string().max(256), payload: z.string().max(remoteRelayLimits.eventPayloadBytes) }).strict().parse(JSON.parse(raw));
    if (Buffer.byteLength(message.payload) > remoteRelayLimits.eventPayloadBytes ||
        !mqttTopicAllowed("device", "publish", message.topic, this.options.topicPrefix)) throw new Error("Remote event topic denied");
    const event = z.object({ type: z.string().min(1).max(64), device_id: z.string().max(64), text: z.string().max(remoteRelayLimits.eventTextChars),
      source: z.string().max(64).optional(), target: z.string().max(64).optional(), role: z.string().max(32).optional(),
      id: z.string().max(128).optional(), ts: z.string().max(64).optional(),
      session_id: z.string().max(256).optional(), channel: z.string().max(64).optional(),
    }).strict().parse(JSON.parse(message.payload));
    if (remoteDeviceKey(event.device_id) !== this.deviceId) throw new Error("Remote event identity denied");
    return { topic: message.topic, event };
  }
  output(event: { device_id?: string }, peer: Peer) {
    return remoteDeviceKey(peer.data.deviceId) === this.deviceId &&
      remoteDeviceKey(event.device_id ?? "") === this.deviceId;
  }
  websocket(path: "/xiaozhi" | "/audio" | "/device/events") {
    return this.origin.replace(/^https:/, "wss:") + path;
  }
}
