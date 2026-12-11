#!/usr/bin/env python3
"""Install only the development infrastructure; never supply application code."""

import argparse
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CHANNEL = ROOT / 'channels/stackchan'
REMOTE = r"""
from pathlib import Path
import hashlib, json, os, pwd, secrets, shlex, subprocess, time, urllib.request

def run(*args, capture=False):
    result = subprocess.run(args, check=True, text=True, capture_output=capture, cwd='/')
    return result.stdout.strip() if capture else None

def write(path, content, mode=0o644):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise RuntimeError('Refusing linked deployment file')
    temporary = path.with_name('.' + path.name + '-' + secrets.token_hex(8))
    try:
        with temporary.open('w') as stream:
            stream.write(content)
            stream.flush()
            temporary.chmod(mode)
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)

entry = pwd.getpwnam('yonaro-dev')
state = Path(entry.pw_dir) / '.local/state/yonaro-development'
state.mkdir(parents=True, exist_ok=True, mode=0o700)
os.chown(state, entry.pw_uid, entry.pw_gid)
state.chmod(0o700)
workspace = Path('/srv/yonaro-dev/workspaces/web-app')
if run('findmnt', '-n', '-o', 'FSTYPE', '--target', str(workspace), capture=True) != 'ext4':
    raise RuntimeError('The bounded application filesystem is not mounted')
size = os.statvfs(workspace)
if size.f_frsize * size.f_blocks > 512 * 1024 * 1024:
    raise RuntimeError('Application workspace is not bounded')

for name, text in payload['bundles'].items():
    write('/usr/local/lib/yonaro/' + name, text)
write('/usr/local/lib/yonaro/publish-app-preview.py', payload['publisher'])
runtime_unit = Path('/etc/systemd/system/yonaro-container-runtime.service')
if not runtime_unit.exists():
    command = ['runuser', '-u', 'yonaro-dev', '--', 'env', '-i', 'HOME=' + entry.pw_dir,
               'PATH=/usr/bin:/bin', 'XDG_RUNTIME_DIR=/run/user/' + str(entry.pw_uid),
               'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/' + str(entry.pw_uid) + '/bus']
    containers = json.loads(run(*command, 'podman', 'ps', '--format=json', capture=True))
    if containers:
        raise RuntimeError('Runtime preparation requires existing containers to stop first')
    run(*command, 'podman', 'system', 'migrate')
write(runtime_unit, payload['runtimeUnit'].replace('@UID@', str(entry.pw_uid)))
run('systemctl', 'daemon-reload')
run('systemctl', 'enable', '--now', 'yonaro-container-runtime.service')
projects = Path('/etc/yonaro-development/projects.json')
if projects.exists():
    settings = json.loads(projects.read_text())
    if settings.get('version') != 1 or settings.get('stateDir') != str(state):
        raise RuntimeError('Existing project registry differs; review before replacing')
else:
    settings = {'version': 1, 'enabled': False, 'stateDir': str(state),
                'releasesDirectory': '/srv/yonaro-dev/releases',
                'projects': [{'id': 'web-app', 'workspaceDir': str(workspace)}]}
if ENABLE:
    if 'memory' not in Path('/sys/fs/cgroup/cgroup.controllers').read_text().split():
        raise RuntimeError('The memory controller must be active before enabling development')
    result = subprocess.run(['runuser', '-u', 'yonaro-dev', '--', 'env', '-i',
                             'HOME=' + entry.pw_dir, 'PATH=/usr/local/lib/yonaro:/usr/bin:/bin',
                             '/usr/local/lib/yonaro/codex', 'login', 'status'],
                            capture_output=True, cwd='/', timeout=10)
    if result.returncode:
        raise RuntimeError('Owner authentication is required before enabling development')
    settings['enabled'] = True
write(projects, json.dumps(settings, indent=2) + '\n')
environment = Path('/etc/yonaro-development/worker.env')
if not environment.exists():
    write(environment, 'YONARO_DEVELOPMENT_TOKEN=' + secrets.token_urlsafe(48) + '\n', 0o600)
elif environment.is_symlink() or environment.stat().st_mode & 0o077:
    raise RuntimeError('Development token file is not private')
releases = Path('/srv/yonaro-dev/releases')
os.chown(releases, entry.pw_uid, entry.pw_gid)
releases.chmod(0o755)

mount = run('systemd-escape', '--path', '--suffix=mount', str(workspace), capture=True)
unit = payload['unit'].replace('@UID@', str(entry.pw_uid)).replace('@MOUNT@', mount)
write('/etc/systemd/system/yonaro-development.service', unit)
write('/etc/systemd/system/user-' + str(entry.pw_uid) + '.slice.d/50-yonaro-development.conf',
      '[Slice]\nMemoryMax=3G\nCPUQuota=200%\nTasksMax=384\n')
run('systemd-analyze', 'verify', '/etc/systemd/system/yonaro-development.service')
run('systemctl', 'daemon-reload')
run('systemctl', 'enable', 'yonaro-development.service')
run('systemctl', 'restart', 'yonaro-development.service')
run('systemctl', 'is-active', 'yonaro-development.service')
if CONNECT_RELAY:
    root = Path('/home/kanchan/dev-stack-chan/stackchan-nukoevi/channels/stackchan')
    environment = Path('/home/kanchan/.config/stackchan/relay.env')
    if root.is_symlink() or environment.is_symlink():
        raise RuntimeError('Refusing linked conversation deployment')
    files = payload['relay']
    ledger_path = Path('/etc/yonaro-development/relay-sources.json')
    if ledger_path.is_symlink():
        raise RuntimeError('Refusing a linked source ledger')
    ledger = json.loads(ledger_path.read_text()) if ledger_path.exists() else {}
    originals = {}
    for name, candidate in files.items():
        path = root / name
        if path.is_symlink():
            raise RuntimeError('Refusing linked conversation source')
        originals[name] = path.read_text() if path.exists() else None
        digest = hashlib.sha256(originals[name].encode()).hexdigest() if originals[name] is not None else None
        if originals[name] != candidate and digest != payload['baseline'][name] and digest != ledger.get(name):
            raise RuntimeError('Conversation source differs from the checkout baseline: ' + name)
    original_environment = environment.read_text()
    variables = {}
    for line in original_environment.splitlines():
        if line and not line.startswith('#') and '=' in line:
            name, value = line.split('=', 1)
            parsed = shlex.split(value)
            variables[name] = parsed[0] if len(parsed) == 1 else value
    worker_token = Path('/etc/yonaro-development/worker.env').read_text().strip().split('=', 1)[1]
    if worker_token in [variables.get('STACKCHAN_DEVICE_TOKEN'), variables.get('STACKCHAN_ADMIN_TOKEN')]:
        raise RuntimeError('Development and conversation tokens must differ')
    additions = {'STACKCHAN_DEVELOPMENT_URL': 'http://127.0.0.1:18081',
                 'STACKCHAN_DEVELOPMENT_PROJECT': 'web-app', 'STACKCHAN_DEVELOPMENT_TOKEN': worker_token}
    if variables.get('STACKCHAN_REMOTE_ENABLED') == '1' and not variables.get('STACKCHAN_REMOTE_DEVICE_TOKEN'):
        additions['STACKCHAN_REMOTE_DEVICE_TOKEN'] = secrets.token_urlsafe(48)
    for name, value in additions.items():
        if name in variables and variables[name] != value:
            raise RuntimeError('Existing development relay settings require review')
    if variables.get('STACKCHAN_AGENT_TRANSPORT') != 'codex' or not variables.get('STACKCHAN_ADMIN_TOKEN'):
        raise RuntimeError('Expected the existing authenticated Codex conversation relay')
    account = pwd.getpwnam('kanchan')
    control = ['runuser', '-u', 'kanchan', '--', 'env', '-i', 'HOME=' + account.pw_dir,
               'PATH=/usr/bin:/bin', 'XDG_RUNTIME_DIR=/run/user/' + str(account.pw_uid),
               'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/' + str(account.pw_uid) + '/bus',
               'systemctl', '--user']
    backup = Path('/var/lib/yonaro-development/backups') / ('relay-' + secrets.token_hex(12))
    backup.mkdir(parents=True, mode=0o700)
    write(backup / 'relay.env', original_environment, 0o600)
    for name, original in originals.items():
        if original is not None:
            write(backup / name, original, 0o600)
    try:
        for name, candidate in files.items():
            write(root / name, candidate)
            os.chown(root / name, account.pw_uid, account.pw_gid)
        lines = [line for line in original_environment.splitlines() if line.split('=', 1)[0] not in additions]
        lines += [name + '=' + value for name, value in additions.items()]
        write(environment, '\n'.join(lines) + '\n', 0o600)
        os.chown(environment, account.pw_uid, account.pw_gid)
        run(*control, 'restart', 'stackchan-relay.service')
        request = urllib.request.Request('http://127.0.0.1:18080/health',
                                        headers={'Authorization': 'Bearer ' + variables['STACKCHAN_ADMIN_TOKEN']})
        healthy = False
        for attempt in range(30):
            try:
                health = json.load(urllib.request.urlopen(request, timeout=2))
                healthy = health.get('agentTransport') == 'codex' and health.get('audio', {}).get('provider') in ['open-jtalk', 'voicevox']
                if healthy:
                    break
            except (OSError, ValueError):
                pass
            time.sleep(.2)
        if not healthy:
            raise RuntimeError('Conversation health check failed')
        write(ledger_path, json.dumps({name: hashlib.sha256(candidate.encode()).hexdigest()
                                     for name, candidate in files.items()}, indent=2) + '\n', 0o600)
    except Exception:
        for name, original in originals.items():
            if original is None:
                (root / name).unlink(missing_ok=True)
            else:
                write(root / name, original)
                os.chown(root / name, account.pw_uid, account.pw_gid)
        write(environment, original_environment, 0o600)
        os.chown(environment, account.pw_uid, account.pw_gid)
        run(*control, 'restart', 'stackchan-relay.service')
        raise
    print('Conversation relay connected to the private worker; source and environment backed up.')
print('Development supervisor installed; owner authentication and enablement are separate.')
"""

