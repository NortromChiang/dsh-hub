"""Installed plugin verification shared by the desktop and managed profiles."""
import os,json,hashlib
from pathlib import Path
ARCHIVES=Path(__file__).resolve().parents[2]/'release'
CODING='@jingyi0605/codingns4dsh'
WORKFLOWS='@local/dsh-workflows'
def ensure(value, code):
    if not value:
        raise RuntimeError(code)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def directory(path):
    ensure(path.resolve(strict=True) == path and path.is_dir()
           and path.stat().st_uid == os.getuid() and not path.stat().st_mode & 0o022, 'unsafe-directory')
    return path


def regular(path):
    ensure(path.resolve(strict=True) == path and path.is_file()
           and path.stat().st_uid == os.getuid(), 'unsafe-file')
    return path


def verify_packages(profile, expected):
    import tarfile
    directory(profile)
    pkg = json.loads(regular(profile / 'package.json').read_text())
    bundles = pkg['dsh']['profile']['bundles']
    ensure(set(pkg['dependencies']) == set(expected) and len(set(bundles)) == len(bundles), 'profile-membership')
    for name, row in expected.items():
        dep = pkg['dependencies'][name]
        ensure(dep.startswith('file:/') and bundles.count(name) == 1, 'plugin-not-pinned')
        path = regular(Path(dep[5:]))
        ensure(digest(path) == row['sha256'], 'archive-mismatch')
        root = directory(profile / 'node_modules' / name)
        checked = set()
        with tarfile.open(path, 'r:gz') as archive:
            for item in archive:
                if item.isdir():
                    continue
                rel = Path(item.name)
                ensure(item.isfile() and len(rel.parts) > 1 and rel.parts[0] == 'package'
                       and '..' not in rel.parts and item.name not in checked, 'bad-archive-member')
                checked.add(item.name)
                dest = regular(root.joinpath(*rel.parts[1:]))
                ensure(digest(dest) == hashlib.sha256(archive.extractfile(item).read()).hexdigest(), 'installed-bytes')
        meta = json.loads(regular(root / 'package.json').read_text())
        ensure('package/package.json' in checked and meta['version'] == row['version']
               and meta['name'] == name, 'installed-identity')
    return pkg


def reject_escaping_links(root):
    for folder, dirs, files in os.walk(root, followlinks=False):
        for path in dirs + files:
            p = Path(folder)/path
            if p.is_symlink():
                ensure(not os.path.isabs(os.readlink(p)) and p.resolve().is_relative_to(root), 'escaping-link')


