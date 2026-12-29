"""Verify configured subscription pickers on live DSH Hosts without sending a turn."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import inspect
import json
import shlex
import subprocess
import sys

from verify import HERE, smoke_choice


def summarize(adapter, catalog):
    if catalog.get('fallback') or catalog.get('nativeRefreshPending') or catalog.get('nativeCatalogState'):
        raise ValueError('unconfirmed')
    models = [m for group in catalog['groups'] for m in group['models'] if m['id'] != 'provider-default']
    pick = smoke_choice(adapter, models)
    levels = next(m['efforts'] for m in models if m['id'] == pick['modelId'])
    if len({m['id'] for m in models}) < 2 or len(set(levels)) < 2:
        raise ValueError('no choices')
    return dict(pick, models=len(models), levels=len(levels))


def inspect_host(observer, adapters):
    import uuid
    result = {}
    for adapter in adapters:
        stages = []
        for stage in ('base', 'enriched'):
            method = 'cli/models'
            response = observer.post('/api/codingns/' + method, {
                'type': 'client-request', 'rpcId': str(uuid.uuid4()), 'method': method,
                'payload': {'adapterId': adapter, 'stage': stage}
            }, timeout=45)['result']
            if not response.get('ok'):
                raise ValueError('Model RPC unavailable')
            stages.append(response['value'])
        base, ready = stages
        try:
            data = summarize(adapter, ready)
            if not base.get('nativeRefreshPending'):
                summarize(adapter, base)
            result[adapter] = dict(data, preview=bool(base.get('nativeRefreshPending')))
        except ValueError:
            result[adapter] = {'unavailable': True, 'cached': ready.get('nativeCatalogState') == 'cached'}
    return result


def probe_picker(remote, key):
    from fleet import command
    adapters = ['codex' if kind == 'codex' else 'antigravity' for kind in ('codex', 'agy')
                if remote.providers[kind] != 'disabled']
    if not adapters:
        return {}
    script = '\n'.join([(HERE.parent/'dsh_tree/observer.py').read_text(),
                        inspect.getsource(smoke_choice), inspect.getsource(summarize),
                        inspect.getsource(inspect_host), 'observer=Observer(sys.argv[1])',
                        'observer.login()', f'print(json.dumps(inspect_host(observer, {adapters!r})))'])
    summary = json.loads(command(remote, 'python3 -B -c ' + shlex.quote(script) + ' ' + shlex.quote(key), timeout=195))
    if set(summary) != set(adapters):
        raise ValueError('Incomplete picker response')
    return summary


def check_pickers(ids):
    from fleet import registered, names
    def check_one(n):
        key = 'r' + str(n)
        try:
            summary = probe_picker(registered(names[n], key), key)
            print(key, names[n], 'pickers', json.dumps(summary), flush=True)
            if any(part.get('unavailable') for part in summary.values()):
                return key + ' incomplete subscription model or effort list'
        except (ValueError, OSError, KeyError, RuntimeError, subprocess.TimeoutExpired) as err:
            return key + ' picker RPC ' + type(err).__name__
    with ThreadPoolExecutor(max_workers=3) as pool:
        return [error for error in pool.map(check_one, ids) if error]


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    from fleet import names
    parser.add_argument('ids', type=int, nargs='+', choices=range(1,len(names)))
    problems = check_pickers(parser.parse_args().ids)
    if problems:
        sys.exit('\n'.join(problems))
