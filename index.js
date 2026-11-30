/**
 * dsh-command-zh — 命令说明中文化
 *
 * 把已安装插件注册的斜杠命令英文说明翻译成中文，并写回提供该命令的插件文件，
 * 让 DSH 输入 / 的候选列表右侧显示中文。翻译由宿主自带的模型完成（批量调用），
 * 结果缓存在 ~/.dsh/command-desc-zh/cache.json；插件升级把文件覆盖回英文后，
 * 再运行一次即可零 token 恢复（缓存命中）。
 *
 * 命令：
 *   /cmd-zh            应用（默认）
 *   /cmd-zh check      只检查，不写文件
 *   /cmd-zh list       列出命令与当前状态
 *   /cmd-zh revert     从缓存把中文还原成英文
 *   /cmd-zh cache      查看缓存；加 --clear 清空
 * 任意动作可加 --dry 预览（不调用模型、不写文件）。
 *
 * 原理：命令面板对插件命令不做本地化，直接显示 commands.register 时传入的
 * description 字符串，所以只能改注册处的字面量；内置命令由语言包负责，这里跳过。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'

/** 反斜杠、换行、制表符：用码点构造，避免源码里出现转义序列。 */
const BACKSLASH = String.fromCharCode(92)
const LF = String.fromCharCode(10)
const TAB = String.fromCharCode(9)

const SKIP_DIRS = new Set(['node_modules', '.bin', '.cache', '.git', 'coverage', 'test', 'tests', '__tests__', 'docs'])
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_DEPTH = 9
const MAX_FILES_PER_TEXT = 3
const BATCH_SIZE = 20
const CALL_TIMEOUT_MS = 90_000

/** 内置命令由命令面板的本地化字典负责，改文件没有意义。 */
const BUILTIN_DEFINITION_IDS = new Set([
  '@deepseek-ai/dsh-command-goal',
  '@deepseek-ai/dsh-plan-mode',
  '@deepseek-ai/dsh-command-feedback',
  '@deepseek-ai/dsh-command-compact',
  '@deepseek-ai/dsh-permission-presets',
  '@deepseek-ai/dsh-session-log-export',
])

// ── 路径与缓存 ────────────────────────────────────────────────────────────────

function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

function stateDir() {
  return join(dshHome(), 'command-desc-zh')
}

function cachePath() {
  return join(stateDir(), 'cache.json')
}

function backupDir() {
  return join(stateDir(), 'backups')
}

function profileNodeModules() {
  const dir = process.env.DSH_PROFILE_DIR
  return dir === undefined ? undefined : join(dir, 'node_modules')
}

function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

function emptyCache() {
  return { version: 1, entries: {}, backups: {} }
}

function readCache() {
  const file = cachePath()
  if (!existsSync(file)) return emptyCache()
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return emptyCache()
    return {
      version: 1,
      entries: typeof parsed.entries === 'object' && parsed.entries !== null ? parsed.entries : {},
      backups: typeof parsed.backups === 'object' && parsed.backups !== null ? parsed.backups : {},
    }
  } catch {
    return emptyCache()
  }
}

function writeCache(cache) {
  ensureDir(stateDir())
  const file = cachePath()
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8')
  renameSync(tmp, file)
}

function stamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${String(d.getFullYear())}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function backup(file, cache) {
  ensureDir(backupDir())
  const id = createHash('sha1').update(file).digest('hex').slice(0, 12)
  const target = join(backupDir(), `${id}-${stamp()}.bak`)
  copyFileSync(file, target)
  cache.backups[file] = target
  return target
}

// ── 文本判断 ─────────────────────────────────────────────────────────────────

/** 含中日韩统一表意文字：这些说明已经是中文，跳过。 */
export function hasCJK(text) {
  if (typeof text !== 'string') return false
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if ((code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) {
      return true
    }
  }
  return false
}

function isPlainAscii(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x20 || code > 0x7e) return false
  }
  return true
}

export function isAsciiDescription(text) {
  return typeof text === 'string' && text.trim().length > 0 && !hasCJK(text) && isPlainAscii(text)
}

