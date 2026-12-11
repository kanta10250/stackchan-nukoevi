import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / 'setup-relay-features.py'
spec = importlib.util.spec_from_file_location('relay_features', source)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class RelayFeaturesTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.path = self.root / 'relay.env'
        self.original = b'STACKCHAN_AGENT_TRANSPORT=codex\nSTACKCHAN_ADMIN_TOKEN=fixture-admin\nSTACKCHAN_DEVICE_TOKEN=fixture-device\nEMPTY=\n'
        self.path.write_bytes(self.original)
        self.path.chmod(0o600)
        self.health = {'codex': {'busy': False}, 'audio': {'sending': False}, 'remote': {'available': True}}

    def test_activation_preserves_credentials_and_rolls_back_a_failed_restart(self):
        with patch.object(setup, 'health', side_effect=[self.health, {'remote': {'enabled': True}}]), patch.object(setup, 'control') as control:
            setup.activate({'STACKCHAN_REMOTE_ENABLED': '1'}, self.path)
        self.assertIn(b'STACKCHAN_DEVICE_TOKEN=fixture-device\n', self.path.read_bytes())
        self.assertIn(b'EMPTY=\n', self.path.read_bytes())
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        control.assert_called_once()
        self.path.write_bytes(self.original)
        with patch.object(setup, 'health', return_value=self.health), patch.object(setup, 'time') as clock, patch.object(setup, 'control') as control:
            with self.assertRaisesRegex(RuntimeError, 'health check failed'):
                setup.activate({'STACKCHAN_REMOTE_ENABLED': '1'}, self.path)
        self.assertEqual(self.path.read_bytes(), self.original)
        self.assertEqual(control.call_count, 2)

    def test_linked_files_and_active_conversations_are_not_modified(self):
        linked = self.root / 'linked.env'
        linked.symlink_to(self.path)
        with self.assertRaisesRegex(RuntimeError, 'private file'):
            setup.activate({'STACKCHAN_REMOTE_ENABLED': '1'}, linked)
        self.health['audio']['sending'] = True
        with patch.object(setup, 'health', return_value=self.health):
            with self.assertRaisesRegex(RuntimeError, 'conversation'):
                setup.activate({'STACKCHAN_REMOTE_ENABLED': '1'}, self.path)
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_remote_settings_require_one_known_device_and_a_tailnet_hostname(self):
        state = self.root / 'upstream.json'
        state.write_text(json.dumps({'stackchan': {}, '44:1B:F6:E2:83:D8': {}}))
        state.chmod(0o600)
        values = {'STACKCHAN_RELAY_STATE_PATH': str(state)}
        with patch.object(setup, 'tailscale', return_value={'BackendState': 'Running', 'Self': {'DNSName': 'stackchan-server.example.ts.net.'}}):
            result = setup.remote_settings(values)
        self.assertEqual(result['STACKCHAN_REMOTE_ORIGIN'], 'https://stackchan-server.example.ts.net:8443')
        self.assertEqual(result['STACKCHAN_REMOTE_DEVICE_ID'], '441bf6e283d8')
        token = result['STACKCHAN_REMOTE_DEVICE_TOKEN']
        self.assertGreaterEqual(len(token), 32)
        values['STACKCHAN_REMOTE_DEVICE_TOKEN'] = token
        with patch.object(setup, 'tailscale', return_value={'BackendState': 'Running', 'Self': {'DNSName': 'stackchan-server.example.ts.net.'}}):
            self.assertEqual(setup.remote_settings(values)['STACKCHAN_REMOTE_DEVICE_TOKEN'], token)
            values['STACKCHAN_DEVICE_TOKEN'] = token
            with self.assertRaisesRegex(RuntimeError, 'own private device token'):
                setup.remote_settings(values)
        state.write_text(json.dumps({'stackchan': {}}))
        with patch.object(setup, 'tailscale', return_value={'BackendState': 'Running', 'Self': {'DNSName': 'stackchan-server.example.ts.net.'}}):
            with self.assertRaisesRegex(RuntimeError, 'one allowed hardware'):
                setup.remote_settings(values)

    @patch.object(setup, 'check_gateway')
    def test_funnel_changes_only_8443_and_preserves_the_private_preview(self, _gateway):
        preview = {'Web': {'stackchan-server.example.ts.net:443': {'Handlers': {'/': {'Proxy': 'http://127.0.0.1:3000'}}}}}
        published = {**preview, 'AllowFunnel': {'stackchan-server.example.ts.net:8443': True}}
        with patch.object(setup, 'tailscale', side_effect=[preview, published]), patch.object(setup.subprocess, 'run', return_value=SimpleNamespace(returncode=0)) as run:
            self.assertTrue(setup.publish('https://stackchan-server.example.ts.net:8443'))
        command = run.call_args.args[0]
        self.assertIn('--https=8443', command)
        self.assertNotIn('--https=443', command)
        self.assertNotIn('reset', command)
        occupied = {'Web': {'stackchan-server.example.ts.net:8443': {'Handlers': {'/': {'Proxy': 'http://127.0.0.1:9000'}}}}}
        with patch.object(setup, 'tailscale', return_value=occupied), patch.object(setup.subprocess, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'different application'):
                setup.publish('https://stackchan-server.example.ts.net:8443')
        run.assert_not_called()
        public_preview = {'AllowFunnel': {'stackchan-server.example.ts.net:443': True}}
        with patch.object(setup, 'tailscale', return_value=public_preview), patch.object(setup.subprocess, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'preview is already public'):
                setup.publish('https://stackchan-server.example.ts.net:8443')
        run.assert_not_called()

    def test_funnel_is_not_published_when_the_gateway_is_not_authenticated(self):
        with patch.object(setup, 'check_gateway', side_effect=RuntimeError('Gateway not protected')), patch.object(setup, 'tailscale') as tailscale:
            with self.assertRaisesRegex(RuntimeError, 'not protected'):
                setup.publish('https://stackchan-server.example.ts.net:8443')
        tailscale.assert_not_called()

    def test_gateway_checks_that_native_lan_credentials_are_rejected(self):
        self.path.write_bytes(self.original + b'STACKCHAN_REMOTE_DEVICE_ID=441bf6e283d8\n')
        requests = []

        # The last check carries the native LAN token. A gateway accepting it
        # must stop publication, even when anonymous requests were rejected.
        class Accepted:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def open_gateway(request, timeout):
            requests.append(request)
            if len(requests) == 4:
                return Accepted()
            raise setup.urllib.error.HTTPError(request.full_url, 401, 'unauthorized', {}, None)

        with patch.object(setup, 'ENVIRONMENT', self.path), patch.object(setup.urllib.request, 'build_opener') as opener:
            opener.return_value.open.side_effect = open_gateway
            with self.assertRaisesRegex(RuntimeError, 'not rejecting'):
                setup.check_gateway()
        self.assertEqual(len(requests), 4)
        self.assertEqual(requests[-1].get_header('Authorization'), 'Bearer fixture-device')


if __name__ == '__main__':
    unittest.main()
