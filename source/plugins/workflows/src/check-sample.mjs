// Only the exact shipped offline samples are executable. A real provider must
// supply a separate trusted checker, which receives files strictly as data.
import {readFileSync,existsSync,readdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
function shipped(path, hashes){
  const data=readFileSync(path)
  assert(hashes.includes(createHash('sha256').update(data).digest('hex')))
  return import('data:text/javascript;base64,'+data.toString('base64'))
}
import {strict as assert} from 'node:assert'
const files=readdirSync('.')
if (existsSync('sum.mjs')){
  const {sum}=await shipped('sum.mjs',['a8753d5fdc3940aea56e42782abf34e57689fce9d7bda6d18616b64215ca41d8'])
  assert.equal(sum(2,3),5)
  assert.equal(sum(-2,0),-2)
  console.log('sum(2, 3) = 5 · 负数与零通过')
}else if(existsSync('csv.mjs')){
  const {parse,total}=await shipped('csv.mjs',['92e4303a19ab632e5ff5af98ce87217361d55b4f2d35af30c0eea5936d81d777','0d94286111fef7cfb5a18c92fb2e8cdde0b07a27f42575b9e2209591fab4e951'])
  assert.deepEqual(parse('n,amount\nA,2\nB,3'),[2,3])
  assert.equal(total('n,amount\nA,2\nB,3'),5)
  assert.deepEqual(parse('n,amount\nA,\nB,3'),[3],'空值应跳过，不应转为零')
  console.log('CSV 解析、汇总及空值通过')
}else{
  assert(files.length>0)
  for(const file of files){
    const record=JSON.parse(readFileSync(file,'utf8'))
    assert.equal(file,record.id+'.json')
    assert.equal(record.result,record.a+record.b)
  }
  console.log('已复核 '+files.length+' 份任务样本')
}
