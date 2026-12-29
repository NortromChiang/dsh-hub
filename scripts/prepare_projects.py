"""Stage a v2 project registration for review. Never install or contact a Host."""
import argparse
import json
from pathlib import Path
import tempfile

from hub_config import ROOT, load, slug
from project_runtime import private_json, projection, registered_directory, require, write_projection


def catalog_rows(projects):
    return [dict(projectId=p['projectId'], workspaceId=p['workspaceId'], roots=[p['path']])
            for p in projects]


def prepare(cfg, output, sources=None, host_id='desktop'):
    require(cfg.get('version') == 2, 'Preparation requires version 2')
    desktop = cfg['desktop']
    home = Path(desktop['data_dir'])
    output = output.absolute()
    require(output.resolve() == output and output.parent.is_dir() and not output.exists()
            and not output.is_relative_to(home) and not output.is_relative_to(ROOT),
            'Choose a new directory outside the repository and the DSH home')
    require(slug(host_id), 'Invalid local catalog identity')
    # Subscription commands stay in their owner's private source definitions.
    # Never copy accounts, catalog databases, or unrelated configuration fields.
    entries = []
    if sources is not None:
        file = sources.absolute()
        rows = private_json(file, file)['sources']
        for row in rows:
            kind = row['kind']
            require(kind in ('codex', 'agy'), 'Unexpected subscription source')
            keys = ['id', 'kind', 'command', 'cwd']
            if kind == 'codex':
                keys.append('codexHome')
            if 'proxy' in row:
                keys.append('proxy')
            require(set(row) == set(keys) and slug(row['id']) and all(isinstance(row[k],str) and row[k] for k in keys)
                    and all(Path(row[k]).is_absolute() for k in keys if k in ('command','cwd','codexHome')),
                    'Supply minimal source definitions without account data')
            entries.append({k:row[k] for k in keys})
    catalog = dict(version=1, hostId=host_id, projects=catalog_rows(cfg['local']), sources=entries)
    installation = dict(version=1, repo=str(ROOT.parent), tree=dict(hosts=[], startIfAbsent=False))
    # Prepare in a sibling directory. Only the minimum workspace binding is
    # projected into the validation fixture. No session content is read or exported.
    with tempfile.TemporaryDirectory(dir=output.parent, prefix='.project-check-') as tmp:
        stage = Path(tmp).resolve()
        if cfg['local']:
            ws = home/'storages/workspace.json'
            spaces = private_json(ws, ws)
            selected = {p['workspaceId']:dict(path=registered_directory(spaces,p['workspaceId']))
                        for p in cfg['local']}
            (stage/'storages').mkdir(mode=0o700)
            write_projection(stage/'storages/workspace.json',dict(tables=dict(workspaces=selected)))
        layout = stage/'desktop-projects'
        layout.mkdir(mode=0o700)
        (layout/'catalog').mkdir(mode=0o700)
        write_projection(layout/'catalog/config.json', catalog)
        write_projection(layout/'installation.json', installation)
        trial = dict(desktop, data_dir=str(stage), catalog=layout/'catalog/config.json',
                     installation=layout/'installation.json')
        runtime = projection(dict(cfg,desktop=trial))
    output.mkdir(mode=0o700)
    layout = output/'desktop-projects'
    layout.mkdir(mode=0o700)
    for name in ('catalog','ledger'):
        (layout/name).mkdir(mode=0o700)
    write_projection(layout/'catalog/config.json', catalog)
    write_projection(layout/'installation.json', installation)
    write_projection(layout/'hub-runtime.json', runtime)
    # A review list only. No SSH endpoint, proxy port, key path or credentials.
    write_projection(output/'remote-projects.json',[
        dict(hostId=h['hostId'], catalogId=h['catalog_id'], projects=catalog_rows(h['projects']))
        for h in cfg['remote']])
    return runtime


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',type=Path)
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--sources',type=Path,help='Owner-only local CLI source definitions')
    parser.add_argument('--host-id',default='desktop',help='Local catalog identity')
    args = parser.parse_args()
    result = prepare(load(args.config), args.output, args.sources, args.host_id)
    print('Staged %d local projects and %d Host registrations. No changes applied.' %
          (len(result['local']),len(result['remote'])))
