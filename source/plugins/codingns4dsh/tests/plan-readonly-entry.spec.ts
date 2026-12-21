import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { parsePlanCommand } from '../src/host/cli-bridge/plan-readonly-entry.js'

test('Plan server advertises how to inspect the workspace in its MCP handshake', () => {
  const child = spawnSync(process.execPath, ['--import', resolve('tests/register-source-loader.mjs'), resolve('src/host/cli-bridge/plan-readonly-entry.ts')], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`, encoding: 'utf8', timeout: 3_000,
  })
  assert.equal(child.status, 0, child.stderr || String(child.error))
  const { result } = JSON.parse(child.stdout)
  assert.equal(result.protocolVersion, '2024-11-05')
  assert.match(result.instructions, /read_bytes 相对文件 0 4096/u)
  assert.match(result.instructions, /直接调用 read_only_command/u)
  assert.match(result.instructions, /grep -R -l -F '字面文本' 相对目录/u)
  assert.match(result.instructions, /不接受 shell 管道、重定向或写入命令/u)
})

test('Plan command parser accepts only supported Git queries without shell syntax', () => {
  assert.deepEqual(parsePlanCommand('git status && git log --oneline -n 15'), [['status'], ['log', '15']])
  assert.deepEqual(parsePlanCommand('git status --short'), [['status-short']])
  assert.deepEqual(parsePlanCommand('git log --oneline'), [['log', '50']])
  assert.deepEqual(parsePlanCommand('pwd && ls -a docs && git diff'), [['pwd'], ['ls', 'docs', true], ['diff']])
  assert.deepEqual(parsePlanCommand('git show HEAD'), [['show-head']])
  assert.deepEqual(parsePlanCommand("sed -n '12,523p' .agents/skills/code/SKILL.md"),
    [['lines', '.agents/skills/code/SKILL.md', '12', '523']])
  assert.deepEqual(parsePlanCommand("sed -n 5,5p spec.json"), [['lines', 'spec.json', '5', '5']])
  assert.deepEqual(parsePlanCommand('cat docs/plan.md'), [['cat', 'docs/plan.md']])
  assert.deepEqual(parsePlanCommand(`grep -R -l -F 'literal[1] text' docs && echo "==="`),
    [['grep', 'literal[1] text', 'docs'], ['echo', '===']])
  assert.deepEqual(parsePlanCommand(`grep -R -l -F 'a && b' docs && pwd`), [['grep', 'a && b', 'docs'], ['pwd']])
  assert.deepEqual(parsePlanCommand('ls one && ls two && ls three && ls four'),
    [['ls', 'one', false], ['ls', 'two', false], ['ls', 'three', false], ['ls', 'four', false]])
  assert.equal(parsePlanCommand(Array.from({ length: 9 }, () => 'pwd').join(' && ')), null)
  for (const command of [
    "sed -n '1,513p' a", "sed -n '0,1p' a", "sed -n '3,1p' a", "sed -n '1,2p;w out' a",
    "sed -n '1,2p' a | sh", "sed -n '1,2p' a > out", 'sed -i 1,2p a', 'sed -n 1,2p a b',
    'git status > file', 'git status; touch file', 'git status $(touch file)',
    'git status && rm file', 'git -c core.fsmonitor=x status', 'git status --porcelain >file',
    'git log --oneline -n 101', 'git log --oneline --output=file', 'git status | cat',
    'git status &&', 'git status\ngit status', 'git status & git status', 'ls $(touch x)', 'git diff --output=x', 'cat file > out', 'cat -n file',
    'grep -R -l -F missing-quotes .', 'grep -R -l -F "literal" . | head', 'grep -R -l -F "literal" . > output',
    'grep -R -l -F "literal" .; touch output', 'grep -R -l "[ab]" .', 'echo "$(touch x)"', 'echo "header;touch x"',
  ]) assert.equal(parsePlanCommand(command), null, command)
})

test('Plan byte windows are bounded reads with no shell syntax', () => {
  assert.deepEqual(parsePlanCommand('read_bytes run/manifest.json 0 4096'),
    [['bytes', 'run/manifest.json', 'bytes', '0', '4096']])
  assert.ok(parsePlanCommand('read_bytes data 16646144 131072'))
  for (const line of ['data 0 131073', 'data 16646145 131072', 'data 0 0', 'a -1 2', 'a 0 2 > b', 'a 0 1 | cat', 'a 5 3;rm a']) {
    assert.equal(parsePlanCommand('read_bytes ' + line), null)
  }
})

test('Plan listing and literal search stay within the opened workspace directory', { skip: process.platform !== 'linux' }, async () => {
  const root = await mkdtemp(join(process.env.TMPDIR!, 'dsh-plan-entry-'))
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  await mkdir(workspace)
  await mkdir(outside)
  await writeFile(join(workspace, 'visible'), 'fixture')
  await writeFile(join(workspace, '.hidden'), 'fixture')
  await symlink(outside, join(workspace, 'outside'))
  const search = join(workspace, 'search')
  await mkdir(join(search, 'nested'), { recursive: true })
  await mkdir(join(search, '.hidden-dir'))
  await writeFile(join(search, 'nested', 'matched.py'), 'case [cascade] — private file body')
  await writeFile(join(search, 'unmatched.py'), 'letter c would match a regular expression')
  await writeFile(join(search, '.hidden-file'), 'case [cascade]')
  await writeFile(join(search, '.hidden-dir', 'inner'), 'case [cascade]')
  await writeFile(join(search, 'binary'), Buffer.from('case [cascade]\0'))
  await writeFile(join(search, 'invalid-utf8'), Buffer.concat([Buffer.from('case [cascade]'), Buffer.from([0xff])]))
  await writeFile(join(search, 'large'), Buffer.alloc(256 * 1024 + 1, 0x61))
  await writeFile(join(outside, 'private-file'), 'case [cascade]')
  await symlink(join(search, 'nested', 'matched.py'), join(search, 'alias.py'))
  await symlink(outside, join(search, 'external-dir'))
  const child = spawn(process.execPath, ['--import', resolve('tests/register-source-loader.mjs'), resolve('src/host/cli-bridge/plan-readonly-entry.ts')], {
    env: { ...process.env, CODINGNS_PLAN_CWD: workspace }, stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const call = async (command: string) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_only_command', arguments: { command } } })}\n`)
    const response = await lines.next()
    assert.equal(response.done, false)
    return JSON.parse(response.value).result
  }
  try {
    const listing = await call('ls -a')
    assert.match(listing.content[0].text, /visible/u)
    assert.match(listing.content[0].text, /\.hidden/u)
    assert.equal((await call('ls outside')).isError, true)
    assert.equal((await call('ls ..')).isError, true)
    assert.equal((await call('ls; touch x')).isError, true)

    const matches = await call(`grep -R -l -F '[cascade]' search && echo "==="`)
    assert.equal(matches.isError, undefined)
    assert.equal(matches.content[0].text, 'search/nested/matched.py\n（跳过 1 个大于 256 KiB 的文件）\n\n===\n')
    for (const directory of ['..', 'search/../search', 'search/.hidden-dir', 'search/external-dir', outside]) {
      assert.equal((await call(`grep -R -l -F '[cascade]' ${directory}`)).isError, true, directory)
    }
  } finally {
    child.kill()
    await new Promise<void>(resolve => child.once('close', () => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
