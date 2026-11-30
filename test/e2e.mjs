/**
 * 端到端自检：用假的 commands / llm / agent 跑完整流程，验证写回与缓存。
 * 运行：node test/e2e.mjs
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { run } from '../index.js'

const LF = String.fromCharCode(10)
const sandbox = join(tmpdir(), `cmdzh-e2e-${String(Date.now())}`)
const profile = join(sandbox, 'profile')
const home = join(sandbox, 'home')
const pkgDir = join(profile, 'node_modules', 'demo-plugin', 'lib')
mkdirSync(pkgDir, { recursive: true })
mkdirSync(home, { recursive: true })
process.env.DSH_PROFILE_DIR = profile
process.env.DSH_HOME = home

const en = 'Demo plugin: does a thing for this session.'
const zh = '示例插件：为本会话做一件事。'
const file = join(pkgDir, 'index.js')
writeFileSync(
  file,
  [
    'export function apply(ctx) {',
    "  ctx.get('commands').register({",
    "    name: 'demo',",
    `    description: '${en}',`,
    '  })',
    '}',
    '',
  ].join(LF),
)

let llmCalls = 0
const llm = {
  listProviders: () => [],
  async listModels() {
    return []
  },
  async *stream() {
    llmCalls += 1
    yield { type: 'text-delta', index: 0, text: `["${zh}"]` }
    yield { type: 'usage', usage: { totalTokens: 123 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

const ctx = {
  get(name) {
    if (name === 'commands') {
      return {
        list: () => [
          { name: 'demo', description: en },
          { name: 'zh-already', description: '已经是中文的说明。' },
          { name: 'compact', description: 'Compact the conversation.', definitionId: '@deepseek-ai/dsh-command-compact' },
        ],
      }
    }
    if (name === 'llm') return llm
    return undefined
  },
  logger: { warn() {} },
}

const agent = { model: { current: () => ({ provider: 'mock', model: 'mock-1' }) } }
const invocation = { agent, rawInput: '', signal: undefined }

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok  ${label}`)
    return
  }
  failures += 1
  console.log(`FAIL  ${label}${detail === undefined ? '' : LF + '      ' + detail}`)
}

console.log('第一次 apply（需要模型）')
const first = await run(ctx, invocation)
console.log(`  返回：${first.text.split(LF).join(' | ')}`)
check('成功', first.kind === 'success')
check('调用了模型一次', llmCalls === 1, `llmCalls=${String(llmCalls)}`)
check('文件已中文化', readFileSync(file, 'utf8').includes(`description: '${zh}'`))
check('报告写了写回', first.text.includes('已写回'))
check('内置命令被跳过', !first.text.includes('compact'))

console.log('第二次 apply（应命中缓存，0 token）')
const second = await run(ctx, { ...invocation, rawInput: '' })
check('模型未被再次调用', llmCalls === 1, `llmCalls=${String(llmCalls)}`)
check('仍报告写回', second.kind === 'success')

console.log('check 动作')
const checked = await run(ctx, { ...invocation, rawInput: 'check' })
check('check 返回成功', checked.kind === 'success')
check('check 提到缓存', checked.text.includes('缓存'))

console.log('list 动作')
const listed = await run(ctx, { ...invocation, rawInput: 'list' })
check('list 列出中文状态', listed.text.includes('[中文]'))
check('list 列出英文状态', listed.text.includes('[英文]'))

console.log('dry 动作')
const before = readFileSync(file, 'utf8')
const dryRun = await run(ctx, { ...invocation, rawInput: 'apply --dry' })
check('dry 成功', dryRun.kind === 'success')
check('dry 未改文件', readFileSync(file, 'utf8') === before)
check('dry 未调用模型', llmCalls === 1)

console.log('revert：模拟运行时已是中文')
const zhCtx = {
  ...ctx,
  get(name) {
    if (name === 'commands') return { list: () => [{ name: 'demo', description: zh }] }
    if (name === 'llm') return llm
    return undefined
  },
}
const reverted = await run(zhCtx, { ...invocation, rawInput: 'revert' })
check('revert 成功', reverted.kind === 'success')
check('文件还原成英文', readFileSync(file, 'utf8').includes(en))

console.log('cache --clear')
const cleared = await run(ctx, { ...invocation, rawInput: 'cache --clear' })
check('清空成功', cleared.kind === 'success' && cleared.text.includes('已清空'))
const cacheFile = join(home, 'command-desc-zh', 'cache.json')
check('缓存条目已清空', JSON.parse(readFileSync(cacheFile, 'utf8')).entries[en] === undefined)

rmSync(sandbox, { recursive: true, force: true })
console.log(failures === 0 ? LF + '全部通过。' : LF + `${String(failures)} 项失败。`)
process.exit(failures === 0 ? 0 : 1)
