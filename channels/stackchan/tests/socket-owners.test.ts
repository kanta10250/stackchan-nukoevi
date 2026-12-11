import { expect, test } from "bun:test";
import { canonicalDeviceId } from "../device-identity";
import { SocketOwners } from "../socket-owners";

test("device identity accepts MAC spelling changes and rejects forged identifiers", () => {
  for (const value of ["00:11:22:AA:BB:CC", "00-11-22-aa-bb-cc", "001122aabbcc"])
    expect(canonicalDeviceId(value)).toBe("001122aabbcc");
  for (const value of ["001122aabbcc-extra", "device/001122aabbcc", "", "00:11:22:aa:bb:zz"])
    expect(canonicalDeviceId(value)).toBe("");
});

test("reconnecting replaces the old socket and its delayed close preserves the new one", () => {
  const owners = new SocketOwners();
  let closes = 0;
  const previous = { data: { deviceId: "00:11:22:AA:BB:CC", kind: "audio" }, close: () => { closes++; } };
  const current = { ...previous, data: { deviceId: "001122aabbcc", kind: "audio" } };
  owners.claim(previous);
  owners.claim(current);
  expect(closes).toBe(1);
  expect(owners.current(previous)).toBe(false);
  owners.release(previous);
  expect(owners.current(current)).toBe(true);
  owners.release(current);
  expect(owners.current(current)).toBe(false);
});
