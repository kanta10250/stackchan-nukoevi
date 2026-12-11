import type { DevelopmentClient } from "./development-client";
import { DevelopmentClientError } from "./development-client";
import type { DevelopmentJob } from "./development-jobs";

type Client = Pick<DevelopmentClient, "status" | "submit" | "latest" | "cancel" | "cancelAdmission">;
const deviceKey = (value: string) => {
  const id = value.replace(/[:-]/g, "").toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(id)) throw new Error("Invalid development device");
  return id;
};
const statusQuestion = /^(?:開発の?状況|アプリの進捗)(?:を)?(?:教えて(?:ください)?|確認して|は|どう)?[。？?！!]*$/;
const phaseText = { editing: "アプリのコードを作っているよ。", testing: "アプリの動作を確認しているよ。",
  building: "iPhoneで使える形にまとめているよ。", publishing: "プレビューを更新しているよ。" };
export class DevelopmentBridge {
  private readonly armed = new Map<string, number>();
  private readonly watched = new Map<string, string>();
  private readonly admissions = new Map<string, { requestId: string; done: Promise<DevelopmentJob> }>();
  private readonly cancelling = new Map<string, Promise<{ ready: boolean; armed: boolean }>>();
  constructor(private readonly client: Client, private readonly now = Date.now) {}

  async control(action: "arm" | "disarm" | "cancel" | "status", deviceId: string) {
    const device = deviceKey(deviceId);
    if (action === "disarm") { this.armed.delete(device); return { ready: false, armed: false }; }
    if (action === "cancel") {
      this.armed.delete(device);
      const previous = this.cancelling.get(device);
      if (previous) return previous;
      const stopping = this.stop(device);
      this.cancelling.set(device, stopping);
      try { return await stopping; }
      finally { if (this.cancelling.get(device) === stopping) this.cancelling.delete(device); }
    }
    const status = await this.client.status();
    if (action === "arm") {
      for (const [id, expires] of this.armed) if (expires <= this.now()) this.armed.delete(id);
      if (status.busy || this.admissions.has(device) || this.cancelling.has(device)) throw new DevelopmentClientError("busy");
      if (!status.ready) throw new DevelopmentClientError("not_ready");
      if (this.armed.size >= 8 && !this.armed.has(device)) throw new DevelopmentClientError("busy");
      this.armed.set(device, this.now() + 60000);
    }
    return { ready: status.ready, armed: (this.armed.get(device) ?? 0) > this.now(), busy: status.busy };
  }

  async speech(requestId: string, deviceId: string, text: string): Promise<string | undefined> {
    let device: string;
    try { device = deviceKey(deviceId); } catch { return undefined; }
    if (statusQuestion.test(text.replace(/\s/g, ""))) return this.progress(device);
    const expires = this.armed.get(device);
    if (!expires) return undefined;
    this.armed.delete(device);
    if (expires <= this.now()) return "開発依頼の待ち時間が過ぎたよ。もう一度、本体の開発ボタンを押してね。";
    let admission: Promise<DevelopmentJob> | undefined;
    try {
      // Admission belongs to the job, not the microphone socket's AbortSignal.
      admission = this.client.submit(requestId, device, text);
      this.admissions.set(device, { requestId, done: admission });
      const job = await admission;
      if (this.watched.size >= 16 && !this.watched.has(device)) this.watched.delete(this.watched.keys().next().value!);
      this.watched.set(device, job.id);
      return "開発の依頼を受け付けたよ。作業中も会話できるよ。進捗は「開発状況を教えて」で確認してね。";
    } catch (error) {
      return error instanceof DevelopmentClientError && error.code === "busy"
        ? "別の開発が進行中だよ。終わってからもう一度依頼してね。"
        : "開発の依頼を受け付けられなかったよ。会話はこのままできるよ。";
    } finally { if (this.admissions.get(device)?.done === admission) this.admissions.delete(device); }
  }

  private async stop(device: string) {
    const pending = this.admissions.get(device);
    // Persist cancellation before a delayed admission can be accepted. This
    // also covers a lost HTTP response without trusting a guessed job ID.
    if (pending) await this.client.cancelAdmission(pending.requestId, device);
    const { job } = await this.client.latest(device);
    if (job && ["running", "cancelling"].includes(job.state)) await this.client.cancel(job);
    return { ready: true, armed: false };
  }

  private async progress(device: string) {
    try {
      const { job, phase } = await this.client.latest(device);
      if (!job) return "まだ開発の依頼は受け付けていないよ。";
      if (job.state === "running") return phase ? phaseText[phase] : "ラズパイで開発を進めているよ。";
      if (job.state === "cancelling") return "開発を安全に停止しているよ。";
      return this.resultText(job);
    } catch { return "いま開発状況を確認できないよ。"; }
  }

  async completions(deliver: (deviceId: string, text: string) => Promise<boolean>) {
    for (const [device, id] of this.watched) {
      const { job } = await this.client.latest(device);
      if (!job || job.id !== id) { this.watched.delete(device); continue; }
      if (["running", "cancelling"].includes(job.state)) continue;
      const delivered = await deliver(device, this.resultText(job));
      if (delivered && this.watched.get(device) === id) this.watched.delete(device);
    }
  }
  private resultText(job: DevelopmentJob) {
    if (job.state === "succeeded") return "アプリの開発が終わったよ。iPhoneのプレビューで確認できるよ。";
    if (job.state === "cancelled") return "開発を停止したよ。";
    if (job.state === "interrupted") return "前回の開発は再起動で中断したよ。自動では再実行していないよ。";
    return job.errorCode === "timeout" ? "開発は制限時間に達したため停止したよ。" : "開発を完了できなかったよ。プレビューの状態を確認してね。";
  }
}
