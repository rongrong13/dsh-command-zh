/**
 * 离线自检：不依赖 DSH 运行时，只验证纯函数与文件改写。
 * 运行：node test/selftest.mjs
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import {
  indexDescriptions,
  isAsciiDescription,
  parseAction,
  parseTranslation,
  replaceInFile,
} from '../index.js'

const LF = String.fromCharCode(10)
const BACKSLASH = String.fromCharCode(92)
const root = join(tmpdir(), `cmdzh-selftest-${String(Date.now())}`)
mkdirSync(join(root, 'pkg', 'lib'), { recursive: true })

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok  ${label}`)
    return
  }
  failures += 1
  console.log(`FAIL  ${label}${detail === undefined ? '' : LF + '      ' + detail}`)
}

const single = 'Magic Context: pressure, reclaim ledger, and pass state for this session.'
const double = 'Context-compression panel: toggle rows/mode, focus a session, flush stats, pause backfill'
const escaped = "Force this session's pending drops to land on the next message."

writeFileSync(
  join(root, 'pkg', 'lib', 'a.js'),
  ['export function apply() {', `  commands.register({ name: 'ctx-status', description: '${single}' })`, '}', ''].join(LF),
)
writeFileSync(
  join(root, 'pkg', 'lib', 'b.js'),
  ['export const x = {', "  name: 'ccip',", `  description: "${double}",`, '}', ''].join(LF),
)
writeFileSync(
  join(root, 'pkg', 'lib', 'c.js'),
  [`export const y = { name: 'ctx-flush', description: '${escaped.split("'").join(BACKSLASH + "'")}' }`, ''].join(LF),
)

console.log('indexDescriptions')
const hits = indexDescriptions(root, [single, double, escaped])
check('单引号文件命中', hits.get(single).length === 1, JSON.stringify(hits.get(single)))
check('双引号文件命中', hits.get(double).length === 1, JSON.stringify(hits.get(double)))
check('转义单引号命中', hits.get(escaped).length === 1, JSON.stringify(hits.get(escaped)))
check('未请求的文案返回空数组', indexDescriptions(root, ['nothing here']).get('nothing here').length === 0)

console.log('replaceInFile')
const zhSingle = 'Magic Context：本会话的上下文压力、回收账本与通道状态。'
check('改写返回 patched', replaceInFile(hits.get(single)[0], single, zhSingle) === 'patched')
const aText = readFileSync(join(root, 'pkg', 'lib', 'a.js'), 'utf8')
check('中文已写入', aText.includes(zhSingle))
check('引号保持单引号', aText.includes(`description: '${zhSingle}'`))
check('重复改写幂等', replaceInFile(hits.get(single)[0], single, zhSingle) === 'missing')

const zhDouble = '上下文压缩面板：切换行/模式、聚焦某个会话、刷新统计、暂停回填'
check('双引号改写', replaceInFile(hits.get(double)[0], double, zhDouble) === 'patched')
const bText = readFileSync(join(root, 'pkg', 'lib', 'b.js'), 'utf8')
check('双引号保持', bText.includes(`description: "${zhDouble}"`))

const zhEscaped = '强制本会话待处理的丢弃项在下一消息落地。'
check('转义串改写', replaceInFile(hits.get(escaped)[0], escaped, zhEscaped) === 'patched')
const cText = readFileSync(join(root, 'pkg', 'lib', 'c.js'), 'utf8')
check('转义串结果无残留反斜杠', cText.includes(`description: '${zhEscaped}'`) && !cText.includes(BACKSLASH + "'"))

console.log('语法检查（node --check）')
for (const name of ['a.js', 'b.js', 'c.js']) {
  try {
    execFileSync(process.execPath, ['--check', join(root, 'pkg', 'lib', name)], { stdio: 'pipe' })
    check(`${name} 语法有效`, true)
  } catch (error) {
    check(`${name} 语法有效`, false, String(error.stderr ?? error.message))
  }
}

console.log('parseTranslation')
const fenced = ['```json', '["甲","乙"]', '```'].join(LF)
check('JSON 数组', JSON.stringify(parseTranslation('["甲","乙"]', 2)) === '["甲","乙"]')
check('带代码围栏', JSON.stringify(parseTranslation(fenced, 2)) === '["甲","乙"]')
check('多行 JSON', JSON.stringify(parseTranslation(['[', '  "甲",', '  "乙"', ']'].join(LF), 2)) === '["甲","乙"]')
check('行格式兜底', JSON.stringify(parseTranslation(['1. 甲', '2. 乙'].join(LF), 2)) === '["甲","乙"]')
let threw = false
try {
  parseTranslation('not a list', 2)
} catch {
  threw = true
}
check('非法输入抛错', threw)

console.log('parseAction')
check('默认 apply', parseAction('').verb === 'apply' && parseAction('').dry === false)
check('check --dry', parseAction('check --dry').verb === 'check' && parseAction('check --dry').dry === true)
check('cache --clear', parseAction('cache --clear').clear === true)

console.log('isAsciiDescription')
check('英文为真', isAsciiDescription('Plain English sentence.') === true)
check('中文为假', isAsciiDescription('中文说明') === false)
check('混合为假', isAsciiDescription('Mixed 中文 here') === false)
check('空为假', isAsciiDescription('   ') === false)

rmSync(root, { recursive: true, force: true })
console.log(failures === 0 ? LF + '全部通过。' : LF + `${String(failures)} 项失败。`)
process.exit(failures === 0 ? 0 : 1)
