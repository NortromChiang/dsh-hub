"""Maintain one loopback forward and passive observer. No desktop-side credential files."""
import argparse
import inspect
import json
import os
from pathlib import Path
import shlex
import socket
import sys
here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parent))
from dsh_remote import Remote, names, checked, desktop


def registered(host, profile):
    stage = names.index(host)
    checked(profile == 'r'+str(stage), 'Invalid profile')
    remote = Remote(stage)
    if not remote.legacy:
        return remote
    registry = json.loads(Path(desktop['registry']).read_text())['projects']
    agy = json.loads(Path(desktop['routes']).read_text())
    p, = (p for p in registry if p['name'] == host)
    a, = (a for a in agy['projects'] if a['name'] == host)
    checked(agy['mac_proxy'] == desktop['proxy'] and a['codex_project'] == host and
            Path(a['identity_path']).expanduser().resolve(strict=True) ==
            Path(p['identity_path']).expanduser().resolve(strict=True), 'Registration differs')
    checked(remote.codex != remote.agy and all(type(n) is int and 1024 <= n <= 65535
            for n in [remote.agy,remote.codex]), 'Invalid proxy port')
    return remote


def startup(r, profile):
    # These registered launchers create web.pid exclusively and exec the service.
    checked(profile=='r'+str(r.stage),'Unregistered profile')
    if r.stage != 1 and getattr(r, 'legacy', True):
        return 'bash "$base/launch-remote-web.sh"'
    return 'bash -c '+shlex.quote((here.parent/'dsh_desktop/launch-remote-web.sh').read_text())


def ensure_service(server, allow_start, command):
    """Executed on the target after Observer validated the host and project catalog."""
    import fcntl
    import stat
    import subprocess
    import time

    folder = server.runtime
    pidfile = folder/'web.pid'
    info = folder.stat()
    if (folder.resolve() != folder or not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.getuid() or info.st_mode & 0o022):
        raise PermissionError()

    def owned(info):
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_nlink != 1 or info.st_mode & 0o077):
            raise PermissionError()

    def read_pid():
        try:
            fd = os.open(pidfile, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, 'rb') as stream:
            meta = os.fstat(stream.fileno())
            owned(meta)
            value = stream.read(32).strip()
            if meta.st_size >= 32 or not value.isdigit() or not 1 < int(value) < 2**31:
                raise PermissionError()
            return int(value), meta.st_dev, meta.st_ino, meta.st_mtime_ns

    def running(record):
        if not record:
            return False
        try:
            os.kill(record[0], 0)
            return True
        except ProcessLookupError:
            return False

    if running(read_pid()):
        return
    if not allow_start:
        raise SystemExit(1)

    # A kernel lock releases on SSH disconnect. A newly created PID is checked
    # under the lock, so two desktop windows cannot both start this service.
    flags = os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDWR | os.O_CREAT
    with os.fdopen(os.open(folder/'tree-launch.lock', flags, 0o600), 'rb+') as lock:
        owned(os.fstat(lock.fileno()))
        fcntl.flock(lock, fcntl.LOCK_EX)
        prior = read_pid()
        if running(prior):
            return
        for name in ('web-startup.private.log', 'tree-start.log'):
            try:
                owned((folder/name).lstat())
            except FileNotFoundError:
                pass
        with socket.socket() as check:
            check.bind(('127.0.0.1', server.port))
        if prior != read_pid() or running(prior):
            raise PermissionError()
        if prior:
            # Keep the exact dead PID record for diagnosis. Do not copy old URLs.
            archived = folder/('web.pid.retired-'+str(prior[0])+'-'+os.urandom(8).hex())
            pidfile.rename(archived)
        with os.fdopen(os.open(folder/'tree-start.log', flags, 0o600), 'rb+') as output:
            owned(os.fstat(output.fileno()))
            output.truncate()
            child = subprocess.Popen(['bash','-c','exec '+command], stdin=subprocess.DEVNULL,
                                     stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        for _ in range(100):
            if child.poll() is not None:
                break
            if pidfile.exists() and pidfile.stat().st_size:
                if running(read_pid()):
                    return
                break
            time.sleep(.1)
        raise RuntimeError('Registered launcher did not produce a live PID')


def launch(r, profile, allow_start, requested_port=0):
    remote_port = r.port
    checked(requested_port == 0 or 1024 <= requested_port <= 65535, 'Invalid local port')
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind(('127.0.0.1', requested_port))
        local_port = probe.getsockname()[1]
    source = (here/'observer.py').read_text()
    # Quote the program once. Sending two complete copies can exceed the
    # per-argument exec limit of the remote login shell after SSH quoting.
    preflight = '\n'+inspect.getsource(ensure_service)
    preflight += ('\ntry:\n    ensure_service(Observer('+repr(profile)+'),'+repr(bool(allow_start))+','
                  +repr(startup(r, profile))+')\nexcept (ConfigurationError, OSError):\n    sys.exit(23)\n')
    init = 'python3 -B -c "$observer_code"'+shlex.quote(preflight)
    watch = 'exec python3 -B -u -c "$observer_code"'+shlex.quote('\nserve(Observer('+repr(profile)+'),'+str(local_port)+')')
    where = 'runtime'
    script = r.preamble + f'''
cd "$base"
runtime="$base/{where}"
test -O "$runtime" && test "$(realpath "$runtime")" = "$runtime"
observer_code={shlex.quote(source)}
{init}
for i in $(seq 1 100); do
    if test -s "$runtime/web.pid"; then
        if test "$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{remote_port}/api/connection || true)" = 401; then
            {watch}
        fi
    fi
    sleep 0.4
done
exit 1
'''
    command = [*r.ssh,'-o','ExitOnForwardFailure=yes','-L',
               f'127.0.0.1:{local_port}:127.0.0.1:{remote_port}',r.dest,
               'bash -c '+shlex.quote(script)]
    os.execvp(command[0], command)


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('host', choices=names[1:])
    parser.add_argument('profile')
    parser.add_argument('--start-if-absent', action='store_true')
    parser.add_argument('--local-port', type=int, default=0)
    args = parser.parse_args()
    try:
        remote = registered(args.host, args.profile)
    except Exception:
        raise SystemExit(23)
    launch(remote, args.profile, args.start_if_absent, args.local_port)
