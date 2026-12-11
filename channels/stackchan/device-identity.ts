// Device headers, MQTT client IDs and stored turns may use different MAC spelling.
// Reject non-MAC values here; legacy callers may explicitly keep their own IDs.
export function canonicalDeviceId(value: string): string {
  const macAddress = /^(?:[0-9a-f]{12}|(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2})$/i;
  return macAddress.test(value) ? value.replace(/[:-]/g, "").toLowerCase() : "";
}
