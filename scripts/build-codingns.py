#!/usr/bin/env python3
"""Build Codingns4DSH on macOS from tracked source and audited Linux helpers.

The optional reference is read as data. No JS, source map or header is reused.
Pass --store-dir to use a prepopulated pnpm store without network access.
See source/plugins/codingns4dsh/BUILD.md for the reproducibility contract.
"""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile


SOURCE = Path(__file__).resolve().parents[1] / 'source/plugins/codingns4dsh'
UX29 = '0.2.3-beta.10.ux.29'
PIN = '7673fb2786e7c3d3ea1c5c40299d0b5752a52cb755bc347d87deb9cbbe53e076'
LOCK = 'bb6da108dd1947733876ca9983b49f81f3360b9fb6dac4e9c715c9b354190566'
INSTALLED_LOCK = '5bbb6e865ddaa20b4b1bdcad33235136ed1cf3887a27c128fd7855967a3ad1b2'
SANDBOX = 'data/build/dist/host/cli-bridge/plan-sandbox/'
HELPERS = {
    'dsh-plan-cat': '66bbbdd27956c5cf321dc74ed6bbd4feb6c7cad5a589a8ae123ce2ad4d96d6e2',
    'dsh-plan-sandbox': 'b1cf28d3a88d830d1057a1e608800da71121ee2182f6a3794c0a5f2d87c86773',
    'dsh-plan-preload.so': 'f05f63a1a55fc32651cac096050766a02979c3924c701fd1bd2ca6b14b512e46',
}
HELPER_SOURCES = {
    'Makefile': 'a973f109f512be7ef5f31dbb8cf5ccde2d8e4aef363f4bc427656c6d648168eb',
    'launcher.c': '5b0585d12fe9f09168e87f89c274136bda19da2ec00ca2cc3deee2f0edfa86e0',
    'preload.c': 'a8bd2083afc53972c63d1cfceda5dfcda8d3da7abc4f1f96a7eff09ed36e0cc6',
    'dsh-plan-cat.c': '562e1754716783f5b413ae32562bad2558459cd5f42a950c0c218c8600907ab1',
}


def require(ok, msg):
    if not ok:
        raise ValueError(msg)


def hash_bytes(data):
    return hashlib.sha256(data).hexdigest()


def checked_bytes(path, expected):
    require(path.is_file() and not path.is_symlink(), f'Missing regular file {path.name}')
    data = path.read_bytes()
    require(hash_bytes(data) == expected, f'Checksum mismatch for {path.name}')
    return data


def native_helpers(args):
    for name, digest in HELPER_SOURCES.items():
        checked_bytes(SOURCE / 'dsh-hub-plan-sandbox' / name, digest)
    if args.sandbox_dir:
        return {name: checked_bytes(args.sandbox_dir / name, digest)
                for name, digest in HELPERS.items()}
    inputs = {}
    with tarfile.open(fileobj=io.BytesIO(checked_bytes(args.reference, PIN)), mode='r:gz') as ref:
        for name, sha in HELPERS.items():
            entry = ref.getmember('package/' + SANDBOX + name)
            require(entry.isfile(), f'Invalid helper {name}')
            data = ref.extractfile(entry).read()
            require(hash_bytes(data) == sha, f'Helper checksum mismatch for {name}')
            inputs[name] = data
    return inputs


def run(command, cwd):
    subprocess.run(command, cwd=cwd, check=True, stdout=sys.stderr,
                   env={**os.environ, 'CI': 'true', 'npm_config_update_notifier': 'false'})


def compile_source(stage, args):
    # Match the relative source-map paths in the accepted bundle. The real
    # checkout, temporary directory and user home must not affect the output.
    deps = stage / 'dsh-hub/plugins/Codingns4DSH'
    work = stage / 'build/client/source'
    deps.mkdir(parents=True)
    checked_bytes(SOURCE / 'pnpm-lock.yaml', LOCK)
    for name in ['.npmrc', 'package.json', 'pnpm-lock.yaml']:
        shutil.copyfile(SOURCE / name, deps / name)
    modules = deps / 'node_modules'
    if args.node_modules:
        checked_bytes(args.node_modules / '.pnpm/lock.yaml', INSTALLED_LOCK)
        shutil.copytree(args.node_modules, modules, symlinks=True)
    else:
        cmd = ['pnpm', 'install', '--ignore-scripts', '--frozen-lockfile']
        if args.store_dir:
            cmd.extend(['--offline', '--store-dir', str(args.store_dir.resolve())])
        run(cmd, deps)
    checked_bytes(modules / '.pnpm/lock.yaml', INSTALLED_LOCK)
    ignore = shutil.ignore_patterns('.git', 'node_modules', '.pnpm-store', '__pycache__', '.DS_Store')
    shutil.copytree(SOURCE, work, symlinks=True,
                    ignore=lambda d, names: set(ignore(d, names)) | ({'data'} if Path(d) == SOURCE else set()))
    require(not any(p.is_symlink() for p in work.rglob('*')), 'Unexpected link in source')
    (work / 'node_modules').symlink_to(modules, target_is_directory=True)
    run(['node', modules / 'typescript/bin/tsc', '-p', 'tsconfig.json'], work)
    run([modules / '.bin/tsdown'], work)
    (work / 'node_modules').unlink()
    return work


