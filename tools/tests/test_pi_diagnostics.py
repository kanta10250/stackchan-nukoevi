import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / 'setup-pi-diagnostics.py'
spec = importlib.util.spec_from_file_location('pi_diagnostics', source)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class PiDiagnosticsTests(unittest.TestCase):
    def test_installs_bounded_logs_and_unprivileged_numeric_snapshots_idempotently(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(setup, 'run') as run:
            root = Path(directory)
            setup.install(root)
            setup.install(root)
            for name, content in setup.FILES.items():
                path = root / name.lstrip('/')
                self.assertEqual(path.read_text(), content)
                self.assertEqual(path.stat().st_mode & 0o777, 0o644)
            self.assertTrue((root / 'var/log/journal').is_dir())
            run.assert_any_call('systemctl', 'enable', '--now', 'stackchan-power-snapshot.timer')
            run.assert_any_call('journalctl', '--sync')
            journal = setup.FILES['/etc/systemd/journald.conf.d/60-stackchan-diagnostics.conf']
            self.assertIn('SystemMaxUse=64M', journal)
            self.assertIn('MaxRetentionSec=7day', journal)
            service = setup.FILES['/etc/systemd/system/stackchan-power-snapshot.service']
            self.assertIn('User=kanchan', service)
            self.assertEqual([line for line in service.splitlines() if line.startswith('ExecStart=')],
                             ['ExecStart=/usr/bin/vcgencmd get_throttled',
                              'ExecStart=/usr/bin/vcgencmd measure_temp'])

    def test_refuses_unknown_settings_before_changing_any_other_file(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(setup, 'run') as run:
            root = Path(directory)
            path = root / 'etc/systemd/system/stackchan-power-snapshot.timer'
            path.parent.mkdir(parents=True)
            path.write_text('existing operator settings')
            with self.assertRaisesRegex(RuntimeError, 'differs'):
                setup.install(root)
            self.assertEqual(path.read_text(), 'existing operator settings')
            self.assertEqual([item for item in root.rglob('*') if item.is_file()], [path])
            run.assert_not_called()


if __name__ == '__main__':
    unittest.main()
