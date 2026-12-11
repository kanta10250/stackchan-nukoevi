import { createServer, type Server, type Socket } from "node:net";
import { Aedes } from "aedes";
import { mqttTopicAllowed } from "./mqtt-access";
import { normalizeAddress, sameSecret } from "./relay-security";

type MqttBrokerEvent = {
  type: string;
  clientId?: string;
  topics?: string[];
  ts: string;
};
type ClientRole = "device" | "relay";

export class EmbeddedMqttBroker {
  private broker?: Aedes;
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private readonly clients = new Set<string>();
  private readonly subscriptions = new Map<string, string[]>();
  private readonly events: MqttBrokerEvent[] = [];

  constructor(private readonly options: {
    host: string;
    port: number;
    topicPrefix: string;
    deviceToken: string;
    adminToken: string;
    allowedAddresses: string[];
    log: (message: string) => void;
  }) {}

  status() {
    return {
      brokerClients: Array.from(this.clients),
      brokerSubscriptions: Object.fromEntries(Array.from(this.subscriptions, ([id, topics]) => [id, [...topics]])),
      recentBrokerEvents: this.events.map((event) => ({ ...event, topics: event.topics ? [...event.topics] : undefined })),
    };
  }

  deviceIds() {
    return Array.from(this.clients).filter((id) => id.startsWith("nukoevi-stackchan-"))
      .map((id) => id.slice("nukoevi-stackchan-".length).replace(/[:-]/g, "").toLowerCase())
      .filter((id) => /^[0-9a-f]{12}$/.test(id));
  }

  private record(event: Omit<MqttBrokerEvent, "ts">) {
    this.events.push({ ...event, ts: new Date().toISOString() });
    if (this.events.length > 40) this.events.shift();
  }

  async start(): Promise<number> {
    if (this.broker) throw new Error("MQTT broker is already started");
    const broker = await Aedes.createBroker();
    this.broker = broker;
    this.configureAccess(broker);
    this.observe(broker);
    const server = createServer((socket) => {
      if (!this.options.allowedAddresses.includes(normalizeAddress(socket.remoteAddress))) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
      broker.handle(socket);
    });
    this.server = server;
    server.maxConnections = 8;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.options.port, this.options.host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
    } catch (error) {
      await this.close();
      throw error;
    }
    server.on("error", () => this.options.log("MQTT broker listener failed"));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("MQTT broker has no TCP address");
    this.options.log(`MQTT broker listening: ${this.options.host}:${address.port}`);
    return address.port;
  }

  private configureAccess(broker: Aedes) {
    const roles = new WeakMap<object, ClientRole>();
    broker.authenticate = (client, username, password, callback) => {
      const role: ClientRole | undefined = username === "stackchan-device" ? "device"
        : username === "stackchan-relay" ? "relay" : undefined;
      const token = role === "device" ? this.options.deviceToken : this.options.adminToken;
      const accepted = Boolean(role && sameSecret(password?.toString() ?? "", token));
      if (accepted && role) roles.set(client, role);
      callback(null, accepted);
    };
    broker.authorizePublish = (client, packet, callback) => {
      const role = client ? roles.get(client) : undefined;
      const allowed = role && packet.payload.length <= 65536 &&
        mqttTopicAllowed(role, "publish", packet.topic, this.options.topicPrefix);
      callback(allowed ? null : new Error("MQTT publication denied"));
    };
    broker.authorizeSubscribe = (client, subscription, callback) => {
      const role = roles.get(client);
      const allowed = role && mqttTopicAllowed(role, "subscribe", subscription.topic, this.options.topicPrefix);
      callback(allowed ? null : new Error("MQTT subscription denied"), allowed ? subscription : null);
    };
  }

  private observe(broker: Aedes) {
    broker.on("client", (client) => {
      const clientId = client?.id ?? "unknown";
      this.clients.add(clientId);
      this.record({ type: "client.connected", clientId });
      this.options.log(`MQTT broker client connected: ${clientId}`);
    });
    broker.on("clientDisconnect", (client) => {
      const clientId = client?.id ?? "unknown";
      this.clients.delete(clientId);
      this.subscriptions.delete(clientId);
      this.record({ type: "client.disconnected", clientId });
      this.options.log(`MQTT broker client disconnected: ${clientId}`);
    });
    broker.on("subscribe", (subscriptions, client) => {
      const clientId = client?.id ?? "unknown";
      const topics = subscriptions.map((sub) => sub.topic);
      this.subscriptions.set(clientId, topics);
      this.record({ type: "client.subscribed", clientId, topics });
      this.options.log(`MQTT broker client subscribed: ${clientId} ${topics.join(", ")}`);
    });
    broker.on("unsubscribe", (topics, client) => {
      const clientId = client?.id ?? "unknown";
      this.subscriptions.set(clientId, (this.subscriptions.get(clientId) ?? []).filter((topic) => !topics.includes(topic)));
      this.record({ type: "client.unsubscribed", clientId, topics });
      this.options.log(`MQTT broker client unsubscribed: ${clientId} ${topics.join(", ")}`);
    });
    broker.on("publish", (packet, client) => {
      const topic = packet?.topic ?? "";
      if (!["input/text", "output/text", "output/audio/opus"].some((suffix) =>
        topic === `${this.options.topicPrefix}/${suffix}`)) return;
      this.options.log(`MQTT broker publish: ${client?.id ?? "broker"} ${topic}`);
    });
  }

  async close() {
    const broker = this.broker;
    const server = this.server;
    this.broker = undefined;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (broker) await new Promise<void>((resolve) => broker.close(resolve));
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
