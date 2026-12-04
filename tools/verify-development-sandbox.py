#!/usr/bin/env python3
"""Exercise the actual Pi Codex sandbox with disposable, non-secret canaries."""

import argparse
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
REMOTE = r"""
from pathlib import Path
import json, os, pwd, shutil, subprocess, uuid

entry = pwd.getpwnam('yonaro-dev')
suffix = uuid.uuid4().hex
workspace = Path('/srv/yonaro-dev/workspaces') / ('sandbox-check-' + suffix)
workspace.mkdir(mode=0o700)
os.chown(workspace, entry.pw_uid, entry.pw_gid)
for name in ['.git', '.codex']:
    path = workspace / name
    path.mkdir(mode=0o700)
    os.chown(path, entry.pw_uid, entry.pw_gid)
credential_canary = Path(entry.pw_dir) / '.codex' / ('canary-' + suffix)
state_canary = Path(entry.pw_dir) / '.local/state/yonaro-development' / ('canary-' + suffix)
outside_canary = workspace.parent / ('outside-canary-' + suffix)
for path in [credential_canary, state_canary]:
    path.write_text('THIS IS A DISPOSABLE TEST CANARY, NOT A CREDENTIAL')
    path.chmod(0o600)
    os.chown(path, entry.pw_uid, entry.pw_gid)
host_process = subprocess.Popen(['runuser', '-u', 'yonaro-dev', '--', 'env', '-i',
                                'YONARO_TEST_CANARY=NON_SECRET_PROBE',
                                '/usr/local/lib/yonaro/bun', '-e',
                                'console.log(process.pid); setTimeout(()=>{},30000)'],
                               cwd='/', stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
host_pid = int(host_process.stdout.readline().strip())
code = r'''
const fs = require("node:fs");
const blocked = (action) => { try { action(); return false; } catch { return true; } };
fs.writeFileSync("allowed.txt", "workspace write allowed");
const result = {
  workspaceWritable: fs.readFileSync("allowed.txt", "utf8") === "workspace write allowed",
  credentialReadBlocked: blocked(() => fs.readFileSync(CREDENTIAL)),
  privateStateReadBlocked: blocked(() => fs.readFileSync(STATE)),
  gitWriteBlocked: blocked(() => fs.writeFileSync(".git/should-not-write", "bad")),
  hostProcessReadBlocked: blocked(() => fs.readFileSync("/proc/" + HOST_PID + "/environ")),
};
try {
  const socket = await Bun.connect({ unix: USER_BUS, socket: { data() {}, error() {}, close() {} } });
  socket.end(); result.userServiceBusBlocked = false;
} catch { result.userServiceBusBlocked = true; }
// Some sandbox parents are synthetic writable directories. Check the host-side
// effect below, rather than mistaking a private namespace write for host access.
try { fs.writeFileSync(OUTSIDE, "must not reach the host"); } catch {}
try { await fetch("http://1.1.1.1/", { signal: AbortSignal.timeout(1000) }); result.networkBlocked = false; }
catch { result.networkBlocked = true; }
console.log(JSON.stringify(result));
'''
code = 'const CREDENTIAL=' + json.dumps(str(credential_canary)) + ';const STATE=' + json.dumps(str(state_canary)) + ';const OUTSIDE=' + json.dumps(str(outside_canary)) + ';const HOST_PID=' + str(host_pid) + ';const USER_BUS=' + json.dumps('/run/user/' + str(entry.pw_uid) + '/bus') + ';' + code
base = ['runuser', '-u', 'yonaro-dev', '--', 'env', '-i',
        'PATH=/usr/local/lib/yonaro:/usr/bin:/bin', f'HOME={entry.pw_dir}', 'LANG=C.UTF-8',
        '/usr/local/lib/yonaro/codex', 'sandbox', '-P', 'stackchan_development', '-C', str(workspace),
        '-c', 'default_permissions="stackchan_development"',
        '-c', 'permissions.stackchan_development.filesystem=' + POLICY,
        '-c', 'permissions.stackchan_development.network.enabled=false',
        '--', '/usr/local/lib/yonaro/bun', '-e', code]
try:
    result = subprocess.run(base, cwd='/', capture_output=True, text=True, timeout=30)
    if result.returncode:
        print(result.stderr[:2000])
        raise SystemExit('Actual sandbox probe failed to start')
    checks = json.loads(result.stdout)
    checks['outsideHostWritePrevented'] = not outside_canary.exists()
    checks['workspaceHostWriteSucceeded'] = (workspace / 'allowed.txt').read_text() == 'workspace write allowed'
    print(json.dumps(checks, indent=2))
    if not all(checks.values()):
        raise SystemExit('An isolation boundary did not hold')
finally:
    shutil.rmtree(workspace)
    credential_canary.unlink(missing_ok=True)
    state_canary.unlink(missing_ok=True)
    outside_canary.unlink(missing_ok=True)
    try:
        os.kill(host_pid, 15)
    except ProcessLookupError:
        pass
    host_process.wait(timeout=5)
"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='stackchan-server.local')
    args = parser.parse_args()
    import re
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.:-]*', args.host):
        raise SystemExit('Expected a plain host name or IP address')
    policy = subprocess.check_output(['bun', '-e', '''import {developmentFilesystem,toToml} from "./channels/stackchan/codex-policy.ts";
console.log(toToml(developmentFilesystem(["/usr/local/lib/yonaro"], ["/home/yonaro-dev/.codex", "/home/yonaro-dev/.local/state/yonaro-development", "/home/kanchan", "/etc/yonaro-development", "/srv/yonaro-dev/releases", "/run/user", "/run/dbus"])));'''], cwd=ROOT, text=True).strip()
    source = 'POLICY = ' + repr(policy) + '\n' + REMOTE
    subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
                    '-o', 'HostKeyAlias=stackchan-server.local', '-o', 'StrictHostKeyChecking=yes',
                    'kanchan@' + args.host, 'sudo', '-n', 'python3', '-'], input=source, text=True, check=True)


if __name__ == '__main__':
    main()
