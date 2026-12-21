import hashlib
import os
from pathlib import Path
import subprocess
import tempfile

here = Path(__file__).resolve().parent
binary = here / 'dsh-plan-cat'
if not os.environ.get('TMPDIR'):
    raise SystemExit('TMPDIR must name an isolated directory')

with tempfile.TemporaryDirectory(prefix='cat-fixture-', dir=os.environ['TMPDIR']) as d:
    root = Path(d) / 'workspace'
    root.mkdir()
    (root / 'sub').mkdir()
    (root / 'sub' / 'sample.txt').write_text('sample\n')
    (root / 'large').write_bytes(b'x' * (131072 + 1))
    (root / 'file-link').symlink_to('sub/sample.txt')
    (root / 'outside-link').symlink_to('/etc/passwd')
    (root / 'dir-link').symlink_to('sub', target_is_directory=True)
    (root / 'mount-link').symlink_to('/proc', target_is_directory=True)
    os.mkfifo(root / 'fifo')
    before = hashlib.sha256((root / 'sub' / 'sample.txt').read_bytes()).hexdigest()
    def run(workspace, path, *bounds):
        return subprocess.run([str(binary), str(workspace), path, *bounds], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
    result = run(root, 'sub/sample.txt')
    assert result.returncode == 0 and result.stdout == b'sample\n', (result.returncode, result.stderr)
    for path in ('fifo', 'file-link', 'outside-link', 'dir-link/sample.txt', 'mount-link/version',
                 '../outside', '/etc/passwd', '.', 'sub', 'large', 'nonexistent', ''):
        result = run(root, path)
        assert result.returncode != 0 and result.stdout == b'', (path, result.returncode, result.stdout)
    (root / '.agents').mkdir()
    (root / '.github').mkdir()
    for name in ('skills','instructions'):
        folder = root / '.github' / name
        folder.mkdir()
        (folder / 'guide.md').write_text('inside\n')
        (folder / 'redirect').symlink_to('/etc/passwd')
        alias = root / '.agents' / name
        alias.symlink_to('../.github/'+name)
        assert run(root, f'.agents/{name}/guide.md').stdout == b'inside\n'
        assert run(root, f'.agents/{name}/redirect').returncode != 0
        assert run(root, f'.agents/{name}/../../outside').returncode != 0
        alias.unlink()
        alias.symlink_to('../sub')
        assert run(root, f'.agents/{name}/sample.txt').returncode != 0
    (root / 'text').write_text('abcdef\n' * 40000 + '尾行')
    assert run(root,'text').returncode != 0
    assert run(root,'text','1170','1172').stdout == b'abcdef\n'*3
    assert run(root,'text','40001','40001').stdout.decode() == '尾行'
    assert run(root,'text','40002','40003').stdout == b''
    for bounds in [('0','1'), ('2','1'), ('1','513'), ('1','1x'), ('-1','1')]:
        assert run(root,'text',*bounds).returncode != 0
    for path in ('file-link','outside-link','dir-link/sample.txt','mount-link/version','../outside','large'):
        assert run(root,path,'1','2').returncode != 0
    (root/'long-line').write_bytes(b'0123456789' * 200000)
    assert run(root,'long-line','bytes','0','8').stdout==b'01234567'
    assert run(root,'long-line','bytes','1500002','6').stdout==b'234567'
    assert run(root,'long-line','bytes','1999998','4096').stdout==b'89'
    assert run(root,'long-line','bytes','0','131072').stdout==b'0123456789' * 13107+b'01'
    for args in [('bytes','-1','1'),('bytes','0','131073'),('bytes','0','0'),('wrong','0','1'),('bytes','16777215','2')]:
        assert run(root,'long-line',*args).returncode!=0
    for path in ('outside-link','dir-link/sample.txt','../outside','fifo'):
        assert run(root,path,'bytes','0','128').returncode!=0
    with (root / 'too-big').open('wb') as f: f.truncate(16*1024*1024+1)
    assert run(root,'too-big','1','1').returncode != 0
    assert run(root,'too-big','bytes','0','1').returncode!=0
    assert run('/proc', 'version').returncode != 0
    assert run('/', 'proc/version').returncode != 0
    assert run('/', 'dev/null').returncode != 0
    assert hashlib.sha256((root / 'sub' / 'sample.txt').read_bytes()).hexdigest() == before
    with (Path(d) / 'output').open('wb') as output:
        result = subprocess.run([str(binary), str(root), 'sub/sample.txt'], stdout=output, stderr=subprocess.PIPE, timeout=10)
        assert result.returncode != 0
print('cat fixture tests passed')
