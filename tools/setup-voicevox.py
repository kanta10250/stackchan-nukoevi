#!/usr/bin/env python3
"""Install the pinned local Hau engine; activate only after deploying the relay adapter."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import pwd
import shlex
import shutil
import subprocess
import time
import urllib.request
import uuid

VERSION = '0.26.2'
ARCHIVE = 'voicevox_engine-linux-cpu-arm64-0.26.2.7z.001'
SHA256 = 'e9a4e6d64c869efe5f522f001ade6c14e948f9674a714c630de9421af0108042'
ARCHIVE_SIZE_BYTES = 1903450825
MIN_EXTRACTION_FREE_BYTES = 6 * 1024**3  # Archive, unpacked engine and temporary extraction coexist.
HEALTH_RESPONSE_MAX_BYTES = 1024 * 1024  # /speakers contains metadata for every installed voice.
URL = 'https://github.com/VOICEVOX/voicevox_engine/releases/download/' + VERSION + '/' + ARCHIVE
ROOT = Path('/opt/yonaro-voicevox')
STATE = Path('/var/lib/yonaro-voicevox')
# Two synthesis threads and 2 GiB leave CPU/memory for the relay and Codex.
# Cancellable synthesis uses one worker to avoid a process/memory burst on startup.
UNIT = '''[Unit]
Description=Local VOICEVOX Hau speech engine
After=network.target

[Service]
User=yonaro-voice
Group=yonaro-voice
WorkingDirectory=/opt/yonaro-voicevox/0.26.2/linux-cpu-arm64
Environment=HOME=/var/lib/yonaro-voicevox
Environment=XDG_DATA_HOME=/var/lib/yonaro-voicevox/data
Environment=OMP_NUM_THREADS=2
Environment=OPENBLAS_NUM_THREADS=1
ExecStart=/opt/yonaro-voicevox/0.26.2/linux-cpu-arm64/run --host 127.0.0.1 --port 50021 --cpu_num_threads 2 --enable_cancellable_synthesis --init_processes 1 --disable_mutable_api
Restart=on-failure
RestartSec=3
TimeoutStopSec=15
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/yonaro-voicevox
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
IPAddressDeny=any
IPAddressAllow=localhost
MemoryMax=2G
CPUQuota=200%
CPUWeight=20
TasksMax=128
# Upstream access logs contain the text query. Observe status/exit codes and
# explicit health probes instead of persisting conversation bodies in journald.
StandardOutput=null
StandardError=null

[Install]
WantedBy=multi-user.target
'''


def run(*arguments, timeout=120):
    subprocess.run(arguments, cwd='/', check=True, timeout=timeout)


def write(path, text, mode=0o644, owner=None):
    path = Path(path)
    if path.is_symlink():
        raise RuntimeError('Refusing linked configuration')
    temporary = path.with_name('.' + path.name + '-' + uuid.uuid4().hex)
    try:
        with temporary.open('w') as stream:
            stream.write(text)
            stream.flush()
            temporary.chmod(mode)
            if owner is not None:
                os.chown(temporary, owner.st_uid, owner.st_gid)
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, url):
        return None


def query(url, token=None):
    headers = {'Authorization': 'Bearer ' + token} if token else {}
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.build_opener(NoRedirect).open(request, timeout=3) as response:
        body = response.read(HEALTH_RESPONSE_MAX_BYTES + 1)
        if len(body) > HEALTH_RESPONSE_MAX_BYTES:
            raise RuntimeError('Voice health response exceeded its byte limit')
        return json.loads(body)


def verified_archive(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size != ARCHIVE_SIZE_BYTES:
        return False
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest() == SHA256


def install_engine():
    try:
        account = pwd.getpwnam('yonaro-voice')
    except KeyError:
        run('useradd', '--system', '--user-group', '--home-dir', str(STATE), '--shell', '/usr/sbin/nologin', 'yonaro-voice')
        account = pwd.getpwnam('yonaro-voice')
    groups = subprocess.check_output(['id', '-nG', 'yonaro-voice'], text=True).split()
    if account.pw_uid == 0 or account.pw_shell != '/usr/sbin/nologin' or groups != ['yonaro-voice']:
        raise RuntimeError('Voice engine account has unexpected privileges')
    if STATE.is_symlink() or ROOT.is_symlink():
        raise RuntimeError('Refusing linked voice storage')
    STATE.mkdir(mode=0o700, exist_ok=True)
    os.chown(STATE, account.pw_uid, account.pw_gid)
    STATE.chmod(0o700)
    ROOT.mkdir(mode=0o755, exist_ok=True)
    destination = ROOT / VERSION
    if destination.exists():
        if destination.is_symlink() or (destination / 'archive.sha256').read_text().strip() != SHA256:
            raise RuntimeError('Existing voice installation differs from the pinned package')
    else:
        cache = Path('/var/cache/yonaro-voicevox')
        if cache.is_symlink():
            raise RuntimeError('Refusing linked voice package cache')
        cache.mkdir(mode=0o755, exist_ok=True)
        archive = cache / ARCHIVE
        if not verified_archive(archive):
            partial = cache / (ARCHIVE + '.part-' + uuid.uuid4().hex)
            try:
                subprocess.run(['curl', '--fail', '--location', '--silent', '--show-error',
                                '--connect-timeout', '10', '--max-time', '1200', '--max-filesize', str(ARCHIVE_SIZE_BYTES),
                                '--retry', '2', '--output', str(partial), URL], check=True, timeout=2500)
                if not verified_archive(partial):
                    raise RuntimeError('VOICEVOX archive checksum mismatch')
                partial.replace(archive)
            finally:
                partial.unlink(missing_ok=True)
        if shutil.disk_usage(ROOT).free < MIN_EXTRACTION_FREE_BYTES:
            raise RuntimeError('Voice engine extraction requires 6 GiB of free space')
        staging = ROOT / ('.staging-' + uuid.uuid4().hex)
        staging.mkdir(mode=0o700)
        os.chown(staging, account.pw_uid, account.pw_gid)
        try:
            # Extract the verified vendor package without administrative rights.
            run('systemd-run', '--quiet', '--wait', '--collect', '--pipe', '--unit=yonaro-voice-extract-' + uuid.uuid4().hex,
                '--property=User=yonaro-voice', '--property=Group=yonaro-voice',
                '--property=NoNewPrivileges=yes', '--property=MemoryMax=1G', '--property=CPUQuota=100%',
                '--property=TasksMax=32', '--property=RuntimeMaxSec=600', '--property=KillMode=control-group',
                '--property=PrivateNetwork=yes', '--property=ProtectHome=yes',
                '/usr/bin/7z', 'x', '-mmt=1', '-y', '-bd', '-bso0', '-o' + str(staging), str(archive), timeout=650)
            binary = staging / 'linux-cpu-arm64/run'
            if not binary.is_file() or binary.is_symlink() or not os.access(binary, os.X_OK):
                raise RuntimeError('VOICEVOX package has no executable engine')
            run('chown', '-R', 'root:root', str(staging))
            run('chmod', '-R', 'go-w', str(staging))
            staging.chmod(0o755)
            write(staging / 'archive.sha256', SHA256 + '\n')
            staging.replace(destination)
        finally:
            if staging.exists():
                shutil.rmtree(staging)
    path = Path('/etc/systemd/system/yonaro-voice.service')
    if path.exists() and path.read_text() != UNIT:
        raise RuntimeError('Existing voice service differs; preserve it for review')
    write(path, UNIT)
    run('systemd-analyze', 'verify', str(path))
    run('systemctl', 'daemon-reload')
    run('systemctl', 'enable', '--now', 'yonaro-voice.service')
    for _ in range(60):
        try:
            speakers = query('http://127.0.0.1:50021/speakers')
            if any(speaker.get('name') == '雨晴はう' and
                   any(style.get('id') == 10 and style.get('name') == 'ノーマル' for style in speaker.get('styles', []))
                   for speaker in speakers):
                print('VOICEVOX Hau is available only on loopback port 50021', flush=True)
                return
        except (OSError, ValueError):
            pass
        time.sleep(.5)
    raise RuntimeError('Voice engine did not expose the pinned Hau style; inspect service status/exit code')


def activate_relay(path=Path('/home/kanchan/.config/stackchan/relay.env'),
                   backup=Path('/var/lib/yonaro-development/backups')):
    if path.is_symlink() or path.stat().st_mode & 0o077:
        raise RuntimeError('Expected private, regular relay configuration')
    original, owner = path.read_text(), path.stat()
    values = {}
    for line in original.splitlines():
        if line and not line.startswith('#') and '=' in line:
            name, value = line.split('=', 1)
            parsed = shlex.split(value)
            values[name] = parsed[0] if len(parsed) == 1 else value
    token = values.get('STACKCHAN_ADMIN_TOKEN')
    if not token:
        raise RuntimeError('Expected the existing authenticated conversation relay')
    health = query('http://127.0.0.1:18080/health', token)
    if health.get('agentTransport') != 'codex' or health.get('codex', {}).get('busy') or health.get('audio', {}).get('sending'):
        raise RuntimeError('Wait for the current conversation before switching voices')
    if health.get('audio', {}).get('provider') == 'voicevox' and health['audio'].get('credit') == 'VOICEVOX:雨晴はう':
        print('Relay already uses VOICEVOX:雨晴はう', flush=True)
        return
    backup.mkdir(parents=True, exist_ok=True, mode=0o700)
    write(backup / ('relay-before-voicevox-' + uuid.uuid4().hex + '.env'), original, 0o600)
    additions = {'STACKCHAN_IRODORI_TTS_PROVIDER': 'voicevox', 'STACKCHAN_VOICEVOX_URL': 'http://127.0.0.1:50021'}
    updated = [line for line in original.splitlines() if line.split('=', 1)[0] not in additions]
    updated += [name + '=' + value for name, value in additions.items()]
    account = pwd.getpwnam('kanchan')
    control = ['runuser', '-u', 'kanchan', '--', 'env', '-i', 'HOME=' + account.pw_dir,
               'PATH=/usr/bin:/bin', 'XDG_RUNTIME_DIR=/run/user/' + str(account.pw_uid),
               'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/' + str(account.pw_uid) + '/bus',
               'systemctl', '--user', 'restart', 'stackchan-relay.service']
    try:
        write(path, '\n'.join(updated) + '\n', 0o600, owner)
        run(*control)
        for _ in range(30):
            try:
                result = query('http://127.0.0.1:18080/health', token)
                if result.get('audio', {}).get('provider') == 'voicevox' and result['audio'].get('credit') == 'VOICEVOX:雨晴はう':
                    print('Relay switched to VOICEVOX:雨晴はう; original settings backed up', flush=True)
                    return
            except (OSError, ValueError):
                pass
            time.sleep(.5)
        raise RuntimeError('VOICEVOX adapter health check failed')
    except Exception:
        write(path, original, 0o600, owner)
        run(*control)
        raise


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--activate', action='store_true', help='Switch the relay after its VOICEVOX adapter has been deployed')
    args = parser.parse_args()
    if os.geteuid() != 0 or os.uname().machine != 'aarch64':
        raise SystemExit('Run this setup as root on the confirmed arm64 Raspberry Pi')
    install_engine()
    if args.activate:
        activate_relay()


if __name__ == '__main__':
    main()
