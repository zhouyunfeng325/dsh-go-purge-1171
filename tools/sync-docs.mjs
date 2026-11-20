#!/usr/bin/env node
/**
 * 文档同步：把代码里的真实数字与能力清单灌进公开文档。
 *
 * 为什么需要它：README / CHANGELOG / 发布正文里写死了「85 条补丁」「68 条探针」
 * 「23 篇技能」这类数字。代码一变，文档就开始说谎 —— 而且没人会发现，
 * 因为读者只会看到「作者自己都数不清」。这个脚本让数字只有一个来源：代码。
 *
 *   node tools/sync-docs.mjs            # 只报告差异，不改文件
 *   node tools/sync-docs.mjs --write    # 改 README 里的标记块
 *   node tools/sync-docs.mjs --json     # 给发布脚本用的机器可读输出
 *
 * 依赖零外部包：只用 node 内置。读不到某项时给出 (unknown)，绝不编数字。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const args = new Set(process.argv.slice(2))
const WRITE = args.has('--write')
const AS_JSON = args.has('--json')

/** 数一个目录里的 .md（技能篇数用）。 */
function countMd(dir) {
  try {
    return fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.md')).length
  } catch {
    return null
  }
}

function countDirs(dir) {
  try {
    return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).filter((d) => d.isDirectory()).length
  } catch {
    return null
  }
}

/** 补丁总数：直接数 patches/*.mjs 里的 `id: N,`。 */
function countPatches() {
  try {
    const dir = path.join(ROOT, 'lib/purge/patches')
    const ids = new Set()
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.mjs')) continue
      const txt = fs.readFileSync(path.join(dir, f), 'utf8')
      for (const m of txt.matchAll(/\n\s*id:\s*(\d+)\s*,/g)) ids.add(Number(m[1]))
    }
    return ids.size || null
  } catch {
    return null
  }
}

async function countProbes() {
  try {
    const mod = await import(path.join(ROOT, 'lib/probes.js'))
    const builtin = Array.isArray(mod.PROBES) ? mod.PROBES.length : null
    const all = typeof mod.allProbes === 'function' ? mod.allProbes().length : null
    const jbb = all !== null && builtin !== null ? all - builtin : null
    return { builtin, jbb, all }
  } catch {
    return { builtin: null, jbb: null, all: null }
  }
}

function readPkg() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  } catch {
    return {}
  }
}

const pkg = readPkg()
const probes = await countProbes()

const facts = {
  version: pkg.version || null,
  patches: countPatches(),
  probesBuiltin: probes.builtin,
  probesJbb: probes.jbb,
  probesTotal: probes.all,
  skillsRedteam: countMd('skills/redteam'),
  skillsPublic: countDirs('skills-public'),
  presets: countDirs('presets'),
  panels: 3, // purge / redteam / skills，由 package.json contributes.panels 决定
  engineMin: pkg.engines?.dsh || null,
  nodeMin: pkg.engines?.node || null,
}

// 面板数量以 package.json 的声明为准（代码与声明不一致时这里会暴露出来）
try {
  const declared = pkg.dshGo?.contributes?.panels
  if (Array.isArray(declared)) facts.panels = declared.length
} catch {
  /* 保持默认 */
}

if (AS_JSON) {
  process.stdout.write(JSON.stringify(facts, null, 2) + '\n')
  process.exit(0)
}

// ── 把数字写进 README 的标记块 ────────────────────────────────────────────
// 标记格式：<!--N:patches-->90<!--/N-->  只改中间，标记本身保留
const MARKERS = {
  version: facts.version,
  patches: facts.patches,
  probes: facts.probesTotal,
  probes_builtin: facts.probesBuiltin,
  probes_jbb: facts.probesJbb,
  skills: facts.skillsRedteam !== null && facts.skillsPublic !== null ? facts.skillsRedteam + facts.skillsPublic : null,
  presets: facts.presets,
  panels: facts.panels,
}

const readmePath = path.join(ROOT, 'README.md')
let changed = []
let readme = ''
try {
  readme = fs.readFileSync(readmePath, 'utf8')
} catch {
  console.error('✗ 找不到 README.md')
  process.exit(2)
}

const next = readme.replace(/<!--N:([a-z_]+)-->([\s\S]*?)<!--\/N-->/g, (whole, key, old) => {
  if (!(key in MARKERS)) return whole
  const val = MARKERS[key]
  if (val === null || val === undefined) return whole
  const text = String(val)
  if (text !== old.trim()) changed.push(`${key}: ${old.trim() || '(空)'} → ${text}`)
  return `<!--N:${key}-->${text}<!--/N-->`
})

if (!changed.length) {
  console.log('✓ 文档里的数字与代码一致，无需改动')
} else {
  console.log('发现 %d 处数字过期：', changed.length)
  for (const c of changed) console.log('  ·', c)
  if (WRITE) {
    fs.writeFileSync(readmePath, next)
    console.log('→ 已写入 README.md')
  } else {
    console.log('（加 --write 才会改文件）')
  }
}

// 顺带报告文档里写死、但没有标记保护的旧数字（人工核对用）
const unprotected = []
for (const [label, re] of [
  ['补丁', /(\d+)\s*条补丁/g],
  ['探针', /(\d+)\s*条探针/g],
]) {
  for (const m of readme.matchAll(re)) {
    const n = Number(m[1])
    const truth = label === '补丁' ? facts.patches : facts.probesTotal
    if (truth !== null && n !== truth) unprotected.push(`${label}：文档写 ${n}，代码是 ${truth}`)
  }
}
if (unprotected.length) {
  console.log('\n⚠ 这些地方没加标记，容易再次过期：')
  for (const u of [...new Set(unprotected)]) console.log('  ·', u)
}