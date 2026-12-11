#!/usr/bin/env python3
"""Keep bounded boot logs and numeric power readings across Raspberry Pi restarts."""

import os
from pathlib import Path
import subprocess
import uuid

FILES = {
    '/etc/systemd/journald.conf.d/60-stackchan-diagnostics.conf': '''[Journal]
Storage=persistent
SystemMaxUse=64M
RuntimeMaxUse=32M
MaxRetentionSec=7day
SyncIntervalSec=5s
''',
    '/etc/systemd/system/stackchan-power-snapshot.service': '''[Unit]
Description=Record Raspberry Pi power and temperature status
After=systemd-journald.service

[Service]
Type=oneshot
User=kanchan
ExecStart=/usr/bin/vcgencmd get_throttled
ExecStart=/usr/bin/vcgencmd measure_temp
StandardOutput=journal
StandardError=journal
NoNewPrivileges=yes
PrivateTmp=yes
PrivateNetwork=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
MemoryMax=64M
CPUQuota=10%
TimeoutStartSec=5
''',
    '/etc/systemd/system/stackchan-power-snapshot.timer': '''[Unit]
Description=Periodically record Raspberry Pi power status

[Timer]
OnBootSec=30
OnUnitActiveSec=15
AccuracySec=1
Unit=stackchan-power-snapshot.service

[Install]
WantedBy=timers.target
''',
}


def run(*arguments):
    subprocess.run(arguments, cwd='/', check=True, timeout=30)


def write(path, content, mode=0o644):
    path = Path(path)
    if path.is_symlink():
        raise RuntimeError('Refusing linked diagnostic configuration')
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name('.' + path.name + '-' + uuid.uuid4().hex)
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


def install(root=Path('/')):
    for name, content in FILES.items():
        path = root / name.lstrip('/')
        if path.is_symlink() or (path.exists() and path.read_text() != content):
            raise RuntimeError('Existing diagnostic configuration differs: ' + name)
    for name, content in FILES.items():
        write(root / name.lstrip('/'), content)
    (root / 'var/log/journal').mkdir(parents=True, exist_ok=True)
    run('systemd-tmpfiles', '--create', '--prefix', '/var/log/journal')
    run('systemd-analyze', 'verify', str(root / 'etc/systemd/system/stackchan-power-snapshot.service'),
        str(root / 'etc/systemd/system/stackchan-power-snapshot.timer'))
    run('systemctl', 'daemon-reload')
    run('systemctl', 'restart', 'systemd-journald')
    run('journalctl', '--flush')
    run('systemctl', 'enable', '--now', 'stackchan-power-snapshot.timer')
    run('systemctl', 'start', 'stackchan-power-snapshot.service')
    run('journalctl', '--sync')


if __name__ == '__main__':
    if os.geteuid() != 0 or not Path('/usr/bin/vcgencmd').is_file():
        raise RuntimeError('Run as root on the Raspberry Pi server')
    install()
    print('Persistent boot logs and numeric power/temperature snapshots enabled')
