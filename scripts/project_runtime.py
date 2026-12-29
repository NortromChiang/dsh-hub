"""Validate the installed Mac Host and export a credential-free project map.

No file is written unless --output is given. A new file is always created
exclusively, with mode 0600. Keep it outside the source tree.
"""
import argparse
import json
import os
from pathlib import Path
import re
import stat

if __package__:
    from .dsh_tree.observer import registered_directory
else:
    from dsh_tree.observer import registered_directory


def require(value, reason):
    if not value:
        raise ValueError(reason)


def private_json(path, expected):
    path = Path(path)
    require(path == expected and path.is_absolute() and path.resolve(strict=True) == path,
            'Host path mismatch')
    s = path.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and not s.st_mode & 0o077,
            'Host configuration must be owner-only')
    return json.loads(path.read_text(encoding='utf-8'))


def slug(value):
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', value)


def check_routes(providers, sources):
    origins = set()
    for kind, mode in providers.items():
        rows = [s for s in sources if s['kind'] == kind]
        require(len(rows) == (0 if mode == 'disabled' else 1), 'Source registration mismatch')
        if mode == 'disabled':
            continue
        if mode == 'direct':
            require('proxy' not in rows[0], 'Unexpected proxy on direct source')
            continue
        match = re.fullmatch(r'http://(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})/?',
                             rows[0].get('proxy', ''))
        require(match and int(match[2]) < 65536 and match.groups() not in origins,
                'Expected distinct loopback HTTP proxies')
        origins.add(match.groups())


def projection(cfg):
    desktop = cfg['desktop']
    root = Path(desktop['data_dir'])
    store = root / 'desktop-projects'
    installation = private_json(desktop['installation'], store / 'installation.json')
    version = cfg.get('version', 1)
    catalog = private_json(desktop['catalog'], store / 'catalog/config.json')
    projects = catalog['projects']
    ids = desktop['local_ids']
    if ids:
        spaces = private_json(root / 'storages/workspace.json', root / 'storages/workspace.json')
    if version == 2:
        require(catalog['hostId'] not in {r['catalog_id'] for r in cfg['remote']},
                'Duplicate history Host identity')
        check_routes(desktop['providers'], catalog['sources'])
    repo = Path(installation['repo'])
    tree = installation.get('tree', {})
    require(installation['version'] == 1 and not installation.get('verifyOnly')
            and not tree.get('showValidation') and not (tree.get('localOnly') and cfg['remote'])
            and repo.is_absolute() and repo.resolve(strict=True) == repo and repo.is_dir(),
            'Expected a daily desktop installation')
    require(isinstance(ids, list) and len(ids) == len(set(ids)) and all(map(slug, ids))
            and (ids or version == 2 and cfg['remote']), 'Expected distinct local projects')
    local = []
    for project_id in ids:
        matches = [p for p in projects if p['projectId'] == project_id]
        require(len(matches) == 1 and len(matches[0]['roots']) == 1, 'Ambiguous local project')
        project = matches[0]
        path = Path(project['roots'][0])
        wid = project['workspaceId']
        require(slug(wid) and path.is_absolute() and path.resolve(strict=True) == path and path.is_dir()
                and registered_directory(spaces, wid) == str(path)
                and sum(p['workspaceId'] == wid or str(path) in p['roots'] for p in projects) == 1,
                'Local project binding mismatch')
        local.append(dict(projectId=project_id, workspaceId=wid, path=str(path)))
    if version == 2:
        require(local == cfg['local'], 'Local workspace differs from project registration')
    else:
        require(str(repo) in {p['path'] for p in local}, 'Missing main local project')
    remote = []
    for item in cfg['remote']:
        host, profile, state = item['label'], item['profile'], item['state']
        require(slug(host) and host not in ('Mac', 'local', 'localhost') and slug(state)
                and re.fullmatch(r'r[1-9][0-9]{0,2}', profile), 'Bad remote identity')
        # The first pilot used a namespaced fixture ID. Other registered
        # hosts use the profile directly. Neither can select a new workspace.
        prefix = item.get('validation_prefix', profile + '-' + (
            host.split('.')[0] + '-' if version == 1 and profile == 'r1' else ''))
        require(slug(prefix) and prefix.startswith(profile + '-') and prefix.endswith('-'),
                'Bad fixture prefix')
        remote.append(dict(host=host, profile=profile, state=state, validationPrefix=prefix))
        if version == 2:
            remote[-1].update(hostId=item['hostId'], projects=item['projects'])
    hosts = tree.get('hosts', [])
    if version == 2 and hosts == []:
        hosts = [r['host'] for r in remote]
    require(isinstance(hosts, list) and len(remote) == len(set(hosts)) == len(hosts)
            and {p['host'] for p in remote} == set(hosts)
            and {p['profile'] for p in remote} == {'r%d' % (i+1) for i in range(len(hosts))},
            'Remote profiles do not match the installation')
    remote.sort(key=lambda p: hosts.index(p['host']))
    result = dict(version=version, repo=str(repo), local=local, remote=remote)
    if version == 2:
        result['providers'] = desktop['providers']
    return result


def write_projection(path, data):
    payload = (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), 'wb') as out:
        os.fchmod(out.fileno(), 0o600)
        out.write(payload)
        out.flush()
        os.fsync(out.fileno())


if __name__ == '__main__':
    from hub_config import load
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--config', type=Path)
    args = parser.parse_args()
    data = projection(load(args.config))
    if args.output:
        write_projection(args.output, data)
    print('Validated %d local projects, %d remote projects on %d Hosts.' %
          (len(data['local']), sum(len(r.get('projects', [r])) for r in data['remote']), len(data['remote'])))
