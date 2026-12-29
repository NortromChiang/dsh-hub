"""Version 2: private host connections and stable, host-scoped workspace identities.

Only the control plane sees the SSH fields. Stage numbers are transport slots
for an installation, never persistent project identifiers.
"""
from pathlib import Path
import re

PROVIDERS = ('codex', 'agy')
LOCAL = 'local'


def require(ok, field):
    if not ok:
        raise ValueError('Invalid local configuration: ' + field)


def fields(row, required, optional=()):
    require(isinstance(row, dict) and set(required) <= row.keys() <= set(required) | set(optional),
            'missing or unexpected fields')


def slug(value):
    return isinstance(value, str) and bool(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}', value))


def absolute(value, local=True):
    require(isinstance(value, str) and not re.search(r'[\x00-\x1f\x7f]', value), 'path')
    path = Path(value).expanduser() if local else Path(value)
    require(path.is_absolute() and '..' not in path.parts and not str(path).startswith('//')
            and (local or str(path) == value), 'path')
    return str(path)


def port(value, minimum=1024):
    require(type(value) is int and minimum <= value <= 65535, 'port')
    return value


def modes(value):
    fields(value, (), PROVIDERS)
    result = {key: value.get(key, 'disabled') for key in PROVIDERS}
    require(all(v in ('disabled', 'direct', 'proxy') for v in result.values()), 'providers')
    return result


def unique(rows, keys):
    for key in keys:
        require(len({r[key] for r in rows}) == len(rows), 'duplicate ' + key)


def endpoint(row):
    fields(row, ('address', 'user', 'identity_file'), ('port',))
    require(isinstance(row['address'], str) and
            re.fullmatch(r'[a-zA-Z0-9:][a-zA-Z0-9:_.-]{0,252}', row['address']), 'ssh.address')
    require(isinstance(row['user'], str) and
            re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}', row['user']), 'ssh.user')
    return dict(address=row['address'], user=row['user'], port=port(row.get('port', 22), 1),
                identity_file=absolute(row['identity_file']))


def normalize(config):
    fields(config, ('version', 'desktop', 'projects'), ('hosts',))
    settings = config['desktop']
    fields(settings, (), ('data_dir', 'providers', 'store', 'runtime', 'history', 'node_modules',
                          'browser', 'notice_digests'))
    data = Path(absolute(settings.get('data_dir', '~/.dsh')))
    store = data / 'desktop-projects'
    desktop = dict(data_dir=str(data), store=str(store / 'private'),
                   catalog=str(store / 'catalog/config.json'), installation=str(store / 'installation.json'),
                   providers=modes(settings.get('providers', {})))
    for key in ('store', 'runtime', 'history', 'node_modules', 'browser'):
        if key in settings:
            desktop[key] = absolute(settings[key])
    if 'notice_digests' in settings:
        desktop['notice_digests'] = settings['notice_digests']

    hosts = config.get('hosts', [])
    require(isinstance(hosts, list) and len(hosts) <= 999, 'hosts')
    groups = {LOCAL: []}
    remote = []
    states = set()
    for number, host in enumerate(hosts, 1):
        fields(host, ('id', 'ssh', 'port', 'state'), ('label', 'catalog_id', 'long_stream',
                                                      'providers', 'proxy_ports'))
        key = host['id']
        label = host.get('label', key)
        catalog = host.get('catalog_id', key)
        require(all(map(slug, (key, label, host['state'], catalog))), 'host identity')
        require(key not in groups and not {key.lower(), label.lower()} & {'local', 'localhost', 'mac'},
                'host reserved or repeated')
        require(type(host.get('long_stream', False)) is bool, 'long_stream')
        ssh = endpoint(host['ssh'])
        state = (ssh['address'].lower(), ssh['port'], ssh['user'], host['state'])
        require(state not in states, 'duplicate Host state')
        states.add(state)
        providers = modes(host.get('providers', {}))
        ports = host.get('proxy_ports', {})
        fields(ports, [name for name, mode in providers.items() if mode == 'proxy'])
        web = port(host['port'])
        require(len({web, *(port(p) for p in ports.values())}) == 1 + len(ports), 'proxy_ports')
        groups[key] = []
        remote.append(dict(hostId=key, label=label, hostDisplayName=label, profile='r%d' % number,
                           catalog_id=catalog, state=host['state'], port=web, ssh=ssh,
                           long_stream=host.get('long_stream', False), providers=providers,
                           proxy_ports=ports, projects=groups[key]))
    unique(remote, ('label', 'port', 'catalog_id'))

    items = config['projects']
    require(isinstance(items, list) and items, 'projects')
    for project in items:
        fields(project, ('id', 'host', 'workspace_id', 'path'))
        key = project['host']
        wid = project['workspace_id']
        require(slug(key) and key in groups and slug(project['id']), 'project identity')
        require(isinstance(wid, str) and re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', wid),
                'workspace_id')
        groups[key].append(dict(projectId=project['id'], workspaceId=wid,
                                path=absolute(project['path'], key == LOCAL)))
    for key, projects in groups.items():
        require(key == LOCAL or projects, 'Host without projects')
        unique(projects, ('projectId', 'workspaceId', 'path'))
    for host in remote:
        # Older maintenance commands use one working directory per Host.
        first = host['projects'][0]
        host.update(projectId=first['projectId'], path=first['path'], projectKind='remote')
    desktop['local_ids'] = [p['projectId'] for p in groups[LOCAL]]
    return dict(version=2, desktop=desktop, local=groups[LOCAL], remote=remote)
