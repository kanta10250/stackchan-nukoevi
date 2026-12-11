import importlib.util
from pathlib import Path
import tempfile
import unittest


source = Path(__file__).resolve().parents[1] / 'setup-app-development.py'
spec = importlib.util.spec_from_file_location('app_setup', source)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class MemoryControllerSetupTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.controllers = self.root / 'controllers'
        self.controllers.write_text('cpu pids\n')
        self.boot = self.root / 'cmdline.txt'
        self.original = 'console=tty1 root=PARTUUID=example-02 rootwait\n'
        self.boot.write_text(self.original)
        self.backups = self.root / 'backups'

    def enable(self):
        return setup.enable_memory_controller(self.controllers, self.boot, self.backups)

    def test_preserves_arguments_and_private_backup_then_leaves_pending_change_alone(self):
        self.assertTrue(self.enable())
        self.assertEqual(self.boot.read_text(), self.original.rstrip('\n') + ' cgroup_enable=memory\n')
        backup = list(self.backups.iterdir())
        self.assertEqual(len(backup), 1)
        self.assertEqual(backup[0].read_text(), self.original)
        self.assertEqual(backup[0].stat().st_mode & 0o777, 0o600)
        self.assertTrue(self.enable())
        self.assertEqual(list(self.backups.iterdir()), backup)

    def test_does_not_touch_boot_configuration_when_controller_is_active(self):
        self.controllers.write_text('cpu memory pids\n')
        self.assertFalse(self.enable())
        self.assertEqual(self.boot.read_text(), self.original)
        self.assertFalse(self.backups.exists())

    def test_rejects_multiline_and_linked_boot_configuration_without_changing_them(self):
        self.boot.write_text(self.original + 'unexpected second line\n')
        with self.assertRaises(RuntimeError):
            self.enable()
        self.assertFalse(self.backups.exists())
        self.boot.unlink()
        target = self.root / 'target.txt'
        target.write_text(self.original)
        self.boot.symlink_to(target)
        with self.assertRaises(RuntimeError):
            self.enable()
        self.assertEqual(target.read_text(), self.original)


class RuntimeInstallationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.package = self.root / 'package'
        self.package.mkdir()
        for name, version in [('bun', '1.4.3'), ('codex', 'codex-cli 0.173.0'),
                              ('codex-code-mode-host', 'host'), ('codex-exec-server', 'exec')]:
            path = self.package / name
            path.write_text('#!/bin/sh\nprintf "%s\\n" "' + version + '"\n')
            path.chmod(0o755)
        (self.package / 'auth.json').write_text('private account state')
        self.installed = self.root / 'installed'

    def install(self):
        setup.install_runtime_executables(self.package / 'bun', self.package / 'codex', self.installed)

    def test_installs_matching_helpers_without_account_state(self):
        self.install()
        self.assertEqual(set(path.name for path in self.installed.iterdir()),
                         {'bun', 'codex', 'codex-code-mode-host', 'codex-exec-server'})
        for path in self.installed.iterdir():
            self.assertEqual(path.read_bytes(), (self.package / path.name).read_bytes())
            self.assertEqual(path.stat().st_mode & 0o777, 0o755)

    def test_missing_helper_preserves_existing_runtime(self):
        self.install()
        original = {path.name: path.read_bytes() for path in self.installed.iterdir()}
        (self.package / 'codex-code-mode-host').unlink()
        with self.assertRaisesRegex(RuntimeError, 'codex-code-mode-host'):
            self.install()
        self.assertEqual({path.name: path.read_bytes() for path in self.installed.iterdir()}, original)


if __name__ == '__main__':
    unittest.main()
