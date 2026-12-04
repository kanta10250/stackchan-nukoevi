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
import json, os, pwd, secrets, subprocess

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
        temporary.write_text(content)
        temporary.chmod(mode)
        os.replace(temporary, path)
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
        source = 'payload = ' + repr(payload) + '\nENABLE = ' + repr(args.enable) + '\n' + REMOTE
        subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
                        '-o', 'HostKeyAlias=stackchan-server.local', '-o', 'StrictHostKeyChecking=yes',
                        'kanchan@' + args.host, 'sudo', '-n', 'python3', '-'], input=source, text=True, check=True)


if __name__ == '__main__':
    main()
