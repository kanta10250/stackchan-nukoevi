#!/usr/bin/env python3
"""Enable an authenticated device gateway or an owner-authorized calendar on the Pi."""

import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import subprocess
import time
import urllib.error
import urllib.request
import uuid

ENVIRONMENT = Path.home() / '.config/stackchan/relay.env'
RELAY_HTTP_PORT = 18080
DEVICE_GATEWAY_PORT = 18082
FUNNEL_HTTPS_PORT = 8443
GATEWAY_URL = 'http://127.0.0.1:' + str(DEVICE_GATEWAY_PORT)
PRIVATE_FILE_MAX_BYTES = 64 * 1024
HEALTH_MAX_BYTES = 64 * 1024
HEALTH_RETRY_ATTEMPTS = 30
HEALTH_RETRY_INTERVAL_SECONDS = .3  # Up to nine seconds after systemd's restart completes.
CALENDAR_CREDENTIAL_MAX_BYTES = 16 * 1024


def private_file(path, limit_bytes=PRIVATE_FILE_MAX_BYTES):
    stat = path.lstat()
    if path.is_symlink() or not path.is_file() or stat.st_uid != os.getuid() or stat.st_mode & 0o077 or stat.st_size > limit_bytes:
        raise RuntimeError('Expected a private file owned by the relay user')
    return path.read_bytes()


def write_private(path, content):
    if path.is_symlink() or path.parent.is_symlink():
        raise RuntimeError('Refusing linked configuration')
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    parent = path.parent.stat()
    if parent.st_uid != os.getuid() or parent.st_mode & 0o022:
        raise RuntimeError('Configuration parent must be owned and not writable by other users')
    temporary = path.with_name('.' + path.name + '-' + uuid.uuid4().hex)
    try:
        with temporary.open('xb') as stream:
            temporary.chmod(0o600)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
        descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    finally:
        temporary.unlink(missing_ok=True)


def environment(content):
    result = {}
    for line in content.decode().splitlines():
        if line and not line.startswith('#') and '=' in line:
            name, value = line.split('=', 1)
            parsed = shlex.split(value)
            if len(parsed) > 1:
                raise RuntimeError('Expected scalar relay settings')
            result[name] = parsed[0] if parsed else ''
    return result


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def health(token):
    request = urllib.request.Request('http://127.0.0.1:' + str(RELAY_HTTP_PORT) + '/health', headers={'Authorization': 'Bearer ' + token})
    with urllib.request.build_opener(NoRedirect).open(request, timeout=4) as response:
        content = response.read(HEALTH_MAX_BYTES + 1)
        if len(content) > HEALTH_MAX_BYTES:
            raise RuntimeError('Relay health response exceeded its limit')
        return json.loads(content)


def control():
    subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True, timeout=10, capture_output=True)
    subprocess.run(['systemctl', '--user', 'restart', 'stackchan-relay.service'], check=True, timeout=15, capture_output=True)


def activate(additions, path=ENVIRONMENT):
    original = private_file(path)
    values = environment(original)
    token = values.get('STACKCHAN_ADMIN_TOKEN')
    if values.get('STACKCHAN_AGENT_TRANSPORT') != 'codex' or not token:
        raise RuntimeError('Expected the authenticated Codex relay')
    current = health(token)
    if current.get('codex', {}).get('busy') or current.get('audio', {}).get('sending'):
        raise RuntimeError('Wait for the current conversation to finish')
    for feature in ['remote', 'calendar']:
        if additions.get('STACKCHAN_' + feature.upper() + '_ENABLED') == '1' and not current.get(feature, {}).get('available'):
            raise RuntimeError('Deploy the new relay sources before enabling this feature')
    updated = [line for line in original.decode().splitlines() if line.split('=', 1)[0] not in additions]
    updated += [name + '=' + value for name, value in additions.items()]
    content = ('\n'.join(updated) + '\n').encode()
    if content == original:
        return
    backup = path.parent / 'backups' / ('relay-features-' + uuid.uuid4().hex + '.env')
    write_private(backup, original)
    try:
        write_private(path, content)
        control()
        for _ in range(HEALTH_RETRY_ATTEMPTS):
            try:
                ready = health(token)
                if all(ready.get(name, {}).get('enabled') for name in ['remote', 'calendar']
                       if additions.get('STACKCHAN_' + name.upper() + '_ENABLED') == '1'):
                    return
            except (OSError, ValueError):
                pass
            time.sleep(HEALTH_RETRY_INTERVAL_SECONDS)
        raise RuntimeError('Feature activation health check failed')
    except Exception:
        write_private(path, original)
        control()
        raise


def tailscale(*arguments):
    result = subprocess.run(['/usr/bin/tailscale', *arguments], check=True, capture_output=True, text=True, timeout=10)
    return json.loads(result.stdout)


