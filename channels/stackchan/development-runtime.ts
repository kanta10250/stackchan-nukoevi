import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { z } from "zod";
import { CodexAssistant } from "./codex-assistant";
import { runCommand } from "./child-command";
import { DevelopmentCleanupError, developmentRequest, type DevelopmentRequest } from "./development-jobs";
import { privateDirectory, writePrivate } from "./private-state";

export const developmentSettings = z.object({
  version: z.literal(1), enabled: z.boolean(),
  stateDir: z.string().startsWith("/home/yonaro-dev/.local/state/"),
  releasesDirectory: z.literal("/srv/yonaro-dev/releases"),
  projects: z.array(z.object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    workspaceDir: z.string().startsWith("/srv/yonaro-dev/workspaces/"),
  }).strict()).min(1).max(8),
}).strict();
export type DevelopmentSettings = z.infer<typeof developmentSettings>;
const jobId = z.string().regex(/^job-[0-9a-f-]{36}$/);
const taskInput = developmentRequest.extend({ id: jobId }).strict();
const codexBinary = "/usr/local/lib/yonaro/codex";
const publisher = "/usr/local/lib/yonaro/publish-app-preview.py";
const taskBinary = "/usr/local/lib/yonaro/development-task.js";

export function assertDevelopmentInputs(workspace: string) {
  let entries = 0, bytes = 0;
  const walk = (directory: string, depth: number) => {
    if (depth > 4) throw new Error("Development input nesting limit exceeded");
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name), stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error("Linked development inputs are not allowed");
      // These directories are masked by read-only empty mounts in the builder.
      if (depth === 0 && [".git", ".codex", ".tmp"].includes(entry.name) && stat.isDirectory()) continue;
      if ((entry.name.startsWith(".") && entry.name !== ".gitignore") || /\.(pem|key)$/i.test(entry.name))
        throw new Error("Private files must stay outside the development workspace");
      if (++entries > 128) throw new Error("Development input count limit exceeded");
      if (stat.isDirectory()) walk(path, depth + 1);
      else {
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("Development inputs must be regular files");
        bytes += stat.size;
        if (bytes > 16 * 1024 * 1024) throw new Error("Development input byte limit exceeded");
      }
    }
  };
  walk(workspace, 0);
}

export function pruneDevelopmentRequests(directory: string, retainedIds: string[]) {
  privateDirectory(directory);
  const retained = new Set(retainedIds.map((id) => jobId.parse(id)));
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const match = /^(job-[0-9a-f-]{36})(?:\.progress|\.result)?\.json$/.exec(entry.name);
    if (match && !retained.has(match[1]) && (entry.isFile() || entry.isSymbolicLink()))
      unlinkSync(join(directory, entry.name));
  }
}

export function pruneIncompleteReleases(directory: string) {
  const uid = process.getuid?.();
  if (uid === undefined || lstatSync(directory).isSymbolicLink()) throw new Error("Invalid release cleanup owner");
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name), stat = lstatSync(path);
    if (stat.uid !== uid) continue;
    if (/^\.staging-[0-9a-f]{32}$/.test(entry.name) && stat.isDirectory() && !stat.isSymbolicLink())
      rmSync(path, { recursive: true });
    else if (/^\.current-[0-9a-f]{32}$/.test(entry.name) && stat.isSymbolicLink()) unlinkSync(path);
  }
}

export function loadDevelopmentSettings() {
  const file = "/etc/yonaro-development/projects.json";
  if (lstatSync(file).isSymbolicLink() || readFileSync(file).byteLength > 16384)
    throw new Error("Invalid development settings file");
  return developmentSettings.parse(JSON.parse(readFileSync(file, "utf8")));
}

export function projectWorkspace(settings: DevelopmentSettings, id: string) {
  const project = settings.projects.find((entry) => entry.id === id);
  if (!project) throw new Error("Unregistered development project");
  if (lstatSync(project.workspaceDir).isSymbolicLink()) throw new Error("Linked workspace is not allowed");
  const workspace = realpathSync(project.workspaceDir);
  const distance = relative(realpathSync("/srv/yonaro-dev/workspaces"), workspace);
  if (distance !== project.id || workspace !== project.workspaceDir)
    throw new Error("Workspace must be a registered direct directory");
  const storage = statfsSync(workspace);
  if (storage.bsize * storage.blocks > 512 * 1024 * 1024)
    throw new Error("Development workspace must use its bounded filesystem");
  return workspace;
}

