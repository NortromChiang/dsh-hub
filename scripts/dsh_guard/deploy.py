"""Cold, same-volume updates to an existing Mac desktop plugin profile.

Run stage, backup and ready separately. After an operator has authorized and
performed a normal exit, run activate. Reopen the app manually and run audit.
For reversal repeat backup, ready, activate and audit with --rollback and the
same manifests and attempt. No action starts, stops or reloads the daily app.
Stage launches only a signed, network-isolated verification Host. Backups of
user state are never restored in either direction. Provision the registered
desktop entrypoints first. Optional private desktop.pnpm_cache and
desktop.pnpm_store paths select the offline caches. Release and previous
manifests, referenced packages and the private receipt directory must remain
available until the rollback window closes.
"""
import argparse
from contextlib import ExitStack, closing, contextmanager
import ctypes
from datetime import datetime, timezone, timedelta
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time


def ensure(condition, code):
    if not condition:
        raise RuntimeError(code)


def regular(path):
    ensure(path.is_absolute() and path.resolve(strict=True) == path and path.is_file()
           and path.stat().st_uid == os.getuid() and not path.stat().st_mode & 0o022, 'unsafe-file')
    return path


def private(path):
    ensure(path.is_absolute() and path.resolve() == path, 'unsafe-directory')
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    ensure(path.resolve(strict=True) == path and path.is_dir() and path.stat().st_uid == os.getuid()
           and not path.stat().st_mode & 0o077, 'unsafe-directory')
    return path


def digest(path):
    return hashlib.sha256(regular(path).read_bytes()).hexdigest()


def read(path):
    return json.loads(regular(path).read_bytes())


def save(path, value):
    with path.open('x') as output:
        json.dump(value, output, indent=2, sort_keys=True)
        output.write('\n')
        output.flush()
        os.fsync(output.fileno())


def manifest(path):
    data = regular(path).read_bytes()
    rows = json.loads(data)['profiles']['mac']
    ensure(isinstance(rows, dict) and rows, 'missing-mac-packages')
    for name, row in rows.items():
        ensure(re.fullmatch(r'@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*', name)
               and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.+_-]*\.tgz', row['file'])
               and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.+_-]*', row['version'])
               and re.fullmatch(r'[a-f0-9]{64}', row['sha256']), 'invalid-package-record')
    ensure(len({row['file'] for row in rows.values()}) == len(rows), 'duplicate-package')
    return hashlib.sha256(data).hexdigest(), rows


def prior_files(profile, rows):
    # Live file: references are authoritative for location. The independently
    # supplied, previously accepted manifest is authoritative for content.
    deps = read(profile/'package.json')['dependencies']
    ensure(set(deps) == set(rows), 'installed-membership')
    files = {}
    for name, row in rows.items():
        dep = deps[name]
        ensure(isinstance(dep, str) and dep.startswith('file:/'), 'unbound-archive')
        path = Path(dep[5:])
        ensure(str(path) == dep[5:] and path.name == row['file']
               and digest(path) == row['sha256'], 'previous-package-mismatch')
        files[name] = path
    return files


def cache_packages(rows, directory, store):
    # A failed build never mutates an already referenced archive. Only a
    # complete, re-hashed file is linked into its content-addressed location.
    for row in rows.values():
        source = directory / row['file']
        ensure(digest(source) == row['sha256'], 'unverified-release-archive')
        destination = private(store/'packages'/row['sha256']) / row['file']
        if not os.path.lexists(destination):
            with tempfile.NamedTemporaryFile(dir=destination.parent) as tmp:
                with source.open('rb') as origin:
                    shutil.copyfileobj(origin, tmp)
                tmp.flush()
                os.fsync(tmp.fileno())
                ensure(digest(Path(tmp.name)) == row['sha256'], 'copy-drift')
                os.link(tmp.name, destination)
        ensure(digest(destination) == row['sha256'], 'cached-archive-changed')


def approved_idle(values):
    q = values['queue']
    ensure(values['hmrIdle'] and not any(values['pending'].values())
           and not values['workflows']['active'] and not values['workflows']['unsettled']
           and q['clear'] and not any(q[k] for k in (
               'active', 'unknown', 'steps', 'jobs', 'approvals', 'tools', 'claimed', 'pendingClaims',
               'interruptedClaims', 'nextTurn', 'notices', 'nextStep', 'queued', 'scheduledContext')),
           'unfinished-work-or-nonempty-queue')


