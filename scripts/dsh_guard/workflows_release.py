"""Freeze or independently verify a DSH Workflows candidate. Never activates it."""
import argparse
import json
import os
import re
import shutil
import subprocess
import tarfile
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

PLUGIN = '@local/dsh-workflows'
SCRIPT = 'workflows_release.py'
ENTRY = {'main': './src/host.mjs', 'client': './ui/client.js', 'patch': './cordis.patch.yml'}
RUNTIME = {'src', 'adapter', 'guard', 'skills'}
SOURCES = RUNTIME | {'ui', 'tests'}
ROOT_FILES = {'README.md', 'package.json', 'cordis.patch.yml', 'package-lock.json', 'LICENSE'}
REQUIRED = {'package.json', 'cordis.patch.yml', 'README.md', 'src/host.mjs', 'ui/client.js',
            'skills/workflow-roles/SKILL.md', 'skills/workflow-roles/roles.json',
            'adapter/index.mjs', 'guard/index.mjs'}
TEAM_RUNTIME = (
    {'skills/workflow/SKILL.md'} |
    {'skills/'+group+'/'+name+'/SKILL.md' for group, names in (
        ('coordinators', ('architect', 'dispatcher')),
        ('workers', ('acceptor', 'designer', 'developer', 'investigator', 'reviewer')),
        ('workflows', ('standard-development', 'independent-review', 'investigation')),
    ) for name in names} |
    {'src/'+name+'.mjs' for name in (
        'team-actions', 'team-engine', 'team-host', 'team-journal', 'team-mailbox', 'team-models',
        'team-plan', 'team-runner', 'team-view', 'project', 'skills', 'briefing', 'native-driver',
        'collaboration-bridge', 'collaboration-tool', 'collaboration-stdio',
    )}
)
TEAM_TESTS = {'tests/'+name+'.test.mjs' for name in (
    'collaboration-bridge', 'project', 'skills', 'team-actions', 'team-host', 'team-engine',
    'team-journal', 'role-chat-browser', 'ui-browser',
)}
PLAN_RUNTIME = {'src/team-changes.mjs', 'src/team-design.mjs', 'skills/workers/design-reviewer/SKILL.md',
                'tests/native-driver.test.mjs'}
FORMAT = 'dsh-workflows-candidate-v1'
HERE = Path(__file__).resolve()
HUB = next((p for p in HERE.parents if (p / 'source/plugins').is_dir()), None)
TEMP = HUB.parent / '_tmp' if HUB else Path(os.environ.get('TMPDIR', '_tmp')).absolute()
LIMIT = 16 * 1024 * 1024


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def file(path):
    require(path.absolute() == path.resolve(strict=True) and path.is_file()
            and path.stat().st_size <= LIMIT, f'Not a regular release input: {path}')
    return path


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + '\n',
                    encoding='utf-8')


def files(root):
    require(root.is_absolute() and root.resolve(strict=True) == root and root.is_dir(),
            f'Unsafe root: {root}')
    result = {}
    for path in sorted(root.rglob('*')):
        relative = path.relative_to(root).as_posix()
        require(not path.is_symlink() and re.fullmatch(r'[A-Za-z0-9_@.\-+/]+', relative),
                f'Invalid link or name: {relative}')
        if not path.is_dir():
            result[relative] = digest(file(path))
    return result


def inspect_source(src):
    tree = files(src)
    for key in tree:
        parts = key.split('/')
        require(key in ROOT_FILES or (parts[0] in SOURCES and len(parts) > 1 and
                all(not p.startswith('.') and p != 'node_modules' for p in parts) and
                key.endswith(('.js', '.mjs', '.json', '.md', '.css', '.html', '.yml'))),
                f'Unexpected source file: {key}')
    require(REQUIRED <= set(tree), f'Missing source files: {sorted(REQUIRED - set(tree))}')
    require(any(name.startswith('tests/') and name.endswith('.test.mjs') for name in tree),
            'Missing regression tests')
    pkg = json.loads((src / 'package.json').read_bytes())
    require(pkg['name'] == PLUGIN and pkg.get('type') == 'module' and
            re.fullmatch(r'\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?', pkg['version']),
            'Unexpected package identity')
    if int(pkg['version'].split('.')[0]) >= 1:
        version = tuple(map(int, pkg['version'].split('.')[:2]))
        required = TEAM_RUNTIME | TEAM_TESTS | (PLAN_RUNTIME if version >= (1, 1) else set())
        missing = required - tree.keys()
        require(not missing, f'Missing collaboration files: {sorted(missing)}')
    require(pkg['main'] == pkg['exports']['.'] == ENTRY['main'] and
            pkg['exports']['./client'] == ENTRY['client'] and
            pkg['exports']['./cordis.patch.yml'] == pkg['dsh']['bundle']['patch'] == ENTRY['patch']
            and pkg['dsh']['manifestVersion'] == 1, 'Host/client or patch entry differs')
    require(pkg['engines']['dsh'] and pkg['engines']['node'], 'Missing runtime requirements')
    require(not any(pkg.get(k) for k in ['dependencies', 'devDependencies', 'optionalDependencies',
            'peerDependencies', 'bundledDependencies', 'bundleDependencies', 'workspaces']),
            'This format is for dependency-free workflow builds only')
    require(PLUGIN in (src / 'cordis.patch.yml').read_text(encoding='utf-8'),
            'Cordis registration missing')
    return pkg, tree


def inspect_package(archive, tree):
    required = REQUIRED | {path for path in tree if path.split('/')[0] in RUNTIME}
    seen = set()
    total = 0
    with tarfile.open(file(archive), 'r:gz') as tg:
        for member in tg:
            name = member.name.removeprefix('package/')
            require(member.isfile() and member.name == 'package/' + name and name in tree and
                    name not in seen and (name in required or name == 'LICENSE'),
                    f'Unexpected or duplicate archive member: {name}')
            total += member.size
            require(total <= LIMIT, 'Package exceeds the candidate format limit')
            require(sha256(tg.extractfile(member).read()).hexdigest() == tree[name],
                    f'Source and deployed member differ: {name}')
            seen.add(name)
    require(required <= seen, f'Package missing runtime files: {sorted(required - seen)}')


def filename(pkg):
    return f"local-dsh-workflows-{pkg['version']}.tgz"


def build(src, output):
    # Fresh npm cache, no lifecycle scripts, network, ambient project settings,
    # or installed dependency tree required.
    # npm packs the source mode. A 0077 checkout must match a 0022 checkout.
    # Normalize only the private copy, never the developer's worktree.
    inspect_source(src)
    clean = output / 'inputs'
    shutil.copytree(src,clean)
    for member in clean.rglob('*'):
        if member.is_file():
            member.chmod(0o644)
    src = clean
    env = {k: os.environ[k] for k in ('PATH', 'LANG', 'LC_ALL') if k in os.environ}
    env.update(TMPDIR=str(output), HOME=str(output), npm_config_cache=str(output / 'npm-cache'),
               npm_config_ignore_scripts='true', npm_config_update_notifier='false',
               npm_config_offline='true', npm_config_audit='false')
    def run(*args):
        return subprocess.check_output(args, cwd=src, env=env, text=True, timeout=90).strip()
    versions = {'node': run('node', '--version'), 'npm': run('npm', '--version')}
    report, = json.loads(run('npm', 'pack', '--offline', '--ignore-scripts', '--json',
                             '--pack-destination', str(output)))
    require(report['name'] == PLUGIN and report['filename'] == filename(report),
            'Unexpected npm result')
    return file(output / report['filename']), versions