export function developmentEnvironment(): NodeJS.ProcessEnv {
  if (!process.getuid || process.getuid() === 0) throw new Error("Development commands must never run as root");
  const home = homedir(), runtime = "/run/user/" + process.getuid();
  return { PATH: "/usr/local/lib/yonaro:/usr/bin:/bin", HOME: home, LANG: "C.UTF-8",
    XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runtime + "/bus" };
}

export function containerArguments(workspace: string, image: string, name: string) {
  if (!/^[0-9a-f]{64}$/.test(image) || !/^yonaro-build-[0-9a-f-]{36}$/.test(name))
    throw new Error("Invalid isolated build identity");
  // Podman 5.4.2: keep conmon and the payload in the owning systemd job's
  // cgroup. Its aggregate limits cover the model, builder and their children.
  // https://docs.podman.io/en/stable/markdown/podman-run.1.html#cgroups-how
  return ["podman", "--cgroup-manager=cgroupfs", "run", "--cgroups=disabled", "--rm", "--name", name,
    "--pull=never", "--network=none", "--read-only", "--log-driver=none", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--userns=keep-id", "--http-proxy=false", "--tmpfs=/tmp:rw,nosuid,nodev,size=64m",
    "--tmpfs=/workspace/.git:ro,nosuid,nodev,size=1m", "--tmpfs=/workspace/.codex:ro,nosuid,nodev,size=1m",
    "--tmpfs=/workspace/.tmp:ro,nosuid,nodev,size=1m",
    "--volume", workspace + ":/workspace:rw", "--workdir=/workspace",
    "--env", "BUN_RUNTIME_TRANSPILER_CACHE_PATH=/tmp/transpiler", image];
}

export async function codexDevelopmentReady() {
  if (!existsSync(join(homedir(), ".codex/auth.json"))) return false;
  try {
    await runCommand([codexBinary, "login", "status"], { cwd: "/", env: developmentEnvironment(),
      timeoutMs: 5000, maxBytes: 4096 });
    return true;
  } catch { return false; }
}

export async function executeDevelopmentTask(settings: DevelopmentSettings, input: unknown, signal: AbortSignal) {
  if (!settings.enabled) throw new Error("Development execution is disabled");
  const task = taskInput.parse(input);
  const workspace = projectWorkspace(settings, task.projectId);
  assertDevelopmentInputs(workspace);
  if (signal.aborted) throw new Error("Development task cancelled");
  const codexState = privateDirectory(join(settings.stateDir, "projects", task.projectId, "codex"));
  const assistant = new CodexAssistant({ stateDir: codexState, workspaceDir: workspace, developerMode: true,
    timeoutMs: 480000, interruptTimeoutMs: 3000,
    readOnlyRoots: ["/usr/local/lib/yonaro"], privateRoots: [join(homedir(), ".codex"), settings.stateDir,
      "/home/kanchan", "/etc/yonaro-development", settings.releasesDirectory,
      "/run/user", "/run/dbus"] });
  let container: string | undefined;
  const environment = developmentEnvironment();
  const phase = (value: string) => writePrivate(join(settings.stateDir, "requests", task.id + ".progress.json"),
    JSON.stringify({ phase: value }));
  const command = (args: string[], timeoutMs: number) => runCommand(args, {
    cwd: workspace, env: environment, timeoutMs, maxBytes: 131072, signal,
  });
  try {
    phase("editing");
    const prompt = [
      "このラズパイ内の作業ディレクトリだけでWebアプリを開発してください。",
      "Bun 1.4.3・TypeScript・HTML・CSSを使い、外部依存・外部通信・認証情報は不要です。",
      "index.html、app.ts、style.cssを用意し、HTMLから/app.jsと/style.cssを読み込んでください。",
      "インラインscriptやstyle、外部URL、サーバーAPIは使いません。静的なブラウザーアプリです。",
      "振る舞いを確認するBunのテストも用意し、既存ファイルは必要な箇所だけ変更してください。",
      "Git管理領域や設定・権限は変更しません。コミットも行いません。",
      "パスワードやAPIキーをソースやログに書きません。外部APIが必要な要件は制約として説明してください。",
      "カメラ・マイク・位置情報・ServiceWorkerは使いません。入力値を検証し、表示にはtextContent等を使ってください。",
      "依頼内容:", task.text,
    ].join("\n");
    const summary = await assistant.reply(prompt, undefined, signal);
    assistant.close();
    if (signal.aborted) throw new Error("Development task cancelled");
    assertDevelopmentInputs(workspace);
    const pin = z.object({ image: z.string().regex(/^[0-9a-f]{64}$/), bunVersion: z.literal("1.4.3") })
      .passthrough().parse(JSON.parse(readFileSync("/etc/yonaro-development/runtime.json", "utf8")));
    container = "yonaro-build-" + task.id.slice(4);
    const base = containerArguments(workspace, pin.image, container);
    phase("testing");
    await command([...base, "bun", "test"], 60000);
    phase("building");
    await command([...base, "bun", "build", "./app.ts", "--target=browser", "--outdir=./dist"], 60000);
    // Generated package scripts are never executed by the host supervisor.
    await command([...base, "bun", "-e",
      'const fs=require("node:fs"); for(const name of ["index.html","style.css"])fs.copyFileSync(name,"dist/"+name);'], 10000);
    if (signal.aborted) throw new Error("Development task cancelled");
    phase("publishing");
    await command(["python3", publisher, workspace, settings.releasesDirectory, task.id], 10000);
    return { summary };
  } finally {
    assistant.close();
    if (container) {
      await runCommand(["podman", "rm", "--force", "--ignore", "--time=1", container],
        { cwd: "/", env: environment, timeoutMs: 5000, maxBytes: 4096 });
    }
  }
}

