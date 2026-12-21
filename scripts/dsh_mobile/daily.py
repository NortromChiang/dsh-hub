"""Use the approved local bridge without importing user state into the repository."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

HERE = Path(__file__).resolve().parent
HUB = HERE.parents[1]


def require(ok, code):
    if not ok:
        raise RuntimeError(code)


def owned(path, directory=False, private=False):
    info = path.lstat()
    require(path.is_absolute() and path.resolve(strict=True) == path and info.st_uid == os.getuid()
            and not info.st_mode & (0o077 if private else 0o022)
            and (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)),
            'untrusted-path')
    return path


def fingerprint(folder):
    """Include relative names and file types. Never follow an external link."""
    owned(folder, directory=True, private=True)
    digest = sha256()
    for entry in sorted(folder.rglob('*')):
        name = entry.relative_to(folder)
        st = entry.lstat()
        require(st.st_uid == os.getuid(), 'bridge-owner')
        if stat.S_ISLNK(st.st_mode):
            target = os.readlink(entry)
            require(name.parts[0] == 'deps' and not os.path.isabs(target)
                    and entry.resolve(strict=True).is_relative_to(folder/'deps'), 'bridge-link')
            row = [str(name), 'link', target]
        else:
            require(not st.st_mode & 0o022, 'writable-bridge')
            if stat.S_ISDIR(st.st_mode):
                continue
            require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, 'bridge-file')
            row = [str(name), 'file', sha256(entry.read_bytes()).hexdigest()]
        digest.update(json.dumps(row, separators=(',', ':')).encode() + b'\n')
    return digest.hexdigest()


def check_map(home, expected):
    path = owned(home/'desktop-projects/hub-runtime.json', private=True)
    meta = path.stat()
    require(meta.st_nlink == 1 and meta.st_size <= 65536 and meta.st_mode & 0o777 == 0o600
            and json.loads(path.read_text()) == expected, 'desktop-map-mismatch')


def context(config, folder, action):
    from project_runtime import projection
    repo = HUB.parent
    desktop = config['desktop']
    home = Path(desktop['data_dir'])
    require(home == Path.home()/'.dsh', 'unexpected-profile')
    state = Path(desktop.get('mobile_state', repo/'_tmp/dsh-mobile-daily')).expanduser()
    owned(state, directory=True, private=True)
    local, remotes = [], []
    if action in ('start','check'):
        mapping = projection(config)
        require(mapping['repo'] == str(repo), 'project-root-mismatch')
        check_map(home, mapping)
        local = mapping['local']
        by_name = {row['host']:row for row in mapping['remote']}
        for row in config['remote']:
            pin = by_name[row['label']]
            require(pin['profile'] == row['profile'], 'profile-mismatch')
            remotes.append(dict(pin, label=row['label'], path=row['path'], projectKind=row['projectKind']))
        owned(HUB/'source/plugins/desktop-projects/src/tree.mjs')
    # No login state, account metadata, proxy settings or device credentials.
    return dict(repo=str(repo), hub=str(HUB), local=local, registrations=remotes, state=str(state),
                modules=str(folder/'deps/mobile/node_modules'), rtc=str(folder/'deps/rtc'))


def invoke(node, folder, args, data):
    root = HUB.parent
    tmp = owned(root/'_tmp', directory=True)
    search = os.pathsep.join([str(node.parent), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
    env = dict(HOME=str(Path.home()), USER=os.environ['USER'], LANG='zh_CN.UTF-8', PATH=search,
               TMPDIR=str(tmp), PYTHONDONTWRITEBYTECODE='1')
    if args[0] == 'check':
        for script in (folder/'rtc/daily.mjs', folder/'file-worker.mjs'):
            subprocess.run([node, '--check', script], check=True, cwd=folder, env=env)
        compile((folder/'remote-files.py').read_text(), 'remote-files.py', 'exec')
        command = [str(node), str(folder/'check.mjs')]
    else:
        command = [str(node), str(folder/'rtc/daily.mjs'), *args]
    # Do not expose paths or project names through the process argument list.
    payload = json.dumps(data, separators=(',', ':')).encode()
    rx, tx = os.pipe()
    try:
        os.set_blocking(tx, False)
        require(rx >= 3 and os.write(tx, payload) == len(payload), 'incomplete-projection')
    finally:
        os.close(tx)
    os.set_inheritable(rx, True)
    env['DSH_MOBILE_FD'] = str(rx)
    os.chdir(folder)
    os.execve(node, command, env)


def run(args):
    sys.path[:0] = [str(HUB/'scripts'), str(HUB/'scripts/dsh_guard')]
    from hub_config import load
    cfg = load()
    base = owned(Path(cfg['desktop']['store']), directory=True, private=True)
    folder = base/'mobile'
    require(fingerprint(folder) == owned(HERE/'runtime.sha256').read_text().strip(), 'private-bridge-mismatch')
    node = owned(HUB.parent/'_tmp/dsh-runtime/node/bin/node')
    data = context(cfg, folder, args[0])
    if args[0] == 'start':
        from dsh_guard import workflows_mac as mac
        from dsh_tree.connect import registered
        mac.signed()
        mac.profile_state(mac.PROFILE, *mac.packages())
        for item in data['registrations']:
            remote = registered(item['label'], item['profile'])
            require(remote.cwd == item['path'], 'remote-mismatch')
    invoke(node, folder, args, data)


def arguments(values):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['check','start','status','stop'])
    parser.add_argument('instance', nargs='?')
    args = parser.parse_args(values)
    if args.action == 'check':
        if args.instance is not None:
            parser.error('check takes no instance')
        return ['check']
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,63}', args.instance or ''):
        parser.error('expected an approved instance name')
    return [args.action, args.instance]


if __name__ == '__main__':
    os.umask(0o077)
    try:
        run(arguments(sys.argv[1:]))
    except Exception as error:
        reason = str(error) if type(error) is RuntimeError else type(error).__name__
        raise SystemExit('Mobile bridge unavailable: ' + reason)
