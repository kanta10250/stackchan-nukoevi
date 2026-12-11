import { expect, test } from "bun:test";
import { RemoteRelay, remoteOrigin } from "../remote-relay";

const token = "d".repeat(43);
const device = "441bf6e283d8";
const relay = () => new RemoteRelay({ origin: "https://example.tailnet.ts.net:8443", deviceId: device, token, topicPrefix: "nukoevi" });
function request(path: string, method = "GET", headers: Record<string, string> = {}) {
  return new Request("http://127.0.0.1:18082" + path, { method,
    headers: { Authorization: "Bearer " + token, "Device-Id": "44:1B:F6:E2:83:D8", ...headers } });
}
test("remote ingress admits only the fixed authenticated device on exact device routes", () => {
  const gate = relay();
  for (const path of ["/xiaozhi", "/audio", "/device/events", "/device/development"])
    expect(gate.authorize(request(path), "127.0.0.1")).toBe(true);
  expect(gate.authorize(request("/ota/", "POST"), "::1")).toBe(true);
  for (const path of ["/health", "/v1/chat/completions", "/camera", "/debug/stackchan/voice-turn", "/%68ealth", "/xiaozhi?token=secret"])
    expect(gate.authorize(request(path), "127.0.0.1")).toBe(false);
  const rejectedHeaders: Record<string, string>[] = [{ Origin: "http://localhost" }, { Authorization: "Bearer " + "a".repeat(43) },
    { "Device-Id": "441bf6e283d9" }, { "Content-Length": "65537" }];
  for (const headers of rejectedHeaders)
    expect(gate.authorize(request("/xiaozhi", "GET", headers), "127.0.0.1")).toBe(false);
  expect(gate.authorize(request("/audio"), "192.168.0.2")).toBe(false);
});
test("remote events retain topic ACL, identity and byte validation", () => {
  const gate = relay();
  const event = { type: "mic.pressed", device_id: device, text: "start" };
  const frame = (topic = "nukoevi/device/stackchan/state", payload = event) => JSON.stringify({ topic, payload: JSON.stringify(payload) });
  expect(gate.input(frame()).event.type).toBe("mic.pressed");
  for (const input of [frame("nukoevi/output/text"), frame("nukoevi/#"), frame(undefined, { ...event, device_id: "441bf6e283d9" }),
    frame(undefined, { ...event, text: "a".repeat(24001) }), "null", "x".repeat(32769)])
    expect(() => gate.input(input)).toThrow();
  expect(gate.websocket("/audio")).toBe("wss://example.tailnet.ts.net:8443/audio");
  for (const value of ["http://example.com", "https://name:secret@example.com", "https://example.com/health", "https://example.com?key=secret"])
    expect(() => remoteOrigin(value)).toThrow();
});
