"""Local DSH Web trial. No daily profile, Codingns4DSH, remote hosts or subscription calls."""
import argparse
import fcntl
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tarfile
import time
import urllib.request
import uuid

if __package__:
    from .active_releases import manifest
else:
    from active_releases import manifest

hub = Path(__file__).resolve().parents[2]
package = '@local/dsh-workflows'
spec = manifest()['profiles']['mac'][package]
expected = spec['sha256']
archive = hub / 'release/latest' / spec['file']
root = hub.parent / '_tmp' / ('dsh-workflows-demo-' + expected[:12])
home = root / 'home'
project = root / 'demo'
app = Path('/Applications/DeepSeek Harness.app')
cli = app / 'Contents/Resources/runtime/cli/bin/dsh'


def require(value, reason):
    if not value:
        raise RuntimeError(reason)


def private(path):
    path.mkdir(exist_ok=True, mode=0o700)
    require(path.resolve() == path and path.stat().st_uid == os.getuid() and not path.stat().st_mode & 0o077,
            '演练目录须是本人私有的本机目录')


def install(env):
    require(hashlib.sha256(archive.read_bytes()).hexdigest() == expected, '演练安装包摘要变化')
    subprocess.run(['/usr/bin/codesign', '--verify', '--strict', str(app)], check=True)
    version = subprocess.check_output([cli, '--version'], text=True, cwd=project, env=env)
    require(version.strip() == '0.3.0-rc.4', '未验证此版 DSH')
    profile = home / 'profiles/web'
    installed = profile / 'node_modules' / package
    if not installed.exists():
        require(not (profile / 'package.json').exists(), '已有其他配置，请保留现场')
        subprocess.run([cli, 'plugin', '--profile', 'web', 'add', '--save-exact',
                        '--offline', '--ignore-scripts', archive], env=env, cwd=project, check=True)
    metadata = json.loads((profile / 'package.json').read_text())
    require(set(metadata['dependencies']) == {package}, '演练环境出现其他插件')
    with tarfile.open(archive) as tgz:
        for entry in tgz:
            if entry.isfile():
                path = installed / entry.name.removeprefix('package/')
                require(path.resolve().is_relative_to(installed.resolve()) and
                        path.read_bytes() == tgz.extractfile(entry).read(), '演练安装内容与归档不一致')


def probe(proc, stream, exercise=None):
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        require(proc.poll() is None, '演练实例未能启动')
        found = re.search(r'^dsh web: (http://127.0.0.1:\d+)/\?token=([a-zA-Z0-9_-]+)$',
                          stream.read_text(errors='replace'), re.M)
        if found:
            break
        time.sleep(.15)
    else:
        raise RuntimeError('等待演练实例超时')
    origin = found[1]
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    with client.open(origin + '/?token=' + found[2], timeout=10) as auth:
        require(auth.url == origin + '/', '本地身份核验失败')

    def post(route, **data):
        request = urllib.request.Request(origin + '/api/' + route, data=json.dumps(data).encode(),
                                        headers={'Origin':origin, 'Content-Type':'application/json'})
        with client.open(request, timeout=10) as response:
            return json.load(response)

    def rpc(method, **args):
        body = post(method, type='client-request', rpcId=str(uuid.uuid4()), method=method,
                    payload={'args':{'request':args}})['result']
        require(body['ok'], '演练工作区初始化失败')
        return body['value']

    scope = root / 'scope.json'
    if not scope.exists():
        w = rpc('workspace/create', path=str(project))['workspace']
        require(w['path'] == str(project), '工作区不符')
        wid = w['workspaceId']
        sid = rpc('session/create', workspaceId=wid)['sessionId']
        scope.write_text(json.dumps(dict(workspaceId=wid, sessionId=sid)))
    keys = json.loads(scope.read_text())
    data = post('dsh-workflows', action='workflows/draft', **keys)
    require(len(data['draft']['roles']) == 6, '未读到六个角色')
    print('已验证独立 DSH Web 实例、已授权的项目会话及六个角色。')
    if exercise is None:
        return

    def workflow(action, **parameters):
        return post('dsh-workflows', action='workflows/' + action, **keys, **parameters)

    if not exercise:
        draft = {'text':'断点恢复样例 A1 A2 A3 | B1 B2 | C1 C2 C3','stopAfter':'A'}
        preview = workflow('preview',draft=draft)
        require(preview['ready'] and preview['execution']=='isolated','只允许运行离线样例')
        start = dict(draft=preview['draft'],previewId=preview['previewId'])
        item = workflow('start',**start)['run']
        require(workflow('start',**start)['run']['id']==item['id'],'重复创建')
    else:
        item = workflow('get',runId=exercise['id'])['run']
        require(item['phase']=='paused' and item['version']==exercise['version'] and
                item['evidence']==exercise['evidence'],'重启后停点或证据发生变化')
        item = workflow('control',runId=item['id'],version=item['version'],command='resume')['run']
    deadline = time.monotonic()+90
    while item['phase']=='running' and time.monotonic()<deadline:
        time.sleep(.35)
        item = workflow('get',runId=item['id'])['run']
    require(len({x['actionId'] for x in item['usage']})==item['calls'] and
            all(x['ok'] and x['exitCode']==0 for x in item['evidence']),'有重复请求或检查失败')
    if not exercise:
        require(item['phase']=='paused' and item['current']['taskId']=='B1' and
                all(s['stageId'] in ('','A') for s in item['sessions']) and
                len(item['evidence'])==7,'没有准确停在 A 阶段之后')
        print('阶段 A 的 7 条进程回执齐全，未创建 B1。正在重启演练 Host。',flush=True)
    else:
        require(item['phase']=='completed' and len(item['sessions'])==20 and
                len(item['evidence'])==19 and item['evidence'][:7]==exercise['evidence'] and
                [s['status'] for s in item['stages']]==['passed']*3,'阶段验收未通过')
        print('Host 重启后继续完成 8 个任务，20 个角色记录，19 条独立检查回执。')
    return item