/** 同一字符串在源码里的几种字面量写法（原样、转义单引号、转义双引号）。 */
export function literalVariants(text) {
  const escapedBackslash = text.split(BACKSLASH).join(BACKSLASH + BACKSLASH)
  const set = new Set([
    text,
    text.split("'").join(BACKSLASH + "'"),
    text.split('"').join(BACKSLASH + '"'),
    escapedBackslash.split("'").join(BACKSLASH + "'"),
    escapedBackslash.split('"').join(BACKSLASH + '"'),
  ])
  return [...set].filter(variant => variant.length > 0)
}

/** 按出现处的引号风格转义译文。 */
function encodeForQuote(zh, quote) {
  let out = zh.split(BACKSLASH).join(BACKSLASH + BACKSLASH)
  if (quote === "'") out = out.split("'").join(BACKSLASH + "'")
  else if (quote === '"') out = out.split('"').join(BACKSLASH + '"')
  else if (quote === '`') out = out.split('`').join(BACKSLASH + '`').split('${').join(BACKSLASH + '${')
  return out
}

// ── 文件扫描与改写 ────────────────────────────────────────────────────────────

function isScriptFile(name) {
  const lower = name.toLowerCase()
  return lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')
}

function walkJs(dir, out, depth) {
  if (depth > MAX_DEPTH) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walkJs(path, out, depth + 1)
      continue
    }
    if (!entry.isFile()) continue
    if (!isScriptFile(entry.name)) continue
    out.push(path)
  }
}

/**
 * 在 root 下找出含这些英文说明的文件（同一文案最多取 MAX_FILES_PER_TEXT 个）。
 * @returns Map<英文, 文件路径[]>
 */
export function indexDescriptions(root, wanted) {
  const hits = new Map()
  for (const text of wanted) hits.set(text, [])
  if (root === undefined || !existsSync(root) || wanted.length === 0) return hits
  const files = []
  walkJs(root, files, 0)
  const pending = new Set(wanted)
  /** 每个文案可能以原样或转义形式出现，前缀预筛也要覆盖这些变体。 */
  const prefixes = new Map(
    [...wanted].map(text => [
      text,
      literalVariants(text)
        .filter(variant => variant.length >= 8)
        .map(variant => Buffer.from(variant.slice(0, 24), 'utf8')),
    ]),
  )
  for (const file of files) {
    if (pending.size === 0) break
    let size
    try {
      size = statSync(file).size
    } catch {
      continue
    }
    if (size === 0 || size > MAX_FILE_BYTES) continue
    let buf
    try {
      buf = readFileSync(file)
    } catch {
      continue
    }
    for (const text of [...pending]) {
      if (!(prefixes.get(text) ?? []).some(prefix => buf.includes(prefix))) continue
      if (!literalVariants(text).some(variant => buf.includes(Buffer.from(variant, 'utf8')))) continue
      const list = hits.get(text)
      list.push(file)
      if (list.length >= MAX_FILES_PER_TEXT) pending.delete(text)
    }
  }
  return hits
}

/**
 * 把文件里的英文说明替换成中文。
 * 只在 description 附近（前 400 字符）接受命中，避免误改无关字符串。
 * @returns 'patched' | 'missing' | 'ambiguous'
 */
export function replaceInFile(file, en, zh) {
  let content
  try {
    content = readFileSync(file, 'utf8')
  } catch {
    return 'missing'
  }
  const candidates = []
  for (const variant of literalVariants(en)) {
    let from = 0
    for (;;) {
      const at = content.indexOf(variant, from)
      if (at === -1) break
      candidates.push({ at, variant })
      from = at + variant.length
    }
  }
  if (candidates.length === 0) return 'missing'
  const near = candidates.filter(({ at }) => content.slice(Math.max(0, at - 400), at).includes('description'))
  if (near.length === 0) return 'ambiguous'
  const chosen = near[near.length - 1]
  const before = content[chosen.at - 1]
  const after = content[chosen.at + chosen.variant.length]
  const quote = before === after && (before === "'" || before === '"' || before === '`') ? before : ''
  const replacement = encodeForQuote(zh, quote)
  content = `${content.slice(0, chosen.at)}${replacement}${content.slice(chosen.at + chosen.variant.length)}`
  writeFileSync(file, content, 'utf8')
  return 'patched'
}

// ── 模型调用 ─────────────────────────────────────────────────────────────────

function routeOf(agent) {
  try {
    const current = agent?.model?.current?.()
    if (typeof current?.provider === 'string' && typeof current?.model === 'string' && current.model.length > 0) {
      return { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort }
    }
  } catch {
    /* 模型选择不可读时走下面的兜底 */
  }
  return undefined
}

