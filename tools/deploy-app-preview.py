#!/usr/bin/env python3
"""Deploy only the preview infrastructure; application sources stay on the Pi."""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
CHANNEL = ROOT / 'channels/stackchan'

REMOTE = r'''
from pathlib import Path
import json, os, shutil, subprocess, uuid

def run(*arguments, capture=False):
    result = subprocess.run(arguments, check=True, text=True, capture_output=capture, cwd='/')
    return result.stdout.strip() if capture else None

def write(path, text, mode=0o644):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise RuntimeError('Refusing linked deployment file')
    path.write_text(text)
    path.chmod(mode)

root = Path('/srv/yonaro-dev')
binary = Path('/usr/local/lib/yonaro/bun')
source_binary = Path('/home/kanchan/.bun/bin/bun')
if run(str(source_binary), '--version', capture=True) != '1.4.3':
    raise RuntimeError('The source Bun runtime must match 1.4.3')
temporary = binary.with_name('.bun-' + uuid.uuid4().hex)
try:
    shutil.copyfile(source_binary, temporary)
    temporary.chmod(0o755)
    os.replace(temporary, binary)
finally:
    temporary.unlink(missing_ok=True)
write('/usr/local/lib/yonaro/app-preview.js', payload['server'])
hosts = ['127.0.0.1:3000', 'localhost:3000']
status = json.loads(run('tailscale', 'status', '--json', capture=True))
dns = (status.get('Self') or {}).get('DNSName', '').rstrip('.')
if dns:
    hosts.append(dns)
write('/etc/yonaro-development/preview.json', json.dumps({
    'releasesDirectory': str(root / 'releases'), 'allowedHosts': hosts,
}, indent=2) + '\n')
write('/etc/systemd/system/yonaro-preview.service', payload['unit'])
run('systemd-analyze', 'verify', '/etc/systemd/system/yonaro-preview.service')
run('systemctl', 'daemon-reload')
run('systemctl', 'enable', 'yonaro-preview.service')
run('systemctl', 'restart', 'yonaro-preview.service')
run('systemctl', 'is-active', 'yonaro-preview.service')
print('Preview deployed on loopback port 3000. No conversation files were changed.', flush=True)
'''

UNIT = '''[Unit]
Description=Yonaro static app preview
After=network.target

[Service]
User=yonaro-preview
Group=yonaro-preview
WorkingDirectory=/usr/local/lib/yonaro
ExecStart=/usr/local/lib/yonaro/bun /usr/local/lib/yonaro/app-preview.js
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
IPAddressDeny=any
IPAddressAllow=localhost
MemoryMax=128M
CPUQuota=50%
TasksMax=64

[Install]
WantedBy=multi-user.target
'''


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='stackchan-server.local')
    arguments = parser.parse_args()
    import re
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.:-]*', arguments.host):
        raise SystemExit('Expected a plain host name or IP address')
    with tempfile.TemporaryDirectory(prefix='yonaro-preview-') as temporary:
        bundled = Path(temporary) / 'app-preview.js'
        subprocess.run(['bun', 'build', str(CHANNEL / 'app-preview.ts'), '--target=bun', '--outfile=' + str(bundled)], check=True)
        payload = {'server': bundled.read_text(), 'unit': UNIT}
        source = 'payload = ' + repr(payload) + '\n' + REMOTE
        subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
                        '-o', 'HostKeyAlias=stackchan-server.local', '-o', 'StrictHostKeyChecking=yes',
                        'kanchan@' + arguments.host, 'sudo', '-n', 'python3', '-'], input=source, text=True, check=True)


if __name__ == '__main__':
    main()
