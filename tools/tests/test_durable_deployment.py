import ast
from pathlib import Path
import os
import secrets
import stat
import tempfile
import unittest
import uuid
from unittest.mock import patch


def writers():
    root = Path(__file__).resolve().parents[1]
    for name in ['deploy-development-worker.py', 'setup-voicevox.py', 'setup-pi-diagnostics.py']:
        tree = ast.parse((root / name).read_text())
        if name == 'deploy-development-worker.py':
            remote = next(node.value.value for node in tree.body if isinstance(node, ast.Assign)
                          and any(isinstance(target, ast.Name) and target.id == 'REMOTE' for target in node.targets))
            tree = ast.parse(remote)
        function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'write')
        namespace = {'Path': Path, 'os': os, 'secrets': secrets, 'uuid': uuid}
        exec(compile(ast.Module(body=[function], type_ignores=[]), name, 'exec'), namespace)
        yield name, namespace['write']


class DurableDeploymentTests(unittest.TestCase):
    def test_flushes_file_before_replacement_and_directory_afterwards(self):
        for name, write in writers():
            with self.subTest(writer=name), tempfile.TemporaryDirectory() as directory:
                target = Path(directory) / 'source.ts'
                events = []
                fsync, replace = os.fsync, os.replace

                def sync(fd):
                    events.append('directory' if stat.S_ISDIR(os.fstat(fd).st_mode) else 'file')
                    return fsync(fd)

                def rename(source, destination):
                    events.append('replace')
                    return replace(source, destination)

                with patch.object(os, 'fsync', side_effect=sync), patch.object(os, 'replace', side_effect=rename):
                    write(target, 'complete source\n', 0o600)
                self.assertEqual(events, ['file', 'replace', 'directory'])
                self.assertEqual(target.read_text(), 'complete source\n')
                self.assertEqual(target.stat().st_mode & 0o777, 0o600)

    def test_failed_replacement_keeps_existing_contents_and_removes_temporary_file(self):
        for name, write in writers():
            with self.subTest(writer=name), tempfile.TemporaryDirectory() as directory:
                target = Path(directory) / 'source.ts'
                target.write_text('old source')
                with patch.object(os, 'replace', side_effect=OSError('simulated failure')):
                    with self.assertRaises(OSError):
                        write(target, 'new source')
                self.assertEqual(target.read_text(), 'old source')
                self.assertEqual(list(Path(directory).iterdir()), [target])

    def test_does_not_follow_a_link_to_private_settings(self):
        for name, write in writers():
            with self.subTest(writer=name), tempfile.TemporaryDirectory() as directory:
                private = Path(directory) / 'private'
                private.write_text('private fixture')
                linked = Path(directory) / 'linked'
                linked.symlink_to(private)
                with self.assertRaises(RuntimeError):
                    write(linked, 'replacement')
                self.assertEqual(private.read_text(), 'private fixture')


if __name__ == '__main__':
    unittest.main()