export async function stopDevelopmentUnits() {
  const environment = developmentEnvironment();
  const list = await runCommand(["systemctl", "--user", "list-units", "--all", "--plain", "--no-legend",
    "yonaro-job-*.service", "yonaro-cleanup-*.service"],
    { cwd: "/", env: environment, timeoutMs: 5000, maxBytes: 32768 });
  const units = list.split("\n").map((line) => line.trim().split(/\s+/)[0])
    .filter((name) => /^yonaro-(?:job|cleanup)-[0-9a-f-]{36}\.service$/.test(name));
  if (units.length) await runCommand(["systemctl", "--user", "stop", ...units],
    { cwd: "/", env: environment, timeoutMs: 15000, maxBytes: 8192 });
  await cleanupDevelopmentContainers();
}

async function cleanupContainersDirect(id?: string) {
  if (id) jobId.parse(id);
  const environment = developmentEnvironment();
  const list = await runCommand(["podman", "--cgroup-manager=cgroupfs", "ps", "--all", "--format={{.Names}}"],
    { cwd: "/", env: environment, timeoutMs: 5000, maxBytes: 65536 });
  const names = list.trim().split("\n").filter((name) => /^yonaro-build-[0-9a-f-]{36}$/.test(name))
    .filter((name) => !id || name === "yonaro-build-" + id.slice(4));
  if (names.length) await runCommand(["podman", "--cgroup-manager=cgroupfs", "rm", "--force", "--ignore", "--time=1", ...names],
    { cwd: "/", env: environment, timeoutMs: 10000, maxBytes: 8192 });
  pruneIncompleteReleases("/srv/yonaro-dev/releases");
}

async function cleanupDevelopmentContainers(id?: string) {
  if (id) jobId.parse(id);
  const environment = developmentEnvironment();
  // A fresh, fixed helper unit has normal access to the rootless image store;
  // the HTTP supervisor keeps its read-only filesystem and private token.
  await runCommand(["systemd-run", "--user", "--quiet", "--wait", "--pipe", "--collect",
    "--unit=yonaro-cleanup-" + randomUUID(), "--property=NoNewPrivileges=yes", "--property=MemoryMax=256M",
    "--property=CPUQuota=50%", "--property=TasksMax=64", "--property=RuntimeMaxSec=15s",
    "--property=TimeoutStopSec=2s", "--property=KillMode=control-group",
    "--setenv=HOME=" + homedir(), "--setenv=PATH=/usr/local/lib/yonaro:/usr/bin:/bin",
    "--setenv=XDG_RUNTIME_DIR=" + environment.XDG_RUNTIME_DIR,
    "--setenv=DBUS_SESSION_BUS_ADDRESS=" + environment.DBUS_SESSION_BUS_ADDRESS,
    process.execPath, taskBinary, "--cleanup", ...(id ? [id] : [])],
    { cwd: "/", env: environment, timeoutMs: 25000, maxBytes: 8192 });
}