UNIT = """[Unit]
Description=Yonaro private development supervisor
After=network-online.target user@@UID@.service @MOUNT@ yonaro-container-runtime.service
Requires=user@@UID@.service @MOUNT@ yonaro-container-runtime.service

[Service]
User=yonaro-dev
Group=yonaro-dev
WorkingDirectory=/usr/local/lib/yonaro
Environment=HOME=/home/yonaro-dev
Environment=PATH=/usr/local/lib/yonaro:/usr/bin:/bin
Environment=XDG_RUNTIME_DIR=/run/user/@UID@
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/@UID@/bus
EnvironmentFile=/etc/yonaro-development/worker.env
ExecStart=/usr/local/lib/yonaro/bun /usr/local/lib/yonaro/development-server.js
Restart=on-failure
RestartSec=3
KillMode=control-group
TimeoutStopSec=45
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=/home/yonaro-dev/.local/state/yonaro-development /home/yonaro-dev/.codex
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
IPAddressDeny=any
IPAddressAllow=localhost
MemoryMax=128M
CPUQuota=50%
TasksMax=64

[Install]
WantedBy=multi-user.target
"""

# Only this fixed preparation command may use the OS's newuidmap/newgidmap
# helpers. Generated code runs later with NoNewPrivileges in its own job.
RUNTIME_UNIT = """[Unit]
Description=Prepare Yonaro rootless user namespace before restricted jobs
After=user@@UID@.service
Requires=user@@UID@.service
Before=yonaro-development.service

[Service]
Type=oneshot
User=yonaro-dev
Group=yonaro-dev
WorkingDirectory=/
Environment=HOME=/home/yonaro-dev
Environment=PATH=/usr/bin:/bin
Environment=XDG_RUNTIME_DIR=/run/user/@UID@
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/@UID@/bus
ExecStart=/usr/bin/podman unshare /usr/bin/true
RemainAfterExit=yes
UMask=0077
MemoryMax=128M
CPUQuota=50%
TasksMax=64

[Install]
WantedBy=multi-user.target
"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='stackchan-server.local')
    parser.add_argument('--enable', action='store_true')
    parser.add_argument('--connect-relay', action='store_true')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.:-]*', args.host):
        raise SystemExit('Expected a plain host name or IP address')
    with tempfile.TemporaryDirectory(prefix='yonaro-worker-') as temporary:
        bundles = {}
        for name, source in [('development-server.js', 'development-server.ts'),
                             ('development-task.js', 'development-runtime.ts')]:
            output = Path(temporary) / name
            subprocess.run(['bun', 'build', str(CHANNEL / source), '--target=bun', '--outfile=' + str(output)], check=True)
            bundles[name] = output.read_text()
        payload = {'unit': UNIT, 'runtimeUnit': RUNTIME_UNIT, 'bundles': bundles,
                   'publisher': (ROOT / 'tools/publish-app-preview.py').read_text()}
        if args.connect_relay:
            import hashlib
            names = ['server.ts', 'codex-assistant.ts', 'codex-policy.ts', 'turn-coordinator.ts',
                     'child-command.ts', 'relay-security.ts', 'mqtt-broker.ts', 'development-client.ts',
                     'development-bridge.ts', 'development-jobs.ts', 'voicevox.ts', 'opus-stream.ts',
                     'calendar-contract.ts', 'calendar-bridge.ts', 'google-calendar.ts', 'calendar-auth.ts', 'remote-relay.ts',
                     'bounded-json.ts', 'audio-format.ts', 'device-identity.ts', 'socket-owners.ts', 'private-state.ts']
            payload['relay'] = {name: (CHANNEL / name).read_text() for name in names}
            payload['baseline'] = {}
            for name in names:
                previous = subprocess.run(['git', 'show', 'HEAD:channels/stackchan/' + name], cwd=ROOT, capture_output=True)
                payload['baseline'][name] = hashlib.sha256(previous.stdout).hexdigest() if previous.returncode == 0 else None
        source = 'payload = ' + repr(payload) + '\nENABLE = ' + repr(args.enable) + '\nCONNECT_RELAY = ' + repr(args.connect_relay) + '\n' + REMOTE
        subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
                        '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
                        '-o', 'HostKeyAlias=stackchan-server.local', '-o', 'StrictHostKeyChecking=yes',
                        'kanchan@' + args.host, 'sudo', '-n', 'python3', '-'], input=source, text=True, check=True)


if __name__ == '__main__':
    main()
