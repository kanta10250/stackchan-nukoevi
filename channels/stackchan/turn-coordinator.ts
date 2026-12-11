import { randomUUID } from "node:crypto";
import { canonicalDeviceId } from "./device-identity";

const deviceKey = (value: string) => canonicalDeviceId(value) || value;

export type TurnToken = Readonly<{
  requestId: string;
  deviceId: string;
  sessionId: string;
  connectionId: string;
  generation: number;
}>;
export type AssistantOutcome =
  | { kind: "reply"; token: TurnToken; text: string; speechHandled: boolean }
  | { kind: "cancelled"; token: TurnToken }
  | { kind: "failed"; token: TurnToken; code: "timeout" | "provider" };
type Entry = {
  token: TurnToken;
  controller: AbortController;
  outputController: AbortController;
  dispatched: boolean;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  resolve?: (outcome: AssistantOutcome) => void;
  delayed: Set<ReturnType<typeof setTimeout>>;
};

export class TurnCoordinator {
  private readonly devices = new Map<string, Entry>();
  private generation = 0;

  begin(identity: Omit<TurnToken, "requestId" | "generation">): TurnToken {
    this.cancelDevice(identity.deviceId);
    const token = Object.freeze({ ...identity, requestId: `turn-${randomUUID()}`, generation: ++this.generation });
    this.devices.set(deviceKey(token.deviceId), { token, controller: new AbortController(), outputController: new AbortController(), dispatched: false, settled: false, delayed: new Set() });
    return token;
  }

  current(token: TurnToken) { return this.devices.get(deviceKey(token.deviceId))?.token === token; }
  outputSignal(token: TurnToken) {
    const entry = this.devices.get(deviceKey(token.deviceId));
    return entry?.token === token ? entry.outputController.signal : AbortSignal.abort();
  }
  pending(deviceId: string) { return this.devices.get(deviceKey(deviceId))?.settled === false; }
  find(requestId: string) {
    return Array.from(this.devices.values()).find((entry) => entry.token.requestId === requestId)?.token;
  }

  run(token: TurnToken, timeoutMs: number,
    work: (signal: AbortSignal) => Promise<{ text: string; speechHandled: boolean }>): Promise<AssistantOutcome> {
    const entry = this.devices.get(deviceKey(token.deviceId));
    if (!entry || entry.token !== token || entry.dispatched)
      return Promise.resolve({ kind: "cancelled", token });
    entry.dispatched = true;
    return new Promise((resolve) => {
      entry.resolve = resolve;
      entry.timer = setTimeout(() => {
        this.settle(entry, { kind: "failed", token, code: "timeout" });
        entry.controller.abort();
      }, timeoutMs);
      // Own both success and rejection even when cancellation wins the race.
      Promise.resolve().then(() => {
        if (!this.current(token) || entry.controller.signal.aborted) throw new Error("Turn cancelled");
        return work(entry.controller.signal);
      }).then(
        (reply) => this.settle(entry, { kind: "reply", token, ...reply }),
        () => this.settle(entry, { kind: "failed", token, code: "provider" }),
      );
    });
  }

  cancelDevice(deviceId: string) {
    const entry = this.devices.get(deviceKey(deviceId));
    if (!entry) return;
    this.devices.delete(deviceKey(deviceId));
    for (const timer of entry.delayed) clearTimeout(timer);
    this.settle(entry, { kind: "cancelled", token: entry.token });
    entry.controller.abort();
    entry.outputController.abort();
  }

  cancelConnection(connectionId: string) {
    for (const entry of this.devices.values()) {
      if (entry.token.connectionId === connectionId) this.cancelDevice(entry.token.deviceId);
    }
  }

  close() { for (const device of this.devices.keys()) this.cancelDevice(device); }

  async wait<T>(token: TurnToken, promise: Promise<T>): Promise<T> {
    const entry = this.devices.get(deviceKey(token.deviceId));
    return new Promise<T>((resolve, reject) => {
      const signal = entry?.token === token ? entry.outputController.signal : undefined;
      const cancel = () => reject(new Error("Turn cancelled"));
      if (!signal || signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
      promise.then(resolve, reject).finally(() => signal?.removeEventListener("abort", cancel));
    });
  }

  schedule(token: TurnToken, callback: () => void, delayMs: number) {
    const entry = this.devices.get(deviceKey(token.deviceId));
    if (!entry || entry.token !== token) return;
    const timer = setTimeout(() => {
      entry.delayed.delete(timer);
      if (this.current(token)) callback();
    }, delayMs);
    entry.delayed.add(timer);
  }

  private settle(entry: Entry, outcome: AssistantOutcome) {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    entry.resolve?.(outcome);
    entry.resolve = undefined;
  }
}
