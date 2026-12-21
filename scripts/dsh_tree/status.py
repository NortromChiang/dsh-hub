"""Read current DSH session status without starting a host or delivering a prompt."""
import json
import sys
import subprocess
from pathlib import Path
import shlex
here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parent))
from dsh_remote import Remote, checked


def probe(stage, profile):
    target = Remote(stage)
    checked(profile == 'r'+str(stage), 'Unknown DSH profile')
    source = (here/'observer.py').read_text() + '\nprint(json.dumps(Observer(sys.argv[1]).probe()))'
    command = 'python3 -B -c ' + shlex.quote(source) + ' ' + profile
    result = subprocess.run(target.ssh_cmd(command), timeout=65, capture_output=True)
    if result.returncode:
        # Never echo private SSH command lines, startup URLs or response data.
        failure = result.stderr.decode(errors='replace').splitlines()
        message = failure[-1].split(':')[0] if failure else 'unknown'
        if failure and failure[-1] in {'RuntimeError: '+name+' unavailable' for name in ['session/list','session/state','schedule/list']}: message = failure[-1]
        line = next((line.split(', line ')[1].split(',')[0] for line in reversed(failure) if ', line ' in line and '<string>' in line), '?')
        raise RuntimeError('DSH status unknown ('+message[:32]+', observer line '+line+')')
    return json.loads(result.stdout)


if __name__ == '__main__':
    n = int(sys.argv[1])
    for selected in sys.argv[2:] or ['r'+str(n)]:
        print(json.dumps(probe(n, selected)), flush=True)
