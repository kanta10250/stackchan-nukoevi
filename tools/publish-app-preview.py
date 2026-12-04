#!/usr/bin/env python3
"""Publish bounded static artifacts using directory descriptors, never source links."""

import argparse
import os
from pathlib import Path
import re
import shutil
import stat
import uuid

ALLOWED_SUFFIXES = {'.html', '.js', '.css', '.png', '.webp', '.ico'}


def publish(workspace, releases, job_id):
    if not re.fullmatch(r'job-[0-9a-f-]{36}', job_id):
        raise ValueError('Invalid release identity')
    workspace = Path(workspace)
    releases = Path(releases)
    if workspace.is_symlink() or releases.is_symlink():
        raise ValueError('Expected owned directories')
    releases = releases.resolve()
    source_root = os.open(workspace, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    staging = None
    try:
        source = os.open('dist', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=source_root)
        releases.mkdir(parents=True, exist_ok=True)
        staging = releases / ('.staging-' + uuid.uuid4().hex)
        staging.mkdir(mode=0o700)
        count, total = 0, 0

        def copy_directory(directory_fd, destination, depth):
            nonlocal count, total
            if depth > 4:
                raise ValueError('Artifact nesting limit exceeded')
            for name in os.listdir(directory_fd):
                if not re.fullmatch(r'[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,100}', name):
                    raise ValueError('Invalid artifact name')
                count += 1
                if count > 128:
                    raise ValueError('Artifact count limit exceeded')
                info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    child_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory_fd)
                    try:
                        child = destination / name
                        child.mkdir(mode=0o755)
                        copy_directory(child_fd, child, depth + 1)
                    finally:
                        os.close(child_fd)
                    continue
                if not stat.S_ISREG(info.st_mode) or Path(name).suffix not in ALLOWED_SUFFIXES:
                    raise ValueError('Only regular static assets may be published')
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
                try:
                    info = os.fstat(fd)
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 2 * 1024 * 1024:
                        raise ValueError('Invalid or oversized artifact')
                    data = bytearray()
                    while True:
                        chunk = os.read(fd, 65536)
                        if not chunk:
                            break
                        data.extend(chunk)
                        if len(data) > 2 * 1024 * 1024:
                            raise ValueError('Artifact grew beyond its limit')
                    total += len(data)
                    if total > 8 * 1024 * 1024:
                        raise ValueError('Release byte limit exceeded')
                    target = destination / name
                    target.write_bytes(data)
                    target.chmod(0o444)
                finally:
                    os.close(fd)

        try:
            copy_directory(source, staging, 0)
        finally:
            os.close(source)
        if not (staging / 'index.html').is_file():
            raise ValueError('Release must include index.html')
        destination = releases / job_id
        if destination.exists():
            raise ValueError('Release identity already exists')
        staging.chmod(0o755)
        os.replace(staging, destination)
        staging = None
        # Complete fallible retention work before switching the visible release.
        # Keep the current selection even when its mtime is older than the rest.
        current = (releases / 'current').resolve()
        previous = [path for path in releases.iterdir()
                    if re.fullmatch(r'job-[0-9a-f-]{36}', path.name)
                    and path not in (destination, current)
                    and not path.is_symlink() and path.is_dir() and path.stat().st_uid == os.getuid()]
        for path in sorted(previous, key=lambda item: item.stat().st_mtime, reverse=True)[3:]:
            shutil.rmtree(path)
        link = releases / ('.current-' + uuid.uuid4().hex)
        try:
            link.symlink_to(destination)
            os.replace(link, releases / 'current')
        finally:
            link.unlink(missing_ok=True)
        return destination
    finally:
        os.close(source_root)
        if staging is not None:
            shutil.rmtree(staging)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('workspace')
    parser.add_argument('releases')
    parser.add_argument('job_id')
    arguments = parser.parse_args()
    publish(arguments.workspace, arguments.releases, arguments.job_id)
    print('Validated static release selected')


if __name__ == '__main__':
    main()