def summary(state):
    return dict(files=state['queue']['files'], scheduled=state['schedules'],
                active=state['queue']['active'], approvals=state['queue']['approvals'],
                workflows=state['workflows'])


COMPARE=r"""
import {readFileSync,readdirSync} from 'node:fs'
import {zstdDecompressSync} from 'node:zlib'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const [a,b]=process.argv.slice(2)
const names=root=>readdirSync(root,{recursive:true}).filter(n=>/session\.v4\.jsonl(?:\.zstd)?$/.test(n)).sort()
const files=names(a)
assert.deepEqual(files,names(b))
const out={sessions:files.length,byteExact:0,emptySeals:0}
for(const f of files) {
  const x=readFileSync(join(a,f)),y=readFileSync(join(b,f))
  if(x.equals(y)){out.byteExact++; continue}
  const decode=raw=>f.endsWith('.zstd')?zstdDecompressSync(raw):raw
  const old=decode(x),next=decode(y)
  assert(next.subarray(0,old.length).equals(old))
  for (const line of next.subarray(old.length).toString().trim().split('\n').filter(Boolean)) {
    const e=JSON.parse(line)
    assert.equal(e.type,'session/end-seed')
    assert.deepEqual(e.data,{})
    out.emptySeals++
  }
}
console.log(JSON.stringify(out))
"""


def exchange(a, b, *, files=False):
    if files:
        ensure(regular(a).stat().st_nlink == regular(b).stat().st_nlink == 1, 'unsafe-exchange-file')
    else:
        ensure(a.resolve(strict=True) == a and b.resolve(strict=True) == b and a.is_dir() and b.is_dir(),
               'unsafe-exchange-directory')
    ensure(a.stat().st_dev == b.stat().st_dev, 'different-volumes')
    swap=ctypes.CDLL(None,use_errno=True).renamex_np
    swap.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint]
    swap.restype=ctypes.c_int
    if swap(os.fsencode(a),os.fsencode(b),2)!=0:
        raise OSError(ctypes.get_errno(),'renamex_np')


# The only cross-Host upgrade with a retiring package. The accepted baseline
# hash fixes the full original set. The target set is checked independently.
PRIOR_HOST = '0.3.0-rc.4'
TARGET_HOST = '0.4.0-rc.1'
PRIOR_MANIFEST = '4aabda2018236dbea5f3820cf82bb69eab452fe145bf750e42ffeb1c2fe8c218'
TARGET_PACKAGES = {'@jingyi0605/codingns4dsh', '@local/dsh-history-catalog',
                   '@local/dsh-usage-ledger', '@local/dsh-desktop-projects', '@local/dsh-workflows'}
WORKSPACE = 'storages/workspace.json'


def paired_membership(old_digest, old, new):
    ensure(old_digest == PRIOR_MANIFEST and set(new) == TARGET_PACKAGES
           and set(old) > set(new) and len(old) == len(new)+1, 'unexpected-host-transition')
    return next(iter(set(old)-set(new)))


def preserve_workspace_settings(live, staged):
    # pnpm 11 appends a time-sensitive exception list when it handles a
    # new published version. It must never become a user preference.
    before, after = regular(live).read_bytes(), regular(staged).read_bytes()
    if before == after:
        return
    expected = b"minimumReleaseAgeExclude:\n" + b''.join(
        f"  - '@deepseek-ai/{name}'\n".encode() for name in
        ['cosmokit@1.11.0', 'dsh-brand@0.4.0-rc.1', 'dsh-error@0.4.0-rc.1',
         'dsh-typert-protocol@0.4.0-rc.1', 'dsh-util-values@0.4.0-rc.1', 'schemastery@3.21.0'])
    ensure(after == before+expected and staged.stat().st_nlink == 1, 'unexpected-pnpm-preferences')
    staged.write_bytes(before)


def directory_view(data):
    if __package__:
        from .workspace_migration import directory_view as project
    else:
        from workspace_migration import directory_view as project
    return project(data)


