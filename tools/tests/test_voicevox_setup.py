import importlib.util
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / 'setup-voicevox.py'
spec = importlib.util.spec_from_file_location('voicevox_setup', source)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class VoiceActivationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.environment = self.root / 'relay.env'
        self.original = ('STACKCHAN_ADMIN_TOKEN=fixture-admin-token\n'
                         'STACKCHAN_DEVICE_TOKEN=fixture-device-token\n'
                         'UNSET_VALUE=\nSTACKCHAN_IRODORI_TTS_PROVIDER=open-jtalk\n')
        self.environment.write_text(self.original)
        self.environment.chmod(0o600)
        self.backup = self.root / 'backups'
        self.health = {'agentTransport': 'codex', 'codex': {'busy': False},
                       'audio': {'sending': False, 'provider': 'open-jtalk'}}

    def activate(self):
        setup.activate_relay(self.environment, self.backup)

    @patch.object(setup, 'run')
    @patch.object(setup.pwd, 'getpwnam', return_value=SimpleNamespace(pw_dir='/home/kanchan', pw_uid=1000))
    def test_switch_preserves_other_settings_and_keeps_a_private_backup(self, _account, run):
        ready = {'audio': {'provider': 'voicevox', 'credit': 'VOICEVOX:雨晴はう'}}
        with patch.object(setup, 'query', side_effect=[self.health, ready]):
            self.activate()
        updated = self.environment.read_text()
        self.assertIn('STACKCHAN_DEVICE_TOKEN=fixture-device-token\n', updated)
        self.assertIn('UNSET_VALUE=\n', updated)
        self.assertIn('STACKCHAN_IRODORI_TTS_PROVIDER=voicevox\n', updated)
        self.assertEqual(self.environment.stat().st_mode & 0o777, 0o600)
        backup = list(self.backup.iterdir())
        self.assertEqual(len(backup), 1)
        self.assertEqual(backup[0].read_text(), self.original)
        self.assertEqual(backup[0].stat().st_mode & 0o777, 0o600)
        run.assert_called_once()

    @patch.object(setup, 'run')
    @patch.object(setup.pwd, 'getpwnam', return_value=SimpleNamespace(pw_dir='/home/kanchan', pw_uid=1000))
    def test_failed_health_check_restores_the_existing_voice_and_secrets(self, _account, run):
        with patch.object(setup, 'query', return_value=self.health), patch.object(setup.time, 'sleep'):
            with self.assertRaisesRegex(RuntimeError, 'adapter health'):
                self.activate()
        self.assertEqual(self.environment.read_text(), self.original)
        self.assertEqual(run.call_count, 2)

    def test_does_not_interrupt_an_active_conversation_or_follow_a_config_link(self):
        self.health['codex']['busy'] = True
        with patch.object(setup, 'query', return_value=self.health):
            with self.assertRaisesRegex(RuntimeError, 'conversation'):
                self.activate()
        self.assertFalse(self.backup.exists())
        linked = self.root / 'linked.env'
        linked.symlink_to(self.environment)
        with self.assertRaisesRegex(RuntimeError, 'regular'):
            setup.activate_relay(linked, self.backup)
        self.assertEqual(self.environment.read_text(), self.original)


if __name__ == '__main__':
    unittest.main()