def revision(data):
    # Rolldown can change its internal chunk IDs without changing the code.
    # Preserve the historical cache label only for the exact same JS bytes.
    marker = rb'// codingns-client-revision: [0-9a-f]{64}'
    prefix = b'// codingns-client-revision:'
    body, count = re.subn(marker, prefix, data)
    require(count == 1, 'Missing or ambiguous client revision')
    if hash_bytes(body) == '57ffd1ae74418f12693b9677553aa1c4e031a2dec00272d2fa232823d021c881':
        return re.sub(marker, prefix + b' 52f164f2166d5bdfba18a84d980e555d1ee0f5a6e8546dc64b14cdfdb3f044a4', data)
    return data


def assemble(work, native, target, version):
    listing = (work / 'package-order.txt').read_text().splitlines()
    require(len(set(listing)) == len(listing), 'Duplicate package member')
    generated = {str(p.relative_to(work)) for p in (work / 'data/build/dist').rglob('*') if p.is_file()}
    allowed = {name for name in listing if name.startswith('data/')}
    require(generated | {SANDBOX + name for name in native} == allowed,
            'Compiled file inventory changed. Review package-order.txt.')
    # Preserve the npm tar metadata and the later addition of two TS units.
    epoch = 1797861398 if version == UX29 else 0
    with target.open('xb') as output, gzip.GzipFile(
            fileobj=output, filename=target.name, mode='wb', mtime=epoch, compresslevel=9) as gz, \
            tarfile.open(fileobj=gz, mode='w', format=tarfile.USTAR_FORMAT) as tar:
        for name in listing:
            item = PurePosixPath(name)
            require(name == str(item) and not item.is_absolute() and '..' not in item.parts and
                    not any(part.startswith('.') or part == 'node_modules' for part in item.parts),
                    f'Invalid package member {name}')
            info = tarfile.TarInfo('package/' + name)
            info.mtime = 499162500
            info.mode = 0o644
            if name.startswith(SANDBOX):
                data = native[item.name]
                if item.suffix != '.so':
                    info.mode = 0o755
            else:
                path = work / name
                require(path.is_file() and not path.is_symlink(), f'Invalid file {name}')
                data = path.read_bytes()
                if name == 'package.json':
                    data = (json.dumps(json.loads(data), indent=2) + '\n').encode()
                if name == 'data/build/dist/client/bundle.js':
                    data = revision(data)
                if name.startswith(('data/build/dist/host/cli-adapters/subscription-model-catalog.',
                                    'data/build/dist/host/execution-root.')):
                    info.mtime = 0
                elif name.startswith('data/'):
                    info.mode = 0o600
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    native = parser.add_mutually_exclusive_group(required=True)
    native.add_argument('--reference', type=Path, help='approved UX29 TGZ, used only for the three native helpers')
    native.add_argument('--sandbox-dir', type=Path, help='directory containing the three approved Linux helpers')
    deps = parser.add_mutually_exclusive_group()
    deps.add_argument('--store-dir', type=Path, help='pnpm store for offline restore')
    deps.add_argument('--node-modules', type=Path, help='trusted dependencies from pnpm 10.7.1')
    args = parser.parse_args()
    package = json.loads((SOURCE / 'package.json').read_text())
    version = package['version']
    require(package['name'] == '@jingyi0605/codingns4dsh' and re.fullmatch(r'[0-9a-z.\-]+', version), 'Invalid package')
    require(subprocess.check_output(['node', '--version'], text=True).strip() == 'v24.22.3',
            'This build requires Node v24.22.3')
    native_files = native_helpers(args)
    output = args.output.resolve()
    require(not output.is_relative_to(SOURCE), 'Keep packages outside the source tree')
    output.mkdir(parents=True, exist_ok=True)
    package = output / f'jingyi0605-codingns4dsh-{version}.tgz'
    with tempfile.TemporaryDirectory(prefix='.codingns-', dir=output) as temp:
        stage = Path(temp)
        work = compile_source(stage, args)
        packed = stage / package.name
        assemble(work, native_files, packed, version)
        sha = hash_bytes(packed.read_bytes())
        if version == UX29:
            require(sha == PIN, 'UX29 bytes differ from release. Check the toolchain or increment the version.')
        if package.exists():
            checked_bytes(package, sha)
        else:
            os.link(packed, package)
    print(json.dumps({'file': package.name, 'version': version, 'sha256': sha}))


if __name__ == '__main__':
    main()
