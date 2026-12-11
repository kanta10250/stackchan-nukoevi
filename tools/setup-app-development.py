#!/usr/bin/env python3
"""Prepare the Raspberry Pi app sandbox without changing the conversation service."""

import os
import json
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import urllib.request
import uuid


def run(*arguments):
    subprocess.run(arguments, check=True)


def write(path, content, mode=0o644):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_symlink():
        raise RuntimeError(f"Refusing linked configuration: {target}")
    target.write_text(content)
    target.chmod(mode)


def enable_memory_controller(controllers=Path('/sys/fs/cgroup/cgroup.controllers'),
                             path=Path('/boot/firmware/cmdline.txt'),
                             backup=Path('/var/lib/yonaro-development/backups')):
    if 'memory' in controllers.read_text().split():
        return False
    original = path.read_text()
    if path.is_symlink() or len(original.strip().splitlines()) != 1:
        raise RuntimeError('Expected a regular, single-line Raspberry Pi boot configuration')
    if 'cgroup_enable=memory' in original.split():
        print('Memory controller is configured; a reboot is still required', flush=True)
        return True
    backup.mkdir(parents=True, exist_ok=True, mode=0o700)
    backup.chmod(0o700)
    write(backup / ('cmdline-' + uuid.uuid4().hex + '.txt'), original, 0o600)
    # Raspberry Pi's device tree supplies cgroup_disable=memory. Its downstream
    # kernel explicitly supports overriding that with this single boot argument.
    updated = original.rstrip('\n') + ' cgroup_enable=memory\n'
    path.write_text(updated)
    if path.read_text() != updated:
        raise RuntimeError('Boot argument verification failed')
    print('Memory controller enabled for the next boot; previous arguments backed up', flush=True)
    return True


def development_command(*arguments):
    entry = pwd.getpwnam('yonaro-dev')
    runtime = f'/run/user/{entry.pw_uid}'
    return ['runuser', '-u', 'yonaro-dev', '--', 'env', '-i',
            'PATH=/usr/local/lib/yonaro:/usr/bin:/bin', f'HOME={entry.pw_dir}',
            'LANG=C.UTF-8', f'XDG_RUNTIME_DIR={runtime}',
            f'DBUS_SESSION_BUS_ADDRESS=unix:path={runtime}/bus', *arguments]


def install_runtime_executables(bun_source=Path('/home/kanchan/.bun/bin/bun'),
                                codex_source=Path('/home/kanchan/.local/bin/codex'),
                                directory=Path('/usr/local/lib/yonaro')):
    codex_source = codex_source.resolve(strict=True)
    sources = {'bun': bun_source, 'codex': codex_source}
    # Code Mode and command execution locate their bundled helpers beside Codex.
    # Copy only the matching package executables, never the account's auth/state.
    for name in ['codex-code-mode-host', 'codex-exec-server']:
        sources[name] = codex_source.parent / name
    for name, source in sources.items():
        if not source.is_file() or not os.access(source, os.X_OK):
            raise RuntimeError(f'Required runtime executable is missing: {name}')
    for name, expected in [('bun', '1.4.3'), ('codex', 'codex-cli 0.173.0')]:
        version = subprocess.check_output([str(sources[name]), '--version'], text=True, cwd='/').strip()
        if version != expected:
            raise RuntimeError(f'{name} version differs from the validated baseline')
    if directory.is_symlink():
        raise RuntimeError('Refusing linked runtime directory')
    directory.mkdir(parents=True, exist_ok=True)
    staged = []
    try:
        for name, source in sources.items():
            target = directory / name
            if target.is_symlink():
                raise RuntimeError('Refusing linked runtime executable')
            temporary = target.with_name('.' + name + '-' + uuid.uuid4().hex)
            staged.append((temporary, target))
            shutil.copyfile(source, temporary)
            temporary.chmod(0o755)
        for temporary, target in staged:
            os.replace(temporary, target)
    finally:
        for temporary, _ in staged:
            temporary.unlink(missing_ok=True)