async function fallbackRoute(llm) {
  if (llm === undefined) return undefined
  try {
    for (const provider of llm.listProviders()) {
      const models = await llm.listModels(provider.id)
      const first = models?.[0]
      if (first?.id !== undefined) return { provider: provider.id, model: first.id }
    }
  } catch {
    /* 没有可用目录则放弃 */
  }
  return undefined
}

async function collectStream(stream) {
  const parts = []
  let usage
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta') parts.push(chunk.text)
    else if (chunk?.type === 'usage') usage = chunk.usage
    else if (chunk?.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
      throw new Error(`模型调用失败：${chunk.reason?.failure?.message ?? chunk.reason.kind}`)
    }
  }
  return { text: parts.join(''), usage }
}

function buildPrompt(texts) {
  return [
    '你是 DeepSeek Harness 的中文本地化译者。把下面每条斜杠命令的英文说明翻成简体中文。',
    '规则：',
    '1. 只输出一个 JSON 字符串数组，元素个数与输入条数相同、顺序一致，不要代码块、不要解释。',
    '2. 命令名、产品名（如 Magic Context、DSH）、参数名、代码标识符（如 ctx_reduce）原样保留。',
    '3. 保持原文的信息量和语气；不加寒暄，不加 Markdown。',
    '4. 括号、破折号等按中文习惯表达，不要逐词硬译。',
    '',
    '原文：',
    ...texts.map((text, index) => `${String(index + 1)}. ${text}`),
  ].join(LF)
}

/** 去掉 "1. " / "2、" / "3) " 这类行号前缀。 */
function stripNumberPrefix(line) {
  let index = 0
  while (index < line.length && (line[index] === ' ' || line[index] === TAB)) index += 1
  let digits = index
  while (digits < line.length && line[digits] >= '0' && line[digits] <= '9') digits += 1
  if (digits === index) return line
  const marker = line[digits]
  if (marker !== '.' && marker !== '、' && marker !== ')') return line
  let rest = digits + 1
  while (rest < line.length && (line[rest] === ' ' || line[rest] === TAB)) rest += 1
  return line.slice(rest)
}

export function parseTranslation(raw, count) {
  const text = raw.trim()
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1))
      if (Array.isArray(parsed) && parsed.length === count && parsed.every(item => typeof item === 'string')) {
        return parsed
      }
    } catch {
      /* 落到逐行解析 */
    }
  }
  const lines = text
    .split(LF)
    .map(line => stripNumberPrefix(line).trim())
    .filter(line => line.length > 0)
  if (lines.length === count) return lines
  throw new Error('模型返回的不是可解析的 JSON 数组')
}

async function translateBatch(llm, route, texts, signal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS)
  const abort = () => controller.abort()
  signal?.addEventListener?.('abort', abort)
  try {
    const messages = [{ role: 'user', content: [{ type: 'text', text: buildPrompt(texts) }] }]
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined || route.reasoningEffort === '' ? {} : { reasoningEffort: route.reasoningEffort }),
      messages,
      maxTokens: 240 + texts.length * 120,
      signal: controller.signal,
    })
    const { text, usage } = await collectStream(stream)
    return { translations: parseTranslation(text, texts.length), usage }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', abort)
  }
}

// ── 主流程 ───────────────────────────────────────────────────────────────────

export function parseAction(rawInput) {
  const tokens = (rawInput ?? '').trim().split(' ').filter(token => token.length > 0)
  return {
    verb: tokens.find(token => !token.startsWith('-')) ?? 'apply',
    dry: tokens.includes('--dry'),
    clear: tokens.includes('--clear'),
  }
}

function renderList(rows) {
  return rows.map(row => {
    const state = hasCJK(row.description) ? '中文' : '英文'
    return `  /${row.name}  [${state}]  ${row.description}`
  })
}

