"""Run the isolated Hub regressions. Never launch a desktop or contact a provider."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
HUB = HERE.parents[2]
PROJECT = HUB
TMP = HUB.parent / '_tmp'
TESTS = HERE / 'tests'
MAC_APP = Path('/Applications/DeepSeek Harness.app')
CURRENT = HUB / 'release'

SUITE = ('git-panel', 'git-workflow', 'review-host', 'history-origin', 'old-search',
         'old-search45', 'search6', 'search-batch', 'search-performance', 'submission', 'task-journal',
         'receipt-lifecycle', 'empty-page', 'search-probe', 'late-command', 'queue-loop')
DUAL = ('empty-page', 'search-probe', 'late-command', 'history-origin', 'receipt-lifecycle', 'task-journal')


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def node24():
    node = shutil.which('node')
    require(node, 'Expected Node 24 in PATH')
    meta = json.loads(subprocess.check_output(
        [node, '-p', 'JSON.stringify([process.versions.node, process.platform, process.arch])'],
        env={'TMPDIR': str(TMP)}))
    require(meta[0].startswith('24.'), 'Expected Node 24, got ' + meta[0])
    return Path(node).resolve(), meta


def runtime_at(work, supplied, receipt, env):
    if supplied:
        runtime = supplied.resolve(strict=True)
    else:
        sys.path.insert(0, str(HUB / 'scripts'))
        from hub_config import load
        desktop = load()['desktop']
        require(desktop.get('runtime'), 'Supply --runtime or configure desktop.runtime')
        archive = Path(desktop['runtime'])
        require(archive.resolve(strict=True) == archive and archive.is_file()
                and digest(archive) == receipt['runtimeSha256'], 'Unverified Linux installer')
        subprocess.run(['/usr/bin/tar', '-xzf', archive, '-C', work],
                       check=True, env=env, timeout=180)
        runtime = work / 'app/node_modules/@deepseek-ai'
    require(runtime.name == '@deepseek-ai' and runtime.parent.name == 'node_modules',
            '--runtime must point to node_modules/@deepseek-ai')
    lock = runtime.parents[1] / 'package-lock.json'
    require(lock.resolve() == lock and digest(lock) == digest(CURRENT / 'linux-package-lock.json'),
            'Linux package lock mismatch')
    version = json.loads((runtime / 'dsh/package.json').read_bytes())['version']
    require(version == receipt['host'], 'Runtime version mismatch')
    env['CODINGNS_STAGE0_RUNTIME_DIR'] = str(runtime)
    print('Runtime', version, '(provided)' if supplied else '(verified installer)', flush=True)
    return runtime


def mac_flock(work, runtime, arch, receipt, env):
    # The Linux library requests a native flock binding for the executing OS.
    # Resolve the real, signed local addon without modifying either runtime.
    info = plistlib.loads((MAC_APP / 'Contents/Info.plist').read_bytes())
    require(info['CFBundleShortVersionString'] == receipt['host'], 'Unexpected Mac version')
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', '-R',
                    '=anchor apple generic and certificate leaf[subject.OU] = "NAN929V4UM" and identifier "com.deepseek.dsh"',
                    MAC_APP], check=True, timeout=120, env=env)
    pkg = '@deepseek-ai/node-addon-system-darwin-' + arch
    location = Path('dsh/node_modules') / pkg
    resources = MAC_APP / 'Contents/Resources'
    with (resources / 'app.asar').open('rb') as archive:
        _, size, _, length = struct.unpack('<4I', archive.read(16))
        require(length <= size <= 128 << 20, 'Unexpected asar header')
        entry = json.loads(archive.read(length))
        for part in (*location.parts, 'package.json'):
            entry = entry['files'][part]
        archive.seek(8 + size + int(entry['offset']))
        raw = archive.read(entry['size'])
    meta = json.loads(raw)
    deps = json.loads((runtime / 'node-addon-system/package.json').read_bytes())
    binary = resources / 'app.asar.unpacked' / location / 'bin/system.node'
    require(binary.is_file() and binary.resolve() == binary and meta['name'] == pkg and
            deps['optionalDependencies'][pkg] == meta['version'], 'Unexpected system addon')
    modules = work / 'native-modules'
    target = modules / pkg
    target.mkdir(parents=True)
    (target / 'package.json').write_bytes(raw)
    (target / 'bin').symlink_to(binary.parent, target_is_directory=True)
    env['NODE_PATH'] = str(modules)


def run_tests(cmd, env):
    task = subprocess.run(cmd, cwd=PROJECT, env=env, text=True, capture_output=True, timeout=360)
    output = task.stdout + task.stderr
    if task.returncode:
        print(output, file=sys.stderr)
        raise RuntimeError('Regression failure')
    return output


def run_node(role, names, node, env):
    specs = [TESTS / (name + '.test.mjs') for name in names]
    desktop = HUB / 'source/plugins/desktop-projects/test'
    required = {'edit', 'guest-selection', 'navigation', 'workspace'}
    files = sorted(desktop.glob('*.test.mjs'))
    require({name+'.test.mjs' for name in required} <= {f.name for f in files}, 'Missing project tree tests')
    specs.extend(files)
    output = run_tests([node, '--test', '--test-reporter=tap', '--test-concurrency=3', *specs],
                       {**env, 'DSH_GUARD_ROLE': role})
    stats = {k: int(v) for k, v in re.findall(
        r'^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$', output, re.M)}
    minimum = {'mac': 108, 'linux': 48}[role]
    require(stats['tests'] >= minimum and stats['pass'] == stats['tests'] and
            not any(stats[k] for k in ('fail','cancelled','skipped','todo')),
            'Incomplete Node regression: ' + str(stats))
    print(role, json.dumps(stats), flush=True)
    for line in output.splitlines():
        if line.startswith('# {"trials":'):
            print('Isolated search', line[2:], flush=True)
    return stats['pass']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, default=os.environ.get('DSH_GUARD_SOURCE'),
                        help='Candidate src directory (defaults to DSH_GUARD_SOURCE)')
    parser.add_argument('--runtime', type=Path, help='Extracted Linux app/node_modules/@deepseek-ai')
    args = parser.parse_args()
    if not args.source:
        parser.error('Provide --source or set DSH_GUARD_SOURCE')
    os.umask(0o077)
    TMP.mkdir(exist_ok=True)
    require(TMP.resolve() == TMP, 'Project _tmp must not be a link')
    os.environ.update(TMPDIR=str(TMP), PYTHONDONTWRITEBYTECODE='1')
    source = args.source.resolve(strict=True)
    for module in ('history-mac/src/search-index.mjs', 'history-web/src/history-projection.mjs',
                   'tree/runtime-support/observer.py'):
        require((source / module).is_file(), 'Missing candidate source ' + module)
    node, (version, platform, arch) = node24()
    print('Source', source, 'Node', version, platform, arch, flush=True)
    receipt = json.loads((CURRENT / 'acceptance.json').read_bytes())
    with TemporaryDirectory(prefix='dsh-guard-hub-', dir=TMP) as directory:
        work = Path(directory)
        for name in ('home', 'tmp'):
            (work / name).mkdir()
        env = dict(TMPDIR=str(work / 'tmp'), PYTHONDONTWRITEBYTECODE='1',
                   HOME=str(work / 'home'), PATH=str(node.parent) + os.pathsep + os.defpath,
                   LANG='en_US.UTF-8', DSH_TELEMETRY_DISABLED='1', DSH_GUARD_SOURCE=str(source))
        runtime = runtime_at(work, args.runtime, receipt, env)
        if platform == 'darwin':
            mac_flock(work, runtime, arch, receipt, env)
        else:
            require((platform, arch) == ('linux', 'x64'), 'Expected macOS or Linux x64')
        for helper in ('tests/search-desktop.mjs', 'queue/desktop-exit.mjs'):
            subprocess.run([node, '--check', HERE / helper], env=env, check=True)
        passed = run_node('mac', SUITE, node, env)
        passed += run_node('linux', DUAL, node, env)
        result = run_tests([sys.executable, '-B', TESTS / 'queue-check.py'], env)
        count = re.search(r'^Ran (\d+) tests? ', result, re.M)
        require(count and int(count[1]) >= 4 and result.strip().endswith('OK'),
                'Incomplete queue audit: ' + result)
        print(f'Passed {passed} Node and {count[1]} Python tests. Desktop probes are separate.')


if __name__ == '__main__':
    main()