def install_development_tools():
    install_runtime_executables()
    entry = pwd.getpwnam('yonaro-dev')
    for relative in ['.codex', '.local/state/yonaro-development']:
        path = Path(entry.pw_dir) / relative
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chown(path, entry.pw_uid, entry.pw_gid)
        path.chmod(0o700)


def prepare_container_runtime():
    path = Path('/etc/yonaro-development/runtime.json')
    if path.exists():
        pin = json.loads(path.read_text())
        if pin.get('bunVersion') != '1.4.3' or not re.fullmatch('[0-9a-f]{64}', pin.get('image', '')):
            raise RuntimeError('Existing container runtime pin is invalid')
        reference = pin['image']
    else:
        reference = 'docker.io/oven/bun:1.4.3'
        subprocess.run(development_command('podman', 'pull', '--arch', 'arm64', reference), cwd='/', check=True)
    image = json.loads(subprocess.check_output(development_command('podman', 'image', 'inspect', reference), cwd='/', text=True))[0]
    digest = image['Id'].removeprefix('sha256:')
    if image['Architecture'] != 'arm64' or not re.fullmatch('[0-9a-f]{64}', digest):
        raise RuntimeError('Unexpected container runtime identity')
    if not path.exists():
        write(path, json.dumps({'image': digest, 'repoDigests': image.get('RepoDigests', []),
                                'bunVersion': '1.4.3'}, indent=2) + '\n')


def prepare_app_storage():
    # A fixed-size filesystem bounds disk exhaustion as well as process memory.
    # It is a new regular file, never the SD card or an existing application.
    directory = Path('/var/lib/yonaro-development/volumes')
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    directory.chmod(0o700)
    image = directory / 'web-app.ext4'
    workspace = Path('/srv/yonaro-dev/workspaces/web-app')
    if image.is_symlink() or workspace.is_symlink():
        raise RuntimeError('Refusing linked development storage')
    if not image.exists():
        with image.open('xb') as stream:
            stream.truncate(512 * 1024 * 1024)
        image.chmod(0o600)
        run('mkfs.ext4', '-q', '-F', str(image))
    if not image.is_file() or image.stat().st_uid != 0 or image.stat().st_size != 512 * 1024 * 1024:
        raise RuntimeError('Unexpected development filesystem image')
    workspace.mkdir(mode=0o700, exist_ok=True)
    mounted = subprocess.run(['mountpoint', '-q', str(workspace)]).returncode == 0
    if not mounted and any(workspace.iterdir()):
        raise RuntimeError('Refusing to mount over existing application files')
    unit = subprocess.check_output(['systemd-escape', '--path', '--suffix=mount', str(workspace)], text=True).strip()
    write('/etc/systemd/system/' + unit, f'''[Unit]
Description=Bounded storage for the Pi-created web application

[Mount]
What={image}
Where={workspace}
Type=ext4
Options=loop,nodev,nosuid,noexec
TimeoutSec=30

[Install]
WantedBy=multi-user.target
''')
    run('systemctl', 'daemon-reload')
    run('systemctl', 'enable', '--now', unit)
    entry = pwd.getpwnam('yonaro-dev')
    # mkfs creates a root-only directory. The CLI enumerates protected globs
    # before starting a thread, so remove only this empty recovery directory.
    recovery = workspace / 'lost+found'
    if recovery.is_symlink():
        raise RuntimeError('Unexpected linked filesystem recovery directory')
    if recovery.exists():
        recovery.rmdir()
    os.chown(workspace, entry.pw_uid, entry.pw_gid)
    workspace.chmod(0o700)
    if not (workspace / '.git').exists():
        subprocess.run(development_command('git', '-C', str(workspace), 'init', '--initial-branch=development'), cwd='/', check=True)
    metadata = workspace / '.codex'
    metadata.mkdir(exist_ok=True, mode=0o700)
    os.chown(metadata, entry.pw_uid, entry.pw_gid)
    print('Empty application repository is ready on the Pi, with a 512 MiB disk bound', flush=True)