def remote_settings(values, device_id=None):
    status = tailscale('status', '--json')
    name = status.get('Self', {}).get('DNSName', '').rstrip('.').lower()
    if status.get('BackendState') != 'Running' or not re.fullmatch(r'[a-z0-9.-]+\.ts\.net', name):
        raise RuntimeError('The Pi must already be registered in Tailscale')
    if device_id is None:
        state = Path(values.get('STACKCHAN_RELAY_STATE_PATH', str(Path.home() / '.local/state/stackchan-xiaozhi-relay/upstream.json')))
        identifiers = {key.replace(':', '').lower() for key in json.loads(private_file(state))
                       if re.fullmatch(r'(?:[0-9a-fA-F]{12}|(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2})', key)}
        if len(identifiers) != 1:
            raise RuntimeError('Specify the one allowed hardware device ID with --device-id')
        device_id = identifiers.pop()
    device_id = device_id.replace(':', '').lower()
    if not re.fullmatch(r'[0-9a-f]{12}', device_id):
        raise RuntimeError('Invalid hardware device ID')
    token = values.get('STACKCHAN_REMOTE_DEVICE_TOKEN') or secrets.token_urlsafe(48)
    if not re.fullmatch(r'[A-Za-z0-9_-]{32,128}', token) or token in [values.get(key) for key in
            ['STACKCHAN_DEVICE_TOKEN', 'STACKCHAN_ADMIN_TOKEN', 'STACKCHAN_DEVELOPMENT_TOKEN']]:
        raise RuntimeError('Remote access requires its own private device token')
    return {'STACKCHAN_REMOTE_ENABLED': '1', 'STACKCHAN_REMOTE_ORIGIN': 'https://' + name + ':' + str(FUNNEL_HTTPS_PORT),
            'STACKCHAN_REMOTE_DEVICE_ID': device_id, 'STACKCHAN_REMOTE_PORT': str(DEVICE_GATEWAY_PORT),
            'STACKCHAN_REMOTE_DEVICE_TOKEN': token}


def check_gateway():
    values = environment(private_file(ENVIRONMENT))
    checks = [(path, {}) for path in ['/health', '/v1/chat/completions', '/device/events']]
    checks.append(('/device/events', {'Authorization': 'Bearer ' + values['STACKCHAN_DEVICE_TOKEN'],
                                    'Device-Id': values['STACKCHAN_REMOTE_DEVICE_ID']}))
    for path, headers in checks:
        request = urllib.request.Request(GATEWAY_URL + path, headers=headers)
        try:
            with urllib.request.build_opener(NoRedirect).open(request, timeout=3):
                raise RuntimeError('The remote gateway is not rejecting unauthenticated requests')
        except urllib.error.HTTPError as error:
            if error.code != 401:
                raise RuntimeError('Unexpected remote gateway authentication status') from None


def publish(origin):
    check_gateway()
    before = tailscale('serve', 'status', '--json')
    private_authority = origin.removeprefix('https://').rsplit(':', 1)[0] + ':443'
    if before.get('AllowFunnel', {}).get(private_authority):
        raise RuntimeError('The app preview is already public; review its exposure before publishing another service')
    authority = origin.removeprefix('https://')
    existing = before.get('Web', {}).get(authority, {})
    if existing and existing.get('Handlers', {}).get('/', {}).get('Proxy') != GATEWAY_URL:
        raise RuntimeError('Port 8443 already serves a different application; preserve it')
    # Port 443 continues serving the private iPhone app. Never reset Serve globally.
    try:
        result = subprocess.run(['sudo', '-n', '/usr/bin/tailscale', 'funnel', '--bg', '--https=' + str(FUNNEL_HTTPS_PORT),
                                 GATEWAY_URL], capture_output=True, text=True, timeout=15)
    except subprocess.TimeoutExpired:
        return False
    if result.returncode != 0:
        return False
    after = tailscale('serve', 'status', '--json')
    return after.get('AllowFunnel', {}).get(authority) is True


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--remote', action='store_true')
    parser.add_argument('--publish', action='store_true', help='Enable only the authenticated device gateway on Funnel port 8443')
    parser.add_argument('--device-id')
    parser.add_argument('--calendar', action='store_true', help='Enable only after the owner completes calendar-auth.ts')
    args = parser.parse_args()
    if args.publish and not args.remote:
        parser.error('--publish requires --remote')
    if not args.remote and not args.calendar:
        parser.print_help()
        return
    values = environment(private_file(ENVIRONMENT))
    additions = remote_settings(values, args.device_id) if args.remote else {}
    if args.calendar:
        credentials = Path.home() / '.config/stackchan/google-calendar.json'
        if not credentials.exists():
            print('Google Calendar owner authorization is still required. Run calendar-auth.ts with a private desktop OAuth client first.')
            raise SystemExit(2)
        data = json.loads(private_file(credentials, CALENDAR_CREDENTIAL_MAX_BYTES))
        # Match google-calendar.ts before enabling a service that reads this file.
        field_limits = {'client_id': 512, 'client_secret': 512, 'refresh_token': 4096}
        if not isinstance(data, dict) or set(data) != set(field_limits) or not all(
                isinstance(data[key], str) and 0 < len(data[key]) <= maximum
                for key, maximum in field_limits.items()):
            raise RuntimeError('The owner must complete Google Calendar authorization first')
        state = Path.home() / '.local/state/stackchan-calendar'
        if state.is_symlink():
            raise RuntimeError('Refusing linked calendar state')
        state.mkdir(mode=0o700, parents=True, exist_ok=True)
        state.chmod(0o700)
        additions['STACKCHAN_CALENDAR_ENABLED'] = '1'
    activate(additions)
    print('Requested relay features are enabled; credentials and conversation contents were not logged.')
    if args.remote:
        print('Device gateway: ' + additions['STACKCHAN_REMOTE_ORIGIN'])
    if args.publish and not publish(additions['STACKCHAN_REMOTE_ORIGIN']):
        print('Funnel publication is not verified. Tailnet-owner authorization or sudo setup is still required.')
        raise SystemExit(2)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        print('Relay setup could not complete. Check account authorization, private files, service health and the existing Tailscale setup.')
        raise SystemExit(1)