def main(check, exercise, no_open):
    os.umask(0o077)
    root.parent.mkdir(exist_ok=True)
    for directory in (root, home, project, root / 'cache', root / 'sandbox', root / 'temp'):
        private(directory)
    lock = (root / 'launch.lock').open('a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    bundled = Path('/Applications/ChatGPT.app/Contents/Resources/node')
    node = (bundled if bundled.is_file() else Path(shutil.which('node') or 'node')).resolve()
    env = {'PATH':f'{node.parent}:/usr/bin:/bin:/usr/sbin:/sbin', 'LANG':'en_US.UTF-8',
           'HOME':str(root/'sandbox'), 'TMPDIR':str(root/'temp'), 'DSH_HOME':str(home),
           'XDG_CACHE_HOME':str(root/'cache'), 'DSH_TELEMETRY_DISABLED':'1', 'CI':'true'}
    v = subprocess.check_output([node,'--version'], env=env, text=True).strip()
    require(v.startswith('v24.') and int(v.split('.')[1])>=9, '需要 Node.js 24.9 或更高的 24.x')
    install(env)
    config = home / 'demo.json'
    require(not config.is_symlink(), '配置文件不允许是链接')
    cfg = {'home':str(home), 'node':str(node), 'hostId':'mac-local-demo', 'isolated':True,
           'workspaces':[{'root':str(project),'execution':'isolated','delayMs':550}]}
    config.write_text(json.dumps(cfg))
    env['DSH_WORKFLOWS_CONFIG'] = str(config)
    cmd = [cli,'web','--host','127.0.0.1','--port','0']
    def check_host(state=None):
        output = root / ('check-' + uuid.uuid4().hex + '.log')
        with output.open('x') as log:
            try:
                proc = subprocess.Popen([*cmd,'--no-open'],env=env,cwd=project,stdout=log,
                                        stderr=log,start_new_session=True)
                try:
                    return probe(proc, output, state)
                finally:
                    if proc.poll() is None:
                        os.killpg(proc.pid,signal.SIGTERM)
                    proc.wait(timeout=15)
            finally:
                output.unlink(missing_ok=True)

    if exercise:
        check_host(check_host({}))
    elif check:
        check_host()
    else:
        if not (root / 'scope.json').exists():
            check_host()
        if no_open:
            cmd.append('--no-open')
        print('独立演练项目 demo。使用 /workflow 打开右栏。模型只演练，退出请按 Ctrl+C。',flush=True)
        os.set_inheritable(lock.fileno(),True)
        os.chdir(project)
        os.execve(cli,cmd,env)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    options = parser.add_mutually_exclusive_group()
    options.add_argument('--check',action='store_true',help='启动、核验并关闭专用演练实例')
    options.add_argument('--exercise',action='store_true',help='离线演练八任务与两次启动之间的断点恢复')
    options.add_argument('--no-open',action='store_true',help='仅显示本地访问地址，不自动打开浏览器')
    args = parser.parse_args()
    main(args.check, args.exercise, args.no_open)
