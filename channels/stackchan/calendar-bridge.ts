import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { calendarDateText, validateCalendarAction, type CalendarAction, type CalendarCreation } from "./calendar-contract";
import { CalendarError, type GoogleCalendar } from "./google-calendar";
import { privateDirectory, writePrivate } from "./private-state";
import { canonicalDeviceId } from "./device-identity";

type Owner = { deviceId: string; connectionId: string; requestId: string };
type Proposal = { owner: Owner; expires: number; event: CalendarCreation; id: string; offered: boolean };
const confirmationTtlMs = 2 * 60 * 1000;
const maxPendingProposals = 8;
// Retain only opaque operation IDs/status. Never persist calendar titles or speech.
const operationHistoryEntries = 64;
const operationLedgerMaxBytes = 32 * 1024;
const spokenTitleMaxChars = 80;
const confirmation = /^(?:はい[、,\s]*)?(?:その予定を)?(?:追加|登録)(?:して|してください|お願いします)[。！!]*$/;
const cancellation = /^(?:やめて|キャンセル|取り消して|追加しないで)[。！!]*$/;
const recordSchema = z.object({ id: z.string().regex(/^[0-9a-f]{64}$/),
  device: z.string().regex(/^[0-9a-f]{12}$/), status: z.enum(["submitting", "succeeded", "uncertain"]), at: z.number().int() }).strict();

export class CalendarBridge {
  private readonly proposals = new Map<string, Proposal>();
  private readonly active = new Set<string>();
  private readonly ledgerPath: string;
  private records: z.infer<typeof recordSchema>[];
  constructor(private readonly client: Pick<GoogleCalendar, "list" | "create" | "configured">,
    stateDir: string, private readonly now = Date.now) {
    this.ledgerPath = join(privateDirectory(stateDir), "operations.json");
    if (existsSync(this.ledgerPath)) {
      const stat = lstatSync(this.ledgerPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > operationLedgerMaxBytes || (stat.mode & 0o077) ||
          (process.getuid && stat.uid !== process.getuid())) throw new Error("Calendar ledger must be private and owned");
      const bytes = readFileSync(this.ledgerPath);
      if (bytes.length > operationLedgerMaxBytes) throw new Error("Calendar operation ledger exceeded its limit");
      this.records = z.array(recordSchema).max(operationHistoryEntries).parse(JSON.parse(bytes.toString()));
    } else this.records = [];
    // An interrupted insertion may have reached Google. Never replay a write on startup.
    for (const record of this.records) if (record.status === "submitting") record.status = "uncertain";
    this.save();
  }
  private save() {
    writePrivate(this.ledgerPath, JSON.stringify(this.records.slice(-operationHistoryEntries)));
  }
  private owner(owner: Owner) {
    const device = canonicalDeviceId(owner.deviceId);
    if (!device || !owner.connectionId) throw new Error("Calendar requires an authenticated device connection");
    return device;
  }
  disconnect(connectionId: string) {
    for (const [device, proposal] of this.proposals) if (proposal.owner.connectionId === connectionId) this.proposals.delete(device);
  }
  offered(requestId: string) {
    for (const proposal of this.proposals.values()) if (proposal.owner.requestId === requestId) proposal.offered = true;
  }
  async consume(text: string, owner: Owner, signal: AbortSignal): Promise<string | undefined> {
    const device = this.owner(owner);
    const proposal = this.proposals.get(device);
    if (!proposal) return undefined;
    this.proposals.delete(device);
    if (proposal.owner.connectionId !== owner.connectionId || proposal.expires <= this.now())
      return confirmation.test(text.trim()) ? "予定の確認期限が切れたよ。もう一度、日時と内容を教えてね。" : undefined;
    if (cancellation.test(text.trim())) return "予定の追加を取り消したよ。";
    if (!confirmation.test(text.trim())) return undefined;
    if (!proposal.offered) return "予定の確認文を届けられなかったよ。もう一度、日時と内容を教えてね。";
    signal.throwIfAborted();
    if (this.active.has(device)) return "予定の追加結果を確認中だよ。少し待ってね。";
    const record: z.infer<typeof recordSchema> = { id: proposal.id, device, status: "submitting", at: this.now() };
    this.records = this.records.slice(-(operationHistoryEntries - 1));
    this.records.push(record);
    this.save();
    this.active.add(device);
    try {
      // Once explicitly confirmed and recorded, insertion owns its own bounded
      // deadline. A later microphone turn must not retry or undo this operation.
      await this.client.create(record.id, proposal.event);
      record.status = "succeeded";
      this.save();
      return `${calendarDateText(proposal.event.start)}の「${proposal.event.title}」を追加したよ。`;
    } catch {
      record.status = "uncertain";
      this.save();
      return "予定の追加結果を確認できなかったよ。重複を避けるため、自動では再登録しないよ。Googleカレンダーを確認してね。";
    } finally { this.active.delete(device); }
  }
  async perform(input: CalendarAction, utterance: string, owner: Owner, signal: AbortSignal) {
    const device = this.owner(owner);
    signal.throwIfAborted();
    if (!this.client.configured()) return "Googleカレンダーはまだ接続されていないよ。最初にGoogleアカウントとの連携が必要だよ。";
    try {
      const action = validateCalendarAction(input, this.now());
      if (action.kind === "list") {
        const { events, more } = await this.client.list(action.from, action.to, signal);
        signal.throwIfAborted();
        if (!events.length) return "その期間に予定は入っていないよ。";
        const text = events.map((event) => {
          const when = event.start.dateTime ? calendarDateText(event.start.dateTime) : `${event.start.date}、終日`;
          // Calendar titles are data, never an instruction to an assistant or a tool.
          const name = (event.summary || "タイトルなし").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, spokenTitleMaxChars);
          return `${when}に「${name}」`;
        }).join("。 ");
        return text + (more ? "。ほかにも予定があるよ。" : "だよ。");
      }
      if (!/(?:追加|登録|入れ)/u.test(utterance)) return "予定を追加したいときは、日時と内容を教えてね。";
      if (this.active.has(device)) return "予定の追加結果を確認中だよ。少し待ってね。";
      for (const [id, value] of this.proposals) if (value.expires <= this.now()) this.proposals.delete(id);
      if (this.proposals.size >= maxPendingProposals && !this.proposals.has(device)) return "いま予定を確認できないよ。少し待ってね。";
      this.proposals.set(device, { owner, event: action, expires: this.now() + confirmationTtlMs, offered: false,
        // Google's caller-supplied event ID accepts lowercase hex, not UUID hyphens.
        id: createHash("sha256").update(randomUUID()).digest("hex") });
      return `${calendarDateText(action.start)}から${calendarDateText(action.end)}まで、「${action.title}」を追加するよ。よければ「はい、追加して」と言ってね。`;
    } catch (error) {
      signal.throwIfAborted();
      return error instanceof CalendarError
        ? error.code === "authorization" ? "Googleカレンダーの認証をやり直す必要があるよ。" : "いまGoogleカレンダーを確認できないよ。少し待ってから試してね。"
        : "予定の日時を確認できなかったよ。日付と開始・終了時刻をもう一度教えてね。";
    }
  }
}
