#!/usr/bin/env python3
"""Linux-only isolated smoke tests; TMPDIR must point at an isolated test area."""
import hashlib
import fcntl
import os
from pathlib import Path
import subprocess
import tempfile
import shutil

here = Path(__file__).resolve().parent
sandbox = here / 'dsh-plan-sandbox'
if not os.environ.get('TMPDIR'):
    raise SystemExit('set TMPDIR to an isolated test directory')

def run(args, cwd, env=None, **kwargs):
    return subprocess.run(args, cwd=cwd, text=True, capture_output=True, timeout=30, env=env, **kwargs)

def setup(args, cwd):
    result = run(args, cwd)
    if result.returncode:
        raise AssertionError((args, result.stdout, result.stderr))

def contents(root):
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in root.rglob('*') if p.is_file() and not p.is_symlink()}

with tempfile.TemporaryDirectory(prefix='dsh-plan-sandbox-', dir=os.environ['TMPDIR']) as work:
    repo = Path(work) / 'repo'
    repo.mkdir()
    for args in (['git', 'init', '-q'], ['git', 'config', 'user.email', 'fixture@example.invalid'],
                 ['git', 'config', 'user.name', 'Fixture']):
        setup(args, repo)
    # Git starts preload threads independently of index.threads for large indexes.
    populate = repo / 'large-index'
    populate.mkdir()
    for index in range(550):
        (populate / f'entry-{index:03}').write_text('baseline\n')
    setup(['git', 'config', 'core.preloadIndex', 'true'], repo)
    (repo / 'tracked.txt').write_text('baseline\n')
    setup(['git', 'add', 'tracked.txt', 'large-index'], repo)
    nested = Path(work) / 'nested-source'
    nested.mkdir()
    setup(['git', 'init', '-q'], nested)
    (nested / 'nested.txt').write_text('baseline\n')
    setup(['git', 'add', 'nested.txt'], nested)
    setup(['git', '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'submodule'], nested)
    setup(['git', '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', str(nested), 'nested'], repo)
    setup(['git', 'commit', '-qm', 'fixture'], repo)
    (repo / 'tracked.txt').write_text('modified\n')
    (repo / 'nested/nested.txt').write_text('dirty nested contents\n')
    hook = repo / '.git' / 'monitor.sh'
    hook.write_text('#!/bin/sh\nprintf invoked > hook-marker\nprintf "\\000"\n')
    hook.chmod(0o755)
    setup(['git', 'config', 'core.fsmonitor', '.git/monitor.sh'], repo)
    external = repo / '.git' / 'external.sh'
    external.write_text('#!/bin/sh\nprintf invoked > external-marker\nprintf "external diff output\\n"\n')
    external.chmod(0o755)
    setup(['git', 'config', 'diff.external', str(external)], repo)
    setup(['git', 'config', 'diff.evil.textconv', str(external)], repo)
    (repo / '.gitattributes').write_text('*.txt diff=evil\n')
    # Positive control: the fixture really runs the external driver without the sandbox.
    setup(['git', '-c', 'core.fsmonitor=false', 'diff'], repo)
    assert (repo / 'external-marker').exists()
    (repo / 'external-marker').unlink()
    setup(['git', 'config', '--unset', 'diff.external'], repo)
    setup(['git', '-c', 'core.fsmonitor=false', 'diff', '--textconv'], repo)
    assert (repo / 'external-marker').exists()
    (repo / 'external-marker').unlink()
    setup(['git', 'config', 'diff.external', str(external)], repo)
    before = contents(repo)
    for args, expected in ((['status'], 'modified:   tracked.txt'),
                           (['status-short'], ' M tracked.txt'), (['log', '15'], 'fixture'),
                           (['diff'], '+modified'), (['show-head'], '+baseline')):
        result = run([str(sandbox), str(repo), *args], repo)
        assert result.returncode == 0 and expected in result.stdout, (args, result.stdout, result.stderr)
        if args[0] in ('status', 'status-short', 'diff'):
            assert 'dirty nested contents' not in result.stdout
    assert contents(repo) == before and not (repo / 'hook-marker').exists() and not (repo / 'external-marker').exists()
    # Independently exercise textconv suppression, with diff.external disabled.
    setup(['git', 'config', '--unset', 'diff.external'], repo)
    without_external = contents(repo)
    for args in (['diff'], ['show-head']):
        result = run([str(sandbox), str(repo), *args], repo)
        assert result.returncode == 0 and not (repo / 'external-marker').exists(), (args, result.stderr)
    assert contents(repo) == without_external
    setup(['git', 'config', 'diff.external', str(external)], repo)
    before = contents(repo)
    for args in (['status', 'extra'], ['status;echo bad'], ['log', '0'], ['log', '101'], ['log', '1;touch bad'], ['log'], ['diff', '--output=x'], ['show-head', 'OTHER']):
        result = run([str(sandbox), str(repo), *args], repo)
        assert result.returncode != 0, args
    assert contents(repo) == before
    # Build an isolated test-only launcher whose fixed executable is the probe.
    # The production launcher never accepts an executable path from its caller.
    candidate = Path(work) / 'candidate'
    candidate.mkdir()
    target = candidate / 'test-target'
    test_launcher = candidate / 'test-launcher'
    (candidate / 'launcher.c').write_text((here / 'launcher.c').read_text().replace('/usr/bin/git', str(target)))
    shutil.copy2(here / 'dsh-plan-preload.so', candidate / 'dsh-plan-preload.so')
    setup(['cc', '-O2', str(here / 'test_target.c'), '-o', str(target)], candidate)
    setup(['cc', '-O2', str(candidate / 'launcher.c'), '-o', str(test_launcher), '-Wl,-l:libseccomp.so.2'], candidate)
    leak = os.open(Path(work) / 'inherited-writable', os.O_CREAT | os.O_WRONLY, 0o600)
    leak7 = fcntl.fcntl(leak, fcntl.F_DUPFD, 7)
    assert leak7 == 7
    try:
        result = run([str(test_launcher), str(repo), 'status'], repo, pass_fds=(leak7,))
    finally:
        os.close(leak7)
        os.close(leak)
    assert result.returncode == 0, (result.returncode, result.stdout, result.stderr)
    assert contents(repo) == before and not (repo / 'attack-created').exists()
    incomplete = Path(work) / 'incomplete'
    incomplete.mkdir()
    shutil.copy2(sandbox, incomplete / 'dsh-plan-sandbox')
    result = run([str(incomplete / 'dsh-plan-sandbox'), str(repo), 'status'], repo)
    assert result.returncode != 0
    (incomplete / 'dsh-plan-preload.so').symlink_to(here / 'dsh-plan-preload.so')
    result = run([str(incomplete / 'dsh-plan-sandbox'), str(repo), 'status'], repo)
    assert result.returncode != 0
    with (Path(work) / 'output').open('w') as output:
        result = subprocess.run([str(sandbox), str(repo), 'status'], cwd=repo, stdout=output, stderr=subprocess.PIPE, timeout=30)
        assert result.returncode != 0
print('sandbox fixture tests passed')