class Deployment:
    """One operation, bound to two manifests and an independent private receipt set."""

    def __init__(self, mac, desktop, previous, attempt='default', rollback=False, paired_app=None):
        self.mac, self.home, self.live = mac, mac.HOME, mac.PROFILE
        self.config = desktop
        self.store = Path(desktop['store'])
        ensure(self.home == Path(desktop['data_dir']) and self.live == self.home/'profiles/desktop'
               and self.home.resolve(strict=True) == self.home and self.live.resolve(strict=True) == self.live,
               'unexpected-host-path')
        ensure(self.store.is_absolute() and self.store.resolve() == self.store and self.store != self.home
               and self.home not in self.store.parents and self.store not in self.home.parents
               and mac.HUB not in self.store.parents and self.store != mac.HUB, 'private-store-required')
        ensure(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}', attempt), 'invalid-attempt')
        self.previous = Path(previous).absolute()
        self.current = mac.HUB/'release/manifest.json'
        self.old_hash, self.old = manifest(self.previous)
        self.new_hash, self.new = manifest(self.current)
        self.paired_app = paired_app
        if paired_app is None:
            ensure(self.old_hash != self.new_hash and self.old.keys() == self.new.keys()
                   and read(self.previous).get('host') == read(self.current).get('host'),
                   'distinct-releases-with-same-plugin-set-required')
        else:
            self.retired = paired_membership(self.old_hash, self.old, self.new)
            ensure(read(self.previous)['host'] == PRIOR_HOST and mac.manifest()['host'] == TARGET_HOST
                   and read(self.current) == mac.manifest(), 'unexpected-host-version')
            ensure(self.store in paired_app.parents and paired_app.name == mac.APP.name
                   and paired_app.resolve(strict=True) == paired_app and mac.APP != paired_app
                   and paired_app.stat().st_dev == mac.APP.stat().st_dev == self.live.stat().st_dev,
                   'unsafe-paired-host')
        for name in self.new:
            ensure(self.old[name]['version'] != self.new[name]['version'] or
                   self.old[name]['sha256'] == self.new[name]['sha256'], 'version-must-change-with-bytes')
        self.reverse = rollback
        self.target = self.old_hash if rollback else self.new_hash
        self.base = self.store/'deploy'/(self.old_hash + '-' + self.new_hash)/attempt
        self.stage_profile = self.base/'stage/dsh-home/profiles/desktop'
        self.forward = self.base/'forward'
        self.archive = self.base/('reverse' if rollback else 'forward')
        self.swap = self.archive/'rollback-desktop'

    def check_apps(self, after=False):
        if self.paired_app is None:
            self.mac.signed()
            return
        active, spare = (TARGET_HOST, PRIOR_HOST) if self.reverse != after else (PRIOR_HOST, TARGET_HOST)
        self.mac.signed_at(self.mac.APP, active)
        self.mac.signed_at(self.paired_app, spare)

    def target_packages(self):
        rows, files = self.mac.packages()
        expected = {k: self.store/'packages'/v['sha256']/v['file'] for k,v in self.new.items()}
        ensure(rows == self.new and files == expected and
               all(digest(files[k]) == row['sha256'] for k,row in rows.items()), 'package-cache-mismatch')
        return rows, files

    def profile(self, directory, new):
        packages = self.target_packages() if new else (self.old, prior_files(directory, self.old))
        return self.mac.profile_state(directory, *packages)

    def stage(self):
        ensure(not self.reverse and not self.stage_profile.exists() and not self.forward.exists(),
               'prior-stage-or-backup')
        before = self.profile(self.live, False)
        cache_packages(self.new, self.current.parent/'latest', self.store)
        _, files = self.target_packages()
        profile = private(self.stage_profile)
        source = read(self.live/'package.json')
        for name in ('cordis.yml', 'pnpm-workspace.yaml', 'package.json', 'pnpm-lock.yaml'):
            shutil.copy2(regular(self.live/name), profile/name)
        if self.paired_app is not None:
            source['dependencies'].pop(self.retired)
            source['dsh']['profile']['bundles'].remove(self.retired)
            (profile/'package.json').write_text(json.dumps(source, ensure_ascii=False, indent=2)+'\n')
        (profile/'cordis.patch.yml').write_text(self.mac.SYNTHETIC_SETTINGS)
        with tempfile.TemporaryDirectory(dir=self.base, prefix='build-') as td:
            self.install_offline(Path(td), profile, source, files)
        if self.paired_app is not None:
            preserve_workspace_settings(self.live/'pnpm-workspace.yaml', profile/'pnpm-workspace.yaml')
            ensure(not os.path.lexists(profile/'node_modules'/self.retired) and
                   all(self.retired not in (profile/name).read_text() for name in self.mac.METADATA),
                   'retired-entry-remains')
        installed = self.profile(profile, True)
        ensure(all(installed['meta'][k] == before['meta'][k] for k in ('cordis.yml', 'pnpm-workspace.yaml')),
               'settings-drift')
        options = {'app': self.paired_app} if self.paired_app is not None else {}
        report = self.mac.verify_isolated(installed, profile=profile, **options)
        self.mac.validate_services(report)
        ensure(self.profile(self.live, False) == before and self.profile(profile, True) == installed,
               'profile-changed-during-verification')
        save(self.base/'stage.json', dict(before=before, after=installed, replay=report,
                                          pairedApp=str(self.paired_app) if self.paired_app else None))
        return dict(candidate=self.new_hash, verified=True, versions=installed['packages'])

    def install_offline(self, root, profile, source, files):
        cache = Path(self.config.get('pnpm_cache', self.mac.ROOT/'_tmp/dsh-runtime/f2/cache')).expanduser()
        origin = Path(self.config.get('pnpm_store', Path.home()/'Library/pnpm/store/v11')).expanduser()
        self.mac.directory(origin)
        shutil.copytree(self.mac.directory(cache), root/'cache', symlinks=True)
        self.mac.reject_escaping_links(root/'cache')
        home = private(root/'home')
        store = private(home/'Library/pnpm/store/v11')
        for key in ('index.db', 'files'):
            src = origin/key
            ensure(src.resolve(strict=True) == src, 'unexpected-pnpm-store')
            subprocess.run(['/bin/cp', '-cR', src, store/key], timeout=105, check=True)
        self.mac.reject_escaping_links(store)
        env = dict(HOME=str(home), USER=os.environ['USER'], TMPDIR=str(root), DSH_HOME=str(profile.parents[1]),
                   LANG='en_US.UTF-8', PATH=f'{self.mac.NODE.parent}:/usr/bin:/bin:/usr/sbin:/sbin',
                   XDG_CACHE_HOME=str(root/'cache'), XDG_STATE_HOME=str(root), CI='true',
                   npm_config_offline='true', npm_config_ignore_scripts='true',
                   npm_config_userconfig='/dev/null', DSH_TELEMETRY_DISABLED='1')
        cli = (self.paired_app or self.mac.APP)/'Contents/Resources/runtime/cli/bin/dsh'
        with (self.base/'install.log').open('x') as log:
            proc = subprocess.run([cli, 'plugin', '--profile', 'desktop', 'add', '--save-exact', '--offline',
                                   '--ignore-scripts', *(files[k] for k in source['dependencies'])],
                                  env=env, cwd=self.mac.HUB, stdout=log, stderr=subprocess.STDOUT, timeout=150)
        ensure(proc.returncode == 0, 'offline-install-failed')
        source['dependencies'] = {k:'file:'+str(files[k]) for k in source['dependencies']}
        actual = read(profile/'package.json')
        ensure(sorted(actual['dsh']['profile']['bundles']) == sorted(source['dsh']['profile']['bundles']),
               'entry-drift')
        actual['dsh']['profile']['bundles'] = source['dsh']['profile']['bundles']
        ensure(actual == source, 'other-dependencies-changed')
        for name in self.mac.METADATA:
            path = regular(profile/name)
            content = path.read_text() if name!='package.json' else json.dumps(source,ensure_ascii=False,indent=2)+'\n'
            for package in files.values():
                content = content.replace('file:'+os.path.relpath(package,profile),
                                          'file:'+os.path.relpath(package,self.live))
            content = content.replace(str(profile),str(self.live)).replace(str(home),str(Path.home()))
            ensure(str(root) not in content and str(self.base) not in content, 'temporary-path')
            tmp = root/'clean-metadata'
            tmp.write_text(content)
            os.replace(tmp,path)

    def live_state(self):
        state = self.mac.state()
        approved_idle(state)
        state['journals'] = self.mac.journal_status(self.home, state['pid'][1])
        return state

    def check_stage(self):
        replay = read(self.base/'stage.json')
        ensure(replay.get('pairedApp') == (str(self.paired_app) if self.paired_app else None), 'app-path-changed')
        self.mac.validate_services(replay['replay'])
        live = self.profile(self.live, self.reverse)
        if self.reverse:
            old = read(self.forward/'seal.json')
            source = self.forward/'rollback-desktop'
            ensure(read(self.forward/'activated.json')['target'] == self.new_hash
                   and self.mac.fingerprint(source) == old['oldDigest']
                   and self.profile(source, False) == old['prior'], 'rollback-profile-unverified')
            expected = old['after']
        else:
            source = self.stage_profile
            ensure(self.profile(source, True) == replay['after'], 'staged-profile-drift')
            expected = replay['before']
        ensure(live['packages'] == expected['packages'] and live['modules'] == expected['modules']
               and all(live['meta'][k] == expected['meta'][k] for k in self.mac.METADATA), 'prior-profile-drift')
        return live, source

    def backup(self):
        live, source = self.check_stage()
        ensure(not os.path.lexists(self.archive), 'prior-backup-present')
        before = self.live_state()
        if self.paired_app is not None:
            workspace = read(self.home/WORKSPACE)
            if self.reverse:
                directory_view(workspace)
            else:
                ensure(workspace['unit'] == {'name':'workspace', 'version':2} and
                       'pendingMutation' not in workspace['global'], 'unexpected-workspace-schema')
        ensure(private(self.archive).stat().st_dev == self.live.stat().st_dev, 'volume-mismatch')
        for name in ('sessions', 'storages'):
            self.mac.reject_escaping_links(self.home/name)
            shutil.copytree(self.mac.directory(self.home/name), self.archive/name, symlinks=True,
                            ignore=shutil.ignore_patterns('*.lock'))
        for name in self.mac.CONTROL:
            dest = self.archive/name
            private(dest.parent)
            shutil.copy2(regular(self.home/name), dest)
            ensure(digest(dest) == before['config'][name], 'backup-state-mismatch')
        for path in self.mac.directory(self.home/'desktop-projects').rglob('*.sqlite'):
            dest = self.archive/path.relative_to(self.home)
            private(dest.parent)
            with self.mac.db(regular(path)) as conn, closing(sqlite3.connect(dest)) as target:
                conn.backup(target)
                ensure(target.execute('PRAGMA quick_check').fetchall() == [('ok',)], 'backup-database-failed')
        ensure(self.mac.queue(self.archive) == before['queue']
               and self.mac.outstanding(self.archive) == (before['pending'], before['receiptDigests'])
               and self.mac.workflows(self.archive) == before['workflows'], 'backup-audit-failed')

        # Carry forward the live preferences even on a reverse deployment.
        # Session files and databases never participate in the directory swap.
        admin = '.plugin-manager'
        shutil.copytree(source, self.swap, symlinks=True, ignore=lambda folder,items:
                        {admin} if Path(folder) == source else set())
        for key in self.mac.CONFIG:
            shutil.copy2(regular(self.live/key), regular(self.swap/key))
        if (self.live/admin).exists():
            self.mac.reject_escaping_links(self.live/admin)
            shutil.copytree(self.mac.directory(self.live/admin), self.swap/admin, symlinks=True)
        ensure({p.name for p in self.live.iterdir()} == {p.name for p in self.swap.iterdir()}, 'unknown-profile-file')
        candidate = self.profile(self.swap, not self.reverse)
        ensure(all(live['meta'][k] == candidate['meta'][k] for k in self.mac.CONFIG), 'preferences-changed')
        ensure(candidate['modules'] == self.profile(source, not self.reverse)['modules'], 'unverified-candidate')
        ensure(self.live_state() == before and self.check_stage() == (live,source), 'busy-during-backup')
        seal = dict(target=self.target, prior=live, after=candidate, state=before,
                    oldDigest=self.mac.fingerprint(self.live), newDigest=self.mac.fingerprint(self.swap))
        save(self.archive/'seal.json', seal)
        return summary(before)

    def sealed(self):
        seal = read(self.archive/'seal.json')
        ensure(seal['target'] == self.target and not (self.archive/'activated.json').exists(),
               'wrong-target-or-already-switched')
        approved_idle(seal['state'])
        ensure(self.mac.fingerprint(self.live) == seal['oldDigest'] and
               self.mac.fingerprint(self.swap) == seal['newDigest'], 'sealed-profile-changed')
        ensure(self.check_stage()[0] == seal['prior'] and
               self.profile(self.swap, not self.reverse) == seal['after'], 'profile-changed')
        return seal

    def ready(self):
        seal = self.sealed()
        state = self.live_state()
        ensure(state == seal['state'] and self.mac.queue(self.archive) == state['queue'], 'changed-after-backup')
        save(self.archive/('ready-'+str(time.time_ns())+'.json'),
             dict(at=time.time(), seal=digest(self.archive/'seal.json')))
        return summary(state)

    def closed(self):
        executable = str(self.mac.APP/'Contents/MacOS/DeepSeek Harness')
        processes = subprocess.check_output(['/bin/ps', '-A', '-o', 'comm='], text=True, timeout=12)
        ensure(executable not in processes, 'desktop-must-be-closed')
        for p in ('catalog/cross-provider.sqlite', 'ledger/events.sqlite'):
            cmd = subprocess.run(['/usr/sbin/lsof', '-nt', regular(self.home/'desktop-projects'/p)],
                                 capture_output=True, timeout=10)
            ensure(cmd.returncode == 1 and not cmd.stdout and not cmd.stderr, 'database-still-in-use')

    @contextmanager
    def leases(self):
        self.closed()
        with ExitStack() as stack:
            for file in sorted((self.home/'sessions').glob('*/*/session.lock')):
                f = stack.enter_context(regular(file).open('rb'))
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def continuity(self, before, *, migrated=False):
        mac = self.mac
        current = {n:digest(self.home/n) for n in mac.CONTROL}
        if self.paired_app is not None and migrated:
            ensure(digest(self.archive/WORKSPACE) == before['config'][WORKSPACE], 'workspace-backup-changed')
            left, right = read(self.archive/WORKSPACE), read(self.home/WORKSPACE)
            if self.reverse:
                left = directory_view(left)
            else:
                right = directory_view(right)
            ensure(left == right and digest(self.home/WORKSPACE) == current[WORKSPACE], 'workspace-changed')
            current[WORKSPACE] = before['config'][WORKSPACE]
        ensure(current == before['config'], 'config-or-schedules-changed')
        q = mac.queue(self.home)
        saved = mac.queue(self.archive)
        ensure(saved == before['queue'] and q.keys() == saved.keys()
               and all(saved[k] == v for k,v in q.items() if k not in ('filesDigest', 'cutDigest')),
               'inbox-changed')
        ensure(mac.outstanding(self.home) == (before['pending'], before['receiptDigests']), 'receipts-changed')
        ensure(mac.workflows(self.home) == before['workflows'], 'workflows-changed')
        proc = subprocess.run([mac.NODE, '--input-type=module', '-', self.archive/'sessions', self.home/'sessions'],
                              capture_output=True, input=COMPARE.encode(), timeout=60)
        ensure(proc.returncode == 0, 'session-content-changed')
        result = json.loads(proc.stdout)
        ensure(result['sessions'] == q['files'], 'audit-incomplete')
        return result

    def activate(self):
        self.closed()
        seal = self.sealed()
        receipts = sorted(self.archive.glob('ready-*.json'))
        ensure(receipts, 'missing-pre-shutdown-check')
        latest = read(receipts[-1])
        ensure(0 <= time.time()-latest['at'] < 600 and latest['seal'] == digest(self.archive/'seal.json'),
               'stale-readiness')
        tasks = read(self.home/'storages/schedule.json')['tables']['tasks']
        ensure(all(t['status'] != 'active' or datetime.fromisoformat(t['record']['scheduledAt'].replace('Z','+00:00'))
                   > datetime.now(timezone.utc)+timedelta(minutes=10) for t in tasks.values()), 'schedule-due')
        with self.leases():
            audit = self.continuity(seal['state'])
            ensure(self.mac.fingerprint(self.live) == seal['oldDigest'] and
                   self.mac.fingerprint(self.swap) == seal['newDigest'], 'profile-mutated')
            self.closed()
            if self.paired_app is not None:
                self.check_apps()
            exchanged_app = converted = False
            rollback_file = self.archive/'current-v3.json'
            exchange(self.live, self.swap)
            try:
                if self.paired_app is not None:
                    exchange(self.mac.APP, self.paired_app)
                    exchanged_app = True
                    if self.reverse:
                        file = regular(self.home/WORKSPACE)
                        ensure(digest(file) == seal['state']['config'][WORKSPACE], 'workspace-changed')
                        data = directory_view(read(file))
                        save(rollback_file, data)
                        rollback_file.chmod(0o600)
                        exchange(file, rollback_file, files=True)
                        converted = True
                        ensure(digest(rollback_file) == seal['state']['config'][WORKSPACE], 'workspace-changed')
                    self.check_apps(after=True)
                ensure(self.mac.fingerprint(self.live) == seal['newDigest'] and
                       self.mac.fingerprint(self.swap) == seal['oldDigest'], 'swap-verification-failed')
                ensure(self.continuity(seal['state'], migrated=converted) == audit, 'data-changed')
                result = dict(cold=True, target=self.target, sessions=audit, reverse=self.reverse)
                save(self.archive/'activated.json', result)
            except BaseException:
                # Reverse a failed exchange only while the app is still closed.
                self.closed()
                if converted:
                    ensure(read(self.home/WORKSPACE) == data, 'workspace-changed')
                    exchange(rollback_file, self.home/WORKSPACE, files=True)
                if exchanged_app:
                    exchange(self.mac.APP, self.paired_app)
                exchange(self.live, self.swap)
                ensure(self.mac.fingerprint(self.live) == seal['oldDigest'], 'restoration-failed')
                raise
        return result

    def audit(self):
        seal = read(self.archive/'seal.json')
        ensure(read(self.archive/'activated.json')['target'] == self.target == seal['target'], 'wrong-activation')
        ensure(self.profile(self.live, not self.reverse) == seal['after'] and
               self.mac.fingerprint(self.swap) == seal['oldDigest'], 'active-profile-unexpected')
        before, now = seal['state'], self.mac.state()
        ensure(now['pid'] != before['pid'], 'host-not-replaced')
        journals = self.mac.journal_status(self.home, now['pid'][1])
        ensure(journals == before['journals'], 'project-databases-changed')
        result = dict(**summary(now), target=self.target, sessions=self.continuity(before, migrated=True),
                      unchanged=dict(receipts=True, config=True, workspaces=True, queue=True, schedules=True),
                      replacedHost=True, reverse=self.reverse)
        ensure(now['pid'] == self.mac.daily_process(), 'host-changing')
        save(self.archive/('audit-'+str(time.time_ns())+'.json'), result)
        return result

    def run(self, action):
        ensure(action in ('stage', 'backup', 'ready', 'activate', 'audit'), 'invalid-action')
        ensure(sys.platform == 'darwin', 'mac-only')
        private(self.store)
        directory = private(self.store/'deploy')
        # Serialize forward and reverse operations, including different attempts.
        fd = os.open(directory/'lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        with os.fdopen(fd, 'r+b') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            ensure(private(self.base).stat().st_dev == self.live.stat().st_dev, 'different-volumes')
            self.check_apps(after=action == 'audit')
            return getattr(self, action)()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--previous', required=True, type=Path, help='Previous trusted release manifest')
    parser.add_argument('--attempt', default='default', help='New private receipt prefix for a fresh attempt')
    parser.add_argument('--paired-app', type=Path, help='Private same-volume signed Host for the pinned 0.4 transition')
    parser.add_argument('--rollback', action='store_true', help='Reverse the activated attempt with fresh checks')
    parser.add_argument('action', choices=('stage','backup','ready','activate','audit'))
    args = parser.parse_args()
    os.umask(0o077)
    try:
        sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[1])]
        # Check before staging and again before shutdown. Recovery and a
        # handoff already in progress must not depend on a user's skill files.
        if not args.rollback and args.action in ('stage', 'ready'):
            import hub_skill
            hub_skill.check()
        from hub_config import load
        from dsh_guard import workflows_mac
        deployment = Deployment(workflows_mac, load()['desktop'], args.previous, args.attempt, args.rollback, args.paired_app)
        print(json.dumps(dict(ok=True, action=args.action, result=deployment.run(args.action))))
    except Exception as error:
        reason = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        print(json.dumps(dict(ok=False, action=args.action, reason=reason)))
        raise SystemExit(1)


if __name__ == '__main__':
    main()
