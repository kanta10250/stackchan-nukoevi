import { z } from "zod";

export const calendarTimeZone = "Asia/Tokyo";
const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;
export const calendarLimits = {
  titleChars: 120,
  listRangeMs: 31 * dayMs,
  eventDurationMs: 7 * dayMs,
  // One year, including leap years. A short grace period tolerates clock skew
  // while the user listens to and confirms the proposed start time.
  historyAndHorizonMs: 366 * dayMs,
  creationClockSkewMs: 5 * 60 * 1000,
  japanOffsetMs: 9 * hourMs,
} as const;
const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+09:00$/).refine((value) => {
  const time = Date.parse(value);
  // Compare the local date/time portion, excluding its fixed +09:00 suffix.
  const localDateTimeChars = "YYYY-MM-DDTHH:mm:ss".length;
  return Number.isFinite(time) && new Date(time + calendarLimits.japanOffsetMs).toISOString().slice(0, localDateTimeChars) === value.slice(0, localDateTimeChars);
}, "Invalid calendar date");
const title = z.string().trim().min(1).max(calendarLimits.titleChars).refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
export const calendarActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("list"), from: timestamp, to: timestamp }).strict(),
  z.object({ kind: z.literal("create"), title, start: timestamp, end: timestamp }).strict(),
]);
export type CalendarAction = z.infer<typeof calendarActionSchema>;
export type CalendarCreation = Extract<CalendarAction, { kind: "create" }>;
// Keep the CLI's output schema structural. Date rollover, time ranges and
// authorization are checked on the server even when the model follows this schema.
export const calendarActionJsonSchema = { anyOf: [
  { type: "null" },
  { type: "object", additionalProperties: false,
    properties: { kind: { type: "string", enum: ["list"] }, from: { type: "string" }, to: { type: "string" } },
    required: ["kind", "from", "to"] },
  { type: "object", additionalProperties: false,
    properties: { kind: { type: "string", enum: ["create"] }, title: { type: "string" }, start: { type: "string" }, end: { type: "string" } },
    required: ["kind", "title", "start", "end"] },
] };

export function validateCalendarAction(input: unknown, now = Date.now()): CalendarAction {
  const action = calendarActionSchema.parse(input);
  const start = Date.parse(action.kind === "list" ? action.from : action.start);
  const end = Date.parse(action.kind === "list" ? action.to : action.end);
  const oldestStart = now - (action.kind === "list" ? calendarLimits.historyAndHorizonMs : calendarLimits.creationClockSkewMs);
  const maximumDuration = action.kind === "list" ? calendarLimits.listRangeMs : calendarLimits.eventDurationMs;
  if (end <= start || start < oldestStart || end > now + calendarLimits.historyAndHorizonMs || end - start > maximumDuration)
    throw new Error("Calendar dates are outside the supported range");
  return action;
}

export function calendarDateText(value: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("ja-JP", { timeZone: calendarTimeZone,
    year: "numeric", month: "numeric", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit", hour12: false })
    .formatToParts(new Date(value)).map(({ type, value }) => [type, value]));
  return `${parts.year}年${parts.month}月${parts.day}日（${parts.weekday}）${parts.hour}時${parts.minute}分`;
}
