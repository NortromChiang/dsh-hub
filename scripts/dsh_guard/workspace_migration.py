"""Verify the lossless DSH 0.3 directory to 0.4 environment rewrite.

The Host owns forward migration. A downgrade may only project the current
workspace registry if every environment is still the original one-directory
form. Session logs and databases are never restored from backup.
"""
from pathlib import PurePosixPath


def require(value):
    if not value:
        raise ValueError('workspace-migration-not-lossless')


def directory_view(data):
    """Project only the known v3 schema, preserving all ordered v2 fields."""
    require(set(data) == {'unit', 'global', 'tables'} and
            data['unit'] == {'name': 'workspace', 'version': 3})
    tables, state = data['tables'], data['global']
    require(set(tables) == {'workspaces', 'environments'} and 'pendingMutation' not in state)
    workspaces, envs = tables['workspaces'], tables['environments']
    require(len(state['workspaceIds']) == len(workspaces) == len(envs)
            and set(state['workspaceIds']) == set(workspaces))
    converted, used = {}, set()
    for key, row in workspaces.items():
        require(set(row) == {'defaultEnvironmentId', 'title', 'sessionIds', 'createdAt', 'updatedAt'})
        env_id = row['defaultEnvironmentId']
        require(isinstance(env_id, str) and env_id and env_id not in used and env_id in envs)
        used.add(env_id)
        env = envs[env_id]
        require(set(env) == {'createdAt', 'updatedAt', 'resources'} and
                env['createdAt'] == env['updatedAt'] == row['createdAt'])
        resources = env['resources']
        require(isinstance(resources, list) and len(resources) == 1 and
                set(resources[0]) == {'kind', 'path'} and resources[0]['kind'] == 'dir')
        path = resources[0]['path']
        require(isinstance(path, str) and path.startswith('/') and not path.startswith('//')
                and '\x00' not in path and '..' not in PurePosixPath(path).parts
                and str(PurePosixPath(path)) == path)
        converted[key] = {k: v for k, v in row.items() if k != 'defaultEnvironmentId'}
        converted[key]['path'] = path
    return {'unit': {'name': 'workspace', 'version': 2}, 'global': state, 'tables': {'workspaces': converted}}
