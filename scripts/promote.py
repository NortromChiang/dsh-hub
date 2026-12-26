#!/usr/bin/env python3
"""Restore release/latest from a verified build of the pinned release on macOS.

The input is the output directory of scripts/build.py. Neither the source
directory nor any installed profile, release record or private map is changed.
"""
import argparse
import ctypes
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

import build
import hub_skill
import privacy
from dsh_guard import active_releases

RELEASE = build.ROOT/'release'
SWAP, EXCLUSIVE = 2, 4  # Darwin RENAME_SWAP and RENAME_EXCL


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def identity(path):
    st = path.lstat()
    require(stat.S_ISDIR(st.st_mode) and path.resolve(strict=True) == path
            and st.st_uid == os.getuid() and not st.st_mode & 0o022, 'Unsafe release directory')
    return st.st_dev, st.st_ino


def read(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == os.getuid()
                and not st.st_mode & 0o022, 'Unsafe release file')
        return f.read()


def records():
    raw = read(RELEASE/'manifest.json')
    manifest = active_releases.manifest()
    require(json.loads(raw) == manifest, 'Pinned release changed')
    metadata = {k: manifest[k] for k in ('host','profiles')}
    sums = read(RELEASE/'SHA256SUMS')
    require(build.checksums(metadata).encode() == sums, 'Pinned checksums differ')
    privacy.scan('manifest.json', raw)
    privacy.scan('SHA256SUMS', sums)
    expected = {}
    for rows in metadata['profiles'].values():
        for row in rows.values():
            name, digest = row['file'], row['sha256']
            require(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.+-]*\.tgz', name)
                    and re.fullmatch(r'[0-9a-f]{64}', digest)
                    and expected.setdefault(name, digest) == digest, 'Invalid release member')
    require(len(expected) == len(set(k.casefold() for k in expected)) == 8, 'Ambiguous archive set')
    return metadata, sums, expected


def verify(folder, reference, *, build_output=False):
    before = identity(folder)
    metadata, sums, expected = reference
    files = set(expected)
    if build_output:
        files.update(('manifest.json', 'SHA256SUMS'))
    require(set(os.listdir(folder)) == files, 'Unexpected release contents')
    if build_output:
        # build.py emits the two distribution fields. The tracked manifest
        # additionally binds sourceCommit via active_releases.manifest().
        raw = read(folder/'manifest.json')
        require(raw == (json.dumps(metadata, sort_keys=True, indent=2)+'\n').encode()
                and read(folder/'SHA256SUMS') == sums, 'Build records differ')
    # Do not decompress arbitrary inputs until the pinned bytes match.
    for name, digest in expected.items():
        require(sha256(read(folder/name)).hexdigest() == digest, 'Archive digest mismatch')
    # inventory() runs privacy.scan on each archive and all nested entries.
    require(build.inventory(folder) == metadata, 'Archive identities or roles differ')
    require(identity(folder) == before and set(os.listdir(folder)) == files, 'Release changed during verification')
    return before


def rename(fd, source, destination, operation):
    fn = ctypes.CDLL(None, use_errno=True).renameatx_np
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    if fn(fd, os.fsencode(source.name), fd, os.fsencode(destination.name), operation):
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def cleanup(folder, expected_id, expected):
    """Never recursively delete a replaced directory or an unrecognized file."""
    require(identity(folder) == expected_id, 'Unexpected staging directory, preserved for review')
    names = set(os.listdir(folder))
    require(names <= set(expected), 'Unexpected staging contents, preserved for review')
    for name in names:
        require(sha256(read(folder/name)).hexdigest() == expected[name], 'Changed staging member, preserved')
    for name in names:
        (folder/name).unlink()
    folder.rmdir()


def promote(source):
    require(sys.platform == 'darwin', 'This command requires macOS')
    source = Path(source)
    require('..' not in source.parts, 'Parent traversal is not allowed')
    source = source.absolute()
    require(RELEASE == active_releases.CURRENT and RELEASE not in source.parents
            and source not in RELEASE.parents and source != RELEASE, 'Overlapping release paths')
    release_id = identity(RELEASE)
    fd = os.open(RELEASE, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(identity(RELEASE) == release_id, 'Release path changed')
        reference = records()
        metadata, _, expected = reference
        # Check the same pinned inventory without requiring an installed skill.
        hub_skill.expected_files(metadata)
        source_id = verify(source, reference, build_output=True)
        latest = RELEASE/'latest'
        old_id = identity(latest) if os.path.lexists(latest) else None
        if old_id and os.listdir(latest):
            verify(latest, reference)
        stage = Path(tempfile.mkdtemp(dir=RELEASE, prefix='.staging-'))
        new_id = identity(stage)
        discard = new_id
        try:
            for name, digest in expected.items():
                raw = read(source/name)
                require(sha256(raw).hexdigest() == digest, 'Build changed while copying')
                with (stage/name).open('xb') as target:
                    target.write(raw)
                    target.flush()
                    os.fsync(target.fileno())
            require(verify(stage, reference) == new_id and identity(source) == source_id
                    and identity(RELEASE) == release_id and records() == reference, 'Release changed before exchange')
            if old_id:
                require(identity(latest) == old_id, 'Destination replaced')
                if os.listdir(latest):
                    verify(latest, reference)
            rename(fd, stage, latest, SWAP if old_id else EXCLUSIVE)
            discard = None
            try:
                require(verify(latest, reference) == new_id and records() == reference, 'Post-exchange drift')
                if old_id:
                    require(identity(stage) == old_id, 'Previous directory changed')
                    if os.listdir(stage):
                        verify(stage, reference)
            except BaseException:
                # Leave the prior directory intact on any ambiguous exchange.
                require(identity(latest) == new_id and (not old_id or identity(stage) == old_id),
                        'Cannot safely reverse exchange, both directories preserved')
                rename(fd, latest, stage, SWAP if old_id else EXCLUSIVE)
                require((identity(latest) == old_id) if old_id else not os.path.lexists(latest),
                        'Release restoration failed')
                discard = new_id
                raise
            discard = old_id
        finally:
            if discard is not None:
                cleanup(stage, discard, expected)
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, help='Clean build.py output with both records and eight archives')
    args = parser.parse_args()
    os.umask(0o077)
    privacy.load_private_words()
    promote(args.output)
    print('Verified and installed eight pinned archives in release/latest.')


if __name__ == '__main__':
    main()