export async function launchDevelopmentTask(settings: DevelopmentSettings, input: DevelopmentRequest & { id: string }, signal: AbortSignal) {
  const task = taskInput.parse(input);
  projectWorkspace(settings, task.projectId);
  const directory = privateDirectory(join(settings.stateDir, "requests"));
  writePrivate(join(directory, task.id + ".json"), JSON.stringify(task));
  const history = z.array(z.object({ id: jobId }).passthrough()).max(100)
    .parse(JSON.parse(readFileSync(join(settings.stateDir, "jobs.json"), "utf8")));
  pruneDevelopmentRequests(directory, [...history.map((job) => job.id), task.id]);
  const environment = developmentEnvironment();
  const unit = "yonaro-" + task.id;
  const present = async () => (await runCommand([
    "systemctl", "--user", "list-units", "--all", "--plain", "--no-legend", unit + ".service",
  ], { cwd: "/", env: environment, timeoutMs: 5000, maxBytes: 4096 })).includes(unit);
  const stop = async () => {
    if (!await present()) return;
    try { await runCommand(["systemctl", "--user", "stop", unit + ".service"], {
      cwd: "/", env: environment, timeoutMs: 15000, maxBytes: 4096,
    }); } catch (error) { if (await present()) throw error; }
  };
  let starting: Promise<string> | undefined;
  let registrationFailed = false;
  let stopping: Promise<unknown> | undefined;
  const abort = () => {
    // Wait for registration before stopping. An early stop of an unloaded unit
    // must never let a job start after the user cancelled it.
    stopping ??= (async () => { await starting?.catch(() => undefined); await stop(); })();
    void stopping.catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) throw new Error("Development task cancelled");
    starting = runCommand(["systemd-run", "--user", "--quiet", "--collect",
      "--unit=" + unit, "--property=MemoryMax=1G", "--property=CPUQuota=100%", "--property=TasksMax=128",
      "--property=OOMPolicy=kill",
      "--property=Type=exec", "--property=StandardOutput=null",
      "--property=NoNewPrivileges=yes", "--property=LimitFSIZE=16M", "--property=RuntimeMaxSec=600",
      "--property=TimeoutStopSec=12s", "--property=KillMode=mixed",
      "--setenv=PATH=/usr/local/lib/yonaro:/usr/bin:/bin", "--setenv=HOME=" + homedir(),
      "--setenv=CODEX_HOME=" + join(homedir(), ".codex"),
      "--setenv=STACKCHAN_CODEX_BIN=" + codexBinary,
      process.execPath, taskBinary, task.id], { cwd: "/", env: environment, timeoutMs: 15000, maxBytes: 8192 });
    try { await starting; } catch (error) { registrationFailed = true; throw error; }
    const deadline = Date.now() + 650000;
    while (await present()) {
      if (signal.aborted) throw new Error("Development task cancelled");
      if (Date.now() >= deadline) throw new Error("Development unit exceeded its deadline");
      await Bun.sleep(250);
    }
    if (signal.aborted) throw new Error("Development task cancelled");
    const output = readFileSync(join(directory, task.id + ".result.json"));
    if (output.byteLength > 8192) throw new Error("Development result exceeded its byte limit");
    return z.object({ summary: z.string().trim().min(1).max(2000) }).strict().parse(JSON.parse(output.toString()));
  } finally {
    signal.removeEventListener("abort", abort);
    if (stopping) await stopping.catch(() => undefined);
    try {
      await stop();
      if (registrationFailed || await present()) throw new DevelopmentCleanupError();
      await cleanupDevelopmentContainers(task.id);
    } catch { throw new DevelopmentCleanupError(); }
  }
}

if (import.meta.main) {
  try {
    if (process.argv[2] === "--cleanup") {
      await cleanupContainersDirect(process.argv[3]);
      process.exit(0);
    }
    const id = jobId.parse(process.argv[2]);
    const settings = loadDevelopmentSettings();
    const input = JSON.parse(readFileSync(join(settings.stateDir, "requests", id + ".json"), "utf8"));
    if (input.id !== id) throw new Error("Job identity mismatch");
    const controller = new AbortController();
    process.once("SIGTERM", () => controller.abort());
    process.once("SIGINT", () => controller.abort());
    const result = await executeDevelopmentTask(settings, input, controller.signal);
    writePrivate(join(settings.stateDir, "requests", id + ".result.json"), JSON.stringify(result));
  } catch {
    console.error("Development task failed; diagnostic content omitted");
    process.exitCode = 1;
  }
}
