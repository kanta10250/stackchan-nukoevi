import { expect, test } from "bun:test";
import { TurnCoordinator } from "../turn-coordinator";

const identity = { deviceId: "device", connectionId: "socket-a", sessionId: "session" };
const reply = (text: string) => ({ text, speechHandled: false });

test("MAC aliases share pending ownership before STT arrives", async () => {
  const turns = new TurnCoordinator();
  try {
    const notification = turns.begin({ ...identity, deviceId: "441bf6e283d8" });
    expect(turns.pending("44:1B:F6:E2:83:D8")).toBe(true);
    const microphone = turns.begin({ ...identity, deviceId: "44:1B:F6:E2:83:D8" });
    expect(turns.current(notification)).toBe(false);
    expect(turns.pending("441bf6e283d8")).toBe(true);
    await turns.run(microphone, 1000, async () => reply("speech"));
    expect(turns.pending("441bf6e283d8")).toBe(false);
  } finally { turns.close(); }
});

test("new speech settles old pending work as cancelled and clears its timeout", async () => {
  const turns = new TurnCoordinator();
  try {
    const a = turns.begin(identity);
    let oldSignal: AbortSignal | undefined;
    const resultA = turns.run(a, 20, (signal) => {
      oldSignal = signal;
      return new Promise(() => {});
    });
    await Promise.resolve();
    const b = turns.begin(identity);
    expect((await resultA).kind).toBe("cancelled");
    expect(oldSignal?.aborted).toBe(true);
    expect(await turns.run(b, 1000, async () => reply("B"))).toMatchObject({ kind: "reply", text: "B" });
    await Bun.sleep(40);
    expect(turns.current(b)).toBe(true);
    expect(turns.find(a.requestId)).toBeUndefined();
  } finally { turns.close(); }
});

test("late success and failure cannot settle or close the next turn", async () => {
  const turns = new TurnCoordinator();
  try {
    const a = turns.begin(identity);
    let finish!: (value: ReturnType<typeof reply>) => void;
    const result = turns.run(a, 1000, () => new Promise((resolve) => { finish = resolve; }));
    await Promise.resolve();
    let closes = 0;
    turns.schedule(a, () => closes++, 15);
    const b = turns.begin({ ...identity, connectionId: "socket-b" });
    finish(reply("old result"));
    expect((await result).kind).toBe("cancelled");
    turns.cancelConnection("socket-a");
    await Bun.sleep(30);
    expect(closes).toBe(0);
    expect(turns.current(b)).toBe(true);
  } finally { turns.close(); }
});

test("a token dispatches STT once; another device is independent", async () => {
  const turns = new TurnCoordinator();
  try {
    const token = turns.begin(identity);
    let calls = 0;
    const work = async () => { calls++; return reply("one"); };
    expect((await turns.run(token, 1000, work)).kind).toBe("reply");
    expect((await turns.run(token, 1000, work)).kind).toBe("cancelled");
    turns.begin({ ...identity, deviceId: "another" });
    expect(calls).toBe(1);
    expect(turns.current(token)).toBe(true);
  } finally { turns.close(); }
});

test("timeout is a terminal failure and aborts provider work", async () => {
  const turns = new TurnCoordinator();
  try {
    const token = turns.begin(identity);
    let signal: AbortSignal | undefined;
    const result = await turns.run(token, 10, (value) => { signal = value; return new Promise(() => {}); });
    expect(result).toMatchObject({ kind: "failed", code: "timeout" });
    expect(signal?.aborted).toBe(true);
  } finally { turns.close(); }
});

test("provider rejection is observed after cancellation", async () => {
  const turns = new TurnCoordinator();
  const token = turns.begin(identity);
  let reject!: (error: Error) => void;
  const result = turns.run(token, 1000, () => new Promise((_, fail) => { reject = fail; }));
  await Promise.resolve();
  turns.close();
  reject(new Error("late failure"));
  expect((await result).kind).toBe("cancelled");
});
