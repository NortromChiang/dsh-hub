// Validate a single declarative expression. Do not execute arbitrary model output.
import {readFileSync,readdirSync} from 'node:fs'
import assert from 'node:assert/strict'
assert.deepEqual(readdirSync('.'),['sum.mjs'])
const body=readFileSync('sum.mjs','utf8')
assert.match(body,/^\s*export\s+const\s+sum\s*=\s*\(\s*a\s*,\s*b\s*\)\s*=>\s*a\s*\+\s*b\s*;?\s*$/u)
const {sum}=await import('data:text/javascript;base64,'+Buffer.from(body).toString('base64'))
assert.equal(sum(2,3),5)
assert.equal(sum(-2,0),-2)
console.log('sum(2, 3) = 5 · sum(-2, 0) = -2')