export async function run(ctx, invocation) {
  const { verb, dry, clear } = parseAction(invocation.rawInput)
  const commands = ctx.get('commands')
  if (commands === undefined) return { kind: 'error', text: '命令服务未挂载，无法读取命令列表。' }

  const agent = invocation.agent
  let descriptors
  try {
    descriptors = commands.list(agent)
  } catch (error) {
    return { kind: 'error', text: `读取命令列表失败：${error instanceof Error ? error.message : String(error)}` }
  }

  const rows = descriptors
    .filter(row => !BUILTIN_DEFINITION_IDS.has(row.definitionId ?? ''))
    .map(row => ({ name: row.name, description: row.description ?? '' }))
  const pending = rows.filter(row => isAsciiDescription(row.description))
  const already = rows.filter(row => hasCJK(row.description))
  const builtinCount = descriptors.length - rows.length

  if (verb === 'list') {
    const lines = ['命令说明状态：', ...renderList(rows)]
    lines.push(
      '',
      `合计 ${String(rows.length)} 条插件命令：中文 ${String(already.length)} 条，英文 ${String(pending.length)} 条。`,
    )
    if (builtinCount > 0) lines.push(`另有 ${String(builtinCount)} 条内置命令由语言包负责，未计入。`)
    return { kind: 'success', text: lines.join(LF) }
  }

  if (verb === 'cache') {
    const cache = readCache()
    const count = Object.keys(cache.entries).length
    if (clear) {
      if (dry) return { kind: 'success', text: `预览：将清空 ${String(count)} 条缓存译文。` }
      writeCache(emptyCache())
      return { kind: 'success', text: `已清空翻译缓存（${String(count)} 条）。下次运行会重新调用模型。` }
    }
    return {
      kind: 'success',
      text: `缓存文件：${cachePath()}${LF}已缓存 ${String(count)} 条译文${LF}备份目录：${backupDir()}`,
    }
  }

  if (verb === 'revert') {
    const cache = readCache()
    const zhRows = rows.filter(row => hasCJK(row.description))
    const restorable = zhRows.filter(row => Object.values(cache.entries).includes(row.description))
    if (restorable.length === 0) {
      return { kind: 'success', text: '没有可还原的条目（缓存里没有与当前中文说明匹配的原文）。' }
    }
    if (dry) return { kind: 'success', text: `预览：将把 ${String(restorable.length)} 条说明还原成英文。` }
    const root = profileNodeModules()
    if (root === undefined) return { kind: 'error', text: '没有 DSH_PROFILE_DIR，无法定位插件文件。' }
    const hits = indexDescriptions(root, restorable.map(row => row.description))
    const written = []
    for (const row of restorable) {
      const en = Object.keys(cache.entries).find(key => cache.entries[key] === row.description)
      if (en === undefined) continue
      for (const file of hits.get(row.description) ?? []) {
        if (replaceInFile(file, row.description, en) === 'patched') written.push(file)
      }
    }
    return {
      kind: 'success',
      text:
        written.length === 0
          ? '没有写回任何文件：这些中文说明可能不是本插件写入的。'
          : [`已还原 ${String(written.length)} 处英文说明：`, ...[...new Set(written)].map(file => `  ${file}`), '', '重启 DSH（或按 unlag 刷新按钮）后生效。'].join(LF),
    }
  }

  if (verb !== 'apply' && verb !== 'check') {
    return { kind: 'error', text: `未知动作「${verb}」。可用：apply | check | list | revert | cache。` }
  }

  if (pending.length === 0) {
    return { kind: 'success', text: `全部 ${String(rows.length)} 条插件命令说明已是中文，无需处理。` }
  }

  const cache = readCache()
  const cached = pending.filter(row => typeof cache.entries[row.description] === 'string')
  const fresh = pending.filter(row => typeof cache.entries[row.description] !== 'string')

  if (verb === 'check') {
    const lines = [`检查完成：${String(already.length)} 条中文，${String(pending.length)} 条英文。`]
    lines.push(`其中 ${String(cached.length)} 条有缓存译文（写回 0 token），${String(fresh.length)} 条需要模型翻译。`)
    if (fresh.length > 0) lines.push(...renderList(fresh.slice(0, 20)))
    return { kind: 'success', text: lines.join(LF) }
  }

  if (dry) {
    return {
      kind: 'success',
      text: [
        `预览：处理 ${String(pending.length)} 条（缓存命中 ${String(cached.length)}，需翻译 ${String(fresh.length)}）。`,
        '--dry 不调用模型、不写文件。',
        ...renderList(pending.slice(0, 20)),
      ].join(LF),
    }
  }

  // 需要新译文的先问模型
  let spent
  if (fresh.length > 0) {
    const llm = ctx.get('llm')
    if (llm === undefined) return { kind: 'error', text: 'llm 服务未挂载，无法调用模型。' }
    const route = routeOf(agent) ?? (await fallbackRoute(llm))
    if (route === undefined) return { kind: 'error', text: '找不到可用的模型路由：先在本会话选择一个模型，再重试。' }
    for (let offset = 0; offset < fresh.length; offset += BATCH_SIZE) {
      const slice = fresh.slice(offset, offset + BATCH_SIZE)
      let result
      try {
        result = await translateBatch(llm, route, slice.map(row => row.description), invocation.signal)
      } catch (error) {
        return { kind: 'error', text: `翻译失败：${error instanceof Error ? error.message : String(error)}` }
      }
      slice.forEach((row, index) => {
        cache.entries[row.description] = result.translations[index]
      })
      if (result.usage?.totalTokens !== undefined) spent = (spent ?? 0) + Number(result.usage.totalTokens)
      writeCache(cache)
    }
  }

  // 定位源文件并写回
  const root = profileNodeModules()
  if (root === undefined) return { kind: 'error', text: '没有 DSH_PROFILE_DIR，无法定位插件文件。' }
  const hits = indexDescriptions(root, pending.map(row => row.description))
  const written = []
  const missed = []
  let current = 0
  for (const row of pending) {
    const files = hits.get(row.description) ?? []
    const zh = cache.entries[row.description]
    if (files.length === 0) {
      missed.push(row)
      continue
    }
    // 未重启前再次运行：文件里已经是这条中文，说明早已改好，不算失败。
    if (files.every(candidate => readFileSync(candidate, 'utf8').includes(zh))) {
      current += 1
      continue
    }
    let ok = false
    for (const file of files) {
      try {
        backup(file, cache)
      } catch {
        /* 备份失败不阻断写回 */
      }
      if (replaceInFile(file, row.description, zh) === 'patched') {
        ok = true
        written.push(file)
      }
    }
    if (!ok) missed.push(row)
  }
  try {
    writeCache(cache)
  } catch {
    /* 缓存写入失败不影响本次结果 */
  }

  const lines = [
    `命令说明中文化：处理 ${String(pending.length)} 条（缓存命中 ${String(cached.length)}，本次翻译 ${String(fresh.length)}${spent === undefined ? '' : `，约 ${String(spent)} tokens`}）。`,
  ]
  if (written.length > 0) {
    const unique = [...new Set(written)]
    lines.push('已写回：', ...unique.slice(0, 20).map(file => `  ${file}`))
    if (unique.length > 20) lines.push(`  …其余 ${String(unique.length - 20)} 个文件`)
    lines.push('', '重启 DSH（或按 unlag 刷新按钮）后，输入 / 的列表显示中文。')
  }
  if (current > 0 && written.length === 0) {
    lines.push('文件里已经是中文，没有重复改动。重启 DSH（或按 unlag 刷新按钮）后生效。')
  }
  if (missed.length > 0) {
    lines.push('', `未能定位源文件 ${String(missed.length)} 条（包体可能是打包/压缩产物，或描述在别的形式里）：`)
    lines.push(...missed.slice(0, 20).map(row => `  /${row.name}  ${row.description}`))
  }
  return { kind: 'success', text: lines.join(LF) }
}

// ── 插件入口 ─────────────────────────────────────────────────────────────────

export function apply(ctx, config = {}) {
  const commandName =
    typeof config.commandName === 'string' && config.commandName.length > 0 ? config.commandName : 'cmd-zh'
  ctx.inject(['commands'], scope => {
    const commands = scope.commands ?? ctx.get('commands')
    if (commands === undefined) {
      ctx.logger?.warn?.('dsh-command-zh: commands 服务未挂载，命令不可用')
      return
    }
    let dispose
    try {
      dispose = commands.register({
        name: commandName,
        description:
          '命令说明中文化：用 DSH 自带模型把斜杠命令的英文简介翻成中文并写回插件（apply / check / list / revert / cache）。',
        input: { hint: 'apply | check | list | revert | cache [--clear] [--dry]' },
        handler: invocation => run(ctx, invocation),
      })
    } catch (error) {
      ctx.logger?.warn?.(`dsh-command-zh: 命令注册失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    return () => dispose()
  })
}

export const name = 'dsh-command-zh'
