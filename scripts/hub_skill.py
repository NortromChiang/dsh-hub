"""Check the release index and the local DSH Hub skill. Only sync writes files."""
import argparse
import os
from pathlib import Path
import re
import stat
import tempfile

from dsh_guard.active_releases import manifest

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = 'skills/dsh-hub/SKILL.md.in'
CODING = '@jingyi0605/codingns4dsh'


def verify_index(readme, release):
    """Check both roles even when the local background and README agree."""
    mac, web = (release['profiles'][role] for role in ('mac', 'linux'))

    def version(profile, name):
        value = profile[name]['version']
        if name == CODING:
            match = re.fullmatch(r'0\.2\.3-beta\.10\.ux\.(\d+)', value)
            if match:
                return 'UX' + match[1]
        return value

    expected = {
        'desktop-projects': ('Desktop ' + version(mac, '@local/dsh-desktop-projects'),
                             'Guest ' + version(web, '@local/dsh-project-guest')),
    }
    for component in ('history-catalog', 'usage-ledger', 'codingns4dsh', 'workflows'):
        name = CODING if component == 'codingns4dsh' else '@local/dsh-' + component
        expected[component] = (version(mac, name), version(web, name))

    shared = {CODING, '@local/dsh-workflows', '@local/dsh-history-catalog', '@local/dsh-usage-ledger'}
    if set(mac) != shared | {'@local/dsh-desktop-projects'} or set(web) != shared | {'@local/dsh-project-guest'}:
        raise RuntimeError('README.md plugin index differs from manifest membership')
    section = readme.partition('## 插件索引\n')[2].split('\n## ', 1)[0]
    rows = {}
    for line in section.splitlines():
        if not line.startswith('| ['):
            continue
        cells = [cell.strip() for cell in line.strip('|').split('|')]
        link = re.fullmatch(r'\[[^]]+\]\(source/plugins/([^/]+)/[^)]*\)', cells[0])
        if not link or len(cells) != 3 or link[1] in rows:
            raise RuntimeError('README.md: malformed or duplicate plugin row')
        rows[link[1]] = tuple(cells[1:])
    if rows != expected:
        changed = sorted(k for k in rows.keys() | expected.keys() if rows.get(k) != expected.get(k))
        raise RuntimeError('README.md plugin index differs from manifest: ' + ', '.join(changed))
    if not re.search(r'\bDSH ' + re.escape(release['host']) + r'(?![\w.-])', readme) or '`/workflow`' not in readme:
        raise RuntimeError('README.md: check the supported Host and workflow command')


def expected_files(release=None):
    readme = (ROOT/'README.md').read_bytes()
    verify_index(readme.decode(), manifest() if release is None else release)
    template = (ROOT/TEMPLATE).read_text(encoding='utf-8')
    if not (template.startswith('---\nname: dsh-hub\n') and '({{HUB}}/README.md)' in template
            and '(references/README.md)' in template and 'scripts/hub_skill.py check' in template):
        raise RuntimeError('Invalid DSH Hub skill template')
    for path in re.findall(r'\(\{\{HUB\}\}/([^#)]+)', template):
        if not (ROOT/path).is_file():
            raise RuntimeError('Broken repository link in DSH Hub skill template: ' + path)
    return {'references/README.md': readme,
            'SKILL.md': template.replace('{{HUB}}', str(ROOT)).encode()}


def installed(path):
    if path.resolve() != path:
        raise RuntimeError('Refusing a linked skill path')
    if not path.exists():
        return None
    info = path.lstat()
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and info.st_nlink == 1 and not info.st_mode & 0o022):
        raise RuntimeError('Unsafe shared skill file')
    return path.read_bytes()


def replace(path, data):
    with tempfile.TemporaryDirectory(dir=ROOT.parent/'_tmp', prefix='hub-skill-') as temp:
        staged = Path(temp)/'file'
        with staged.open('xb') as stream:
            stream.write(data)
        staged.chmod(0o600)
        os.replace(staged, path)


def check(*, sync=False):
    target = Path.home()/'.agents/skills/dsh-hub'
    wanted = expected_files()
    before = {name: installed(target/name) for name in wanted}
    changed = [name for name in wanted if before[name] != wanted[name]]
    if not changed:
        return
    if not sync:
        raise RuntimeError('Missing or stale dsh-hub skill: ' + ', '.join(changed)
                           + '. Review differences before running python3 -B scripts/hub_skill.py sync')
    (ROOT.parent/'_tmp').mkdir(mode=0o700, exist_ok=True)
    (target/'references').mkdir(mode=0o700, parents=True, exist_ok=True)
    updated = []
    try:
        for name in changed:
            if installed(target/name) != before[name]:
                raise RuntimeError('Shared skill changed during sync')
            replace(target/name, wanted[name])
            updated.append(name)
        check()
    except Exception:
        for name in reversed(updated):
            path = target/name
            if installed(path) == wanted[name]:
                if before[name] is None:
                    path.unlink()
                else:
                    replace(path, before[name])
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('check', 'sync'))
    args = parser.parse_args()
    os.umask(0o077)
    try:
        check(sync=args.action == 'sync')
    except RuntimeError as exc:
        parser.exit(1, str(exc) + '\n')
    except OSError as exc:
        parser.exit(1, 'Skill file access failed: ' + type(exc).__name__ + '\n')
    print('OK  Shared SKILL.md, README snapshot and both release profiles match')


if __name__ == '__main__':
    main()
