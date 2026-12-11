import importlib.util
from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / 'publish-app-preview.py'
spec = importlib.util.spec_from_file_location('publication', source)
publication = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publication)


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.workspace = self.root / 'workspace'
        self.dist = self.workspace / 'dist'
        self.dist.mkdir(parents=True)
        (self.dist / 'index.html').write_text('<h1>Application</h1>')
        self.releases = self.root / 'releases'
        self.job = 'job-00000000-0000-0000-0000-000000000001'

    def publish(self):
        return publication.publish(self.workspace, self.releases, self.job)

    def test_publishes_an_immutable_snapshot_and_preserves_previous_selection_on_failure(self):
        selected = self.publish()
        self.assertEqual((self.releases / 'current').resolve(), selected.resolve())
        self.assertEqual((selected / 'index.html').stat().st_mode & 0o777, 0o444)
        (self.dist / 'index.html').write_text('editing again')
        self.assertIn('Application', (selected / 'index.html').read_text())
        with self.assertRaises(ValueError):
            self.publish()
        self.assertEqual((self.releases / 'current').resolve(), selected.resolve())

    def test_rejects_file_links_directory_links_and_hard_links(self):
        private = self.root / 'private.js'
        private.write_text('PRIVATE TEST CANARY')
        for kind in ['file', 'directory', 'hard']:
            path = self.dist / ('linked' if kind == 'directory' else 'linked.js')
            if kind == 'hard':
                os.link(private, path)
            else:
                path.symlink_to(self.root if kind == 'directory' else private)
            with self.assertRaises((ValueError, OSError)):
                self.publish()
            self.assertFalse((self.releases / 'current').exists())
            path.unlink()

    def test_rejects_linked_dist_missing_entrypoint_and_oversized_files(self):
        (self.dist / 'index.html').unlink()
        with self.assertRaises(ValueError):
            self.publish()
        (self.dist / 'index.html').write_bytes(b'x' * (2 * 1024 * 1024 + 1))
        with self.assertRaises(ValueError):
            self.publish()
        (self.dist / 'index.html').unlink()
        self.dist.rmdir()
        self.dist.symlink_to(self.root)
        with self.assertRaises(OSError):
            self.publish()

    def test_rejects_invalid_release_id_before_creating_output(self):
        with self.assertRaises(ValueError):
            publication.publish(self.workspace, self.releases, '../escape')
        self.assertFalse(self.releases.exists())

    def old_releases(self):
        selected = self.publish()
        os.utime(selected, (1, 1))
        for number in range(2, 8):
            path = self.releases / ('job-00000000-0000-0000-0000-' + str(number).zfill(12))
            path.mkdir()
            (path / 'index.html').write_text('older release')
        self.job = 'job-00000000-0000-0000-0000-000000000008'
        return selected

    def test_retention_keeps_the_current_selection_even_if_it_is_oldest(self):
        old = self.old_releases()
        new = self.publish()
        self.assertTrue(old.exists())
        self.assertEqual((self.releases / 'current').resolve(), new.resolve())
        self.assertLessEqual(len(list(self.releases.glob('job-*'))), 5)

    def test_retention_failure_does_not_change_the_visible_release(self):
        old = self.old_releases()
        with patch.object(publication.shutil, 'rmtree', side_effect=OSError('retention unavailable')):
            with self.assertRaises(OSError):
                self.publish()
        self.assertEqual((self.releases / 'current').resolve(), old.resolve())


if __name__ == '__main__':
    unittest.main()
