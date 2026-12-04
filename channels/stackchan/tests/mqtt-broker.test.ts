import { expect, test } from "bun:test";
import mqtt from "mqtt";
import { EmbeddedMqttBroker } from "../mqtt-broker";

test("embedded broker requires credentials, enforces subscriptions and releases its port", async () => {
  const broker = new EmbeddedMqttBroker({ host: "127.0.0.1", port: 0, topicPrefix: "nukoevi", deviceToken: "d".repeat(43), adminToken: "a".repeat(43), allowedAddresses: ["127.0.0.1"], log: () => {} });
  const port = await broker.start();
  const url = `mqtt://127.0.0.1:${port}`;
  let client: Awaited<ReturnType<typeof mqtt.connectAsync>> | undefined;
  try {
    await expect(mqtt.connectAsync(url, { reconnectPeriod: 0, connectTimeout: 1000 })).rejects.toThrow();
    client = await mqtt.connectAsync(url, { username: "stackchan-device", password: "d".repeat(43),
      clientId: "nukoevi-stackchan-44:1B:F6:E2:83:D8", reconnectPeriod: 0, connectTimeout: 1000 });
    const grants = await client.subscribeAsync("nukoevi/output/text");
    expect(grants[0].qos).not.toBe(128);
    expect(broker.status().brokerClients).toContain(client.options.clientId!);
    expect(broker.deviceIds()).toEqual(["441bf6e283d8"]);
    await expect(client.subscribeAsync("nukoevi/#")).rejects.toThrow();
  } finally {
    await client?.endAsync(true);
    await broker.close();
  }
  // A fresh broker can bind the exact port after shutdown.
  const next = new EmbeddedMqttBroker({ host: "127.0.0.1", port, topicPrefix: "nukoevi", deviceToken: "d".repeat(43), adminToken: "a".repeat(43), allowedAddresses: ["127.0.0.1"], log: () => {} });
  try { expect(await next.start()).toBe(port); } finally { await next.close(); }
}, 5000);