def main():
    if os.geteuid() != 0:
        raise SystemExit("Run this setup as root on the Raspberry Pi")
    if 'VERSION_CODENAME=trixie' not in Path('/etc/os-release').read_text():
        raise SystemExit("This setup is scoped to Raspberry Pi OS / Debian Trixie")
    if subprocess.check_output(['uname', '-m'], text=True).strip() != 'aarch64':
        raise SystemExit("This setup requires the confirmed arm64 Raspberry Pi")
    enable_memory_controller()

    print('Adding the official signed Tailscale package repository', flush=True)
    key = urllib.request.urlopen('https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg', timeout=30).read(65536)
    key_path = Path('/usr/share/keyrings/tailscale-archive-keyring.gpg')
    if key_path.exists() and key_path.read_bytes() != key:
        raise RuntimeError('Existing Tailscale signing key differs; review before replacing')
    key_path.parent.mkdir(parents=True, exist_ok=True)
    if key_path.is_symlink():
        raise RuntimeError('Refusing linked Tailscale signing key')
    key_path.write_bytes(key)
    key_path.chmod(0o644)
    write('/etc/apt/sources.list.d/tailscale.list',
          'deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/debian trixie main\n')
    options = ('-o', 'Acquire::Retries=2', '-o', 'Acquire::http::Timeout=20', '-o', 'Acquire::https::Timeout=20')
    run('apt-get', *options, 'update')
    environment = os.environ.copy()
    environment['DEBIAN_FRONTEND'] = 'noninteractive'
    subprocess.run(['apt-get', *options, 'install', '--no-install-recommends', '-y',
                    'tailscale', 'podman', 'bubblewrap', 'uidmap', 'slirp4netns', 'fuse-overlayfs', 'nftables'],
                   env=environment, check=True)

    print('Creating accounts with no login shell or administrative groups', flush=True)
    for account in ('yonaro-dev', 'yonaro-preview'):
        try:
            entry = pwd.getpwnam(account)
            if entry.pw_shell != '/usr/sbin/nologin':
                raise RuntimeError(f'Existing {account} account has unexpected login access')
        except KeyError:
            run('useradd', '--create-home', '--user-group', '--shell', '/usr/sbin/nologin', account)
        entry = pwd.getpwnam(account)
        groups = subprocess.check_output(['id', '-nG', account], text=True).split()
        if groups != [account]:
            raise RuntimeError(f'{account} must belong only to its own group')
        Path(entry.pw_dir).chmod(0o700)

    run('install', '-d', '-m', '0755', '/srv/yonaro-dev', '/srv/yonaro-dev/releases', '/usr/local/lib/yonaro')
    run('install', '-d', '-o', 'yonaro-dev', '-g', 'yonaro-dev', '-m', '0700', '/srv/yonaro-dev/workspaces')
    run('loginctl', 'enable-linger', 'yonaro-dev')
    install_development_tools()
    prepare_container_runtime()
    prepare_app_storage()

    # This guard is independent of a tailnet's initial allow-all policy. Existing
    # LAN SSH and the device's LAN connection never traverse tailscale0.
    write('/etc/yonaro-tailnet.nft', '''add table inet yonaro_tailnet
flush table inet yonaro_tailnet
add chain inet yonaro_tailnet input { type filter hook input priority -5; policy accept; }
add rule inet yonaro_tailnet input iifname "tailscale0" tcp dport 443 accept
add rule inet yonaro_tailnet input iifname "tailscale0" counter drop
''')
    write('/etc/systemd/system/yonaro-tailnet-guard.service', '''[Unit]
Description=Limit tailnet ingress to the app preview
Before=tailscaled.service

[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /etc/yonaro-tailnet.nft
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
''')
    write('/etc/systemd/system/tailscaled.service.d/yonaro-guard.conf', '''[Unit]
Requires=yonaro-tailnet-guard.service
After=yonaro-tailnet-guard.service
''')
    run('systemctl', 'daemon-reload')
    run('systemctl', 'enable', '--now', 'yonaro-tailnet-guard.service')
    run('systemctl', 'enable', '--now', 'tailscaled.service')
    print('Setup complete. Tailscale still requires the owner to sign in.', flush=True)


if __name__ == '__main__':
    main()
