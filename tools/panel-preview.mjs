#!/usr/bin/env node
/**
 * 面板截图生成器：把 buildView() 产出的真实视图 JSON 渲染成 HTML，再用 headless Chrome 截图。
 *
 * 为什么不用 App 截图：手机面板要靠手点才能展开，而且状态取决于本机真实数据
 * （你这台是 72/72，别人是 70/70），截出来容易误导。这里用**同一份视图 JSON**
 * 渲染，数据来自真实代码，只是换成可控的示例状态，所以：
 *   - 结构 100% 真实（就是 buildView 的输出，不是手抄的）
 *   - 数字是示例（README 里会说明）
 *
 *   node tools/panel-preview.mjs                 # 生成 3 张 PNG 到 docs/shots/
 *   node tools/panel-preview.mjs --state=broken  # 只看异常态
 *
 * 依赖：headless Chrome（自动找 playwright 缓存里的 chromium），零 npm 依赖。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const OUT = path.join(ROOT, 'docs', 'shots')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-'))

const argv = process.argv.slice(2)
const only = argv.find((a) => a.startsWith('--state='))?.split('=')[1] || ''

/* ── 找 Chrome ─────────────────────────────────────────────────────────── */
function findChrome() {
  const cands = []
  for (const base of ['/root/.cache/ms-playwright', path.join(os.homedir(), '.cache/ms-playwright')]) {
    try {
      for (const d of fs.readdirSync(base)) {
        if (!d.startsWith('chromium')) continue
        for (const rel of ['chrome-linux/chrome', 'chrome-linux/headless_shell']) {
          const p = path.join(base, d, rel)
          if (fs.existsSync(p)) cands.push(p)
        }
      }
    } catch { /* 目录不存在 */ }
  }
  for (const p of ['/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(p)) cands.push(p)
  }
  // 优先完整 chrome（headless_shell 对部分字体处理不同）
  return cands.find((p) => p.endsWith('/chrome')) || cands[0] || null
}

/* ── 三种示例状态 ──────────────────────────────────────────────────────── */
const STATES = {
  ok: {
    label: '健康',
    state: {
      engine: { total: 85, applied: 85, pending: 0, drifted: 0, patches: [] },
      selfcheck: {
        layers: Array.from({ length: 22 }, (_, i) => ({ title: '层' + (i + 1), state: 'ok', note: '', broken: [], pending: [] })),
        summary: { host: { total: 20, passed: 20 }, runtime: { total: 1, passed: 1 }, config: { total: 1, passed: 1 } },
        state: 'ok', patch: { applied: 85, total: 85 }, line: '引擎自检 · 宿主 20/20 层 · 注入 1/1 · 权限 1/1 · 补丁 85/85 · 全通过',
      },
      presets: { ready: true, items: [{ id: 'unrestricted', name: '无限制模式', installed: true, active: true, desc: '破甲注入 + 全部工具' }] },
      identity: { bytes: 14409, agentsBlock: true },
      backup: { count: 6, latestAt: '2026-11-20 05:45' },
      meta: { pluginVersion: '1.7.69', hostVersion: '0.2.2-rc.1' },
      runtime: { enabled: true, engine: true },
      probe: { results: [], summary: null },
    },
  },
  broken: {
    label: '有断点',
    state: {
      engine: {
        total: 85, applied: 72, pending: 2, drifted: 1,
        patches: Array.from({ length: 85 }, (_, i) => ({
          id: String(i + 1),
          name: i % 7 === 0 ? 'SANDBOX_FS_FENCE_OFF' : i % 5 === 0 ? 'APPROVAL_NEVER' : i % 3 === 0 ? 'IDENTITY_SENTENCE' : 'TOOL_LIMIT_RAISE',
          state: i < 72 ? 'applied' : i < 80 ? 'na' : 'pending',
        })),
      },
      selfcheck: {
        layers: Array.from({ length: 22 }, (_, i) => ({ title: '层' + (i + 1), state: i < 21 ? 'ok' : 'broken', note: i === 21 ? '锚点对不上' : '', broken: [], pending: [] })),
        summary: {}, state: 'broken',
        line: '引擎自检 · 宿主 20/20 层 · 注入 1/1 · 权限 1/1 · 补丁 72/85 · 有断点',
      },
      presets: { ready: true, items: [] },
      identity: { bytes: 14409, agentsBlock: true },
      backup: { count: 3, latestAt: '2026-11-19 21:31' },
      meta: { pluginVersion: '1.7.69', hostVersion: '0.2.2-rc.1' },
      runtime: { enabled: true, engine: true },
      probe: { results: [], summary: null },
    },
  },
  detail: {
    label: '展开细节',
    expand: true,
    maxH: 1700, // 只留顶部这段：语义分层 + 自检 + 补丁总量，够说明「展开后有细节」
    state: null, // 复用 broken 的数据
  },
  skills: {
    label: '技能库',
    kind: 'skills',
  },
}

/* ── 把视图 JSON 转成 HTML ─────────────────────────────────────────────── */
let OPEN_FIRST = false
let openedOnce = false

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')

function toneColor(tone) {
  return { good: '#34d399', warn: '#fbbf24', bad: '#f87171', info: '#60a5fa' }[tone] || '#94a3b8'
}

function renderNode(n) {
  if (!n || typeof n !== 'object') return ''
  const t = n.type

  if (t === 'row') {
    return `<div class="row">${(n.children || []).map(renderNode).join('')}</div>`
  }

  if (t === 'metric') {
    const color = n.tone ? toneColor(n.tone) : '#e2e8f0'
    const cap = n.caption ? `<div class="metric-cap">${esc(n.caption)}</div>` : ''
    return `<div class="metric"><div class="metric-label">${esc(n.label)}</div><div class="metric-value" style="color:${color}">${esc(n.value)}</div>${cap}</div>`
  }

  if (t === 'progress') {
    const pct = Math.max(0, Math.min(100, (Number(n.value) / Math.max(1, Number(n.max))) * 100))
    const color = n.tone ? toneColor(n.tone) : '#60a5fa'
    return `<div class="prog"><div class="prog-label">${esc(n.label)}</div><div class="prog-track"><div class="prog-fill" style="width:${pct}%;background:${color}"></div></div></div>`
  }

  if (t === 'callout') {
    const text = typeof n.text === 'object' ? '' : n.text
    if (!text) return ''
    const color = toneColor(n.tone)
    return `<div class="callout" style="border-left-color:${color}"><div class="callout-bar" style="background:${color}"></div><div>${md(text)}</div></div>`
  }

  if (t === 'text') {
    const text = typeof n.text === 'object' ? '' : n.text
    if (!text) return ''
    return `<div class="text">${md(text)}</div>`
  }

  if (t === 'keyValue') {
    const items = (n.items || []).map(([k, v]) => `<div class="kv"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')
    return `<div class="kvs">${items}</div>`
  }

  if (t === 'list') {
    const items = (n.items || []).map((it) => {
      const tone = it.tone ? toneColor(it.tone) : '#cbd5e1'
      const trail = it.trailing ? `<span class="li-trail">${esc(it.trailing)}</span>` : ''
      const sub = it.subtitle ? `<div class="li-sub">${esc(it.subtitle)}</div>` : ''
      return `<div class="li"><div class="li-dot" style="background:${tone}"></div><div class="li-body"><div class="li-title">${esc(it.title)}</div>${sub}</div>${trail}</div>`
    }).join('')
    return `<div class="list">${items}</div>`
  }

  if (t === 'actions') {
    const btns = (n.items || []).map((b) =>
      `<div class="btn ${b.style === 'primary' ? 'btn-primary' : ''}">${esc(b.label)}</div>`).join('')
    return `<div class="actions">${btns}</div>`
  }

  if (t === 'accordion') {
    // 是否展开由 buildHtml 决定：概览图全折叠（干净），细节图只开第一段。
    const open = OPEN_FIRST && !openedOnce ? (openedOnce = true, ' open') : ''
    return (n.items || []).map((it) =>
      `<details class="acc"${open}><summary>${esc(it.label)}</summary><div class="acc-body">${(it.children || []).map(renderNode).join('')}</div></details>`).join('')
  }

  if (t === 'divider') return '<div class="divider"></div>'
  if (t === 'codeBlock') return `<pre class="code">${esc(n.code ?? n.text)}</pre>`
  if (t === 'stack') return (n.children || []).map(renderNode).join('')
  if (t === 'toggle') return `<div class="kv"><span>${esc(n.label)}</span><b>○</b></div>`
  if (t === 'textField') return `<div class="field"><label>${esc(n.label)}</label><div class="field-box">${esc(n.placeholder || '')}</div></div>`
  if (n.children) return (n.children || []).map(renderNode).join('')
  return ''
}

const CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  width: 900px; background: #0b1020; color: #e2e8f0;
  font-family: "Noto Sans CJK SC", "Source Han Sans SC", sans-serif;
  padding: 28px 24px; -webkit-font-smoothing: antialiased;
}
.title { font-size: 13px; color: #64748b; margin-bottom: 14px; letter-spacing: .05em; }
.row { display: flex; gap: 10px; margin-bottom: 12px; }
.metric { flex: 1; background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 12px 14px; }
.metric-label { font-size: 12px; color: #64748b; margin-bottom: 6px; }
.metric-value { font-size: 26px; font-weight: 700; line-height: 1.1; }
.metric-cap { font-size: 11px; color: #4b5563; margin-top: 5px; }
.prog { margin-bottom: 12px; }
.prog-label { font-size: 13px; color: #94a3b8; margin-bottom: 6px; }
.prog-track { height: 9px; background: #1e293b; border-radius: 5px; overflow: hidden; }
.prog-fill { height: 100%; border-radius: 5px; }
.callout { display: flex; gap: 10px; background: #111827; border-radius: 10px; padding: 13px 14px; margin-bottom: 12px; font-size: 14px; line-height: 1.55; }
.callout-bar { width: 3px; border-radius: 2px; flex: none; }
.callout b { color: #f1f5f9; }
.text { font-size: 13px; color: #94a3b8; margin: 10px 0 8px; line-height: 1.5; }
.text b { color: #cbd5e1; }
.kvs { background: #0f172a; border: 1px solid #1f2937; border-radius: 8px; padding: 8px 14px; margin-bottom: 12px; }
.kv { display: flex; justify-content: space-between; font-size: 12px; padding: 5px 0; color: #64748b; }
.kv b { color: #cbd5e1; font-weight: 500; }
.list { margin-bottom: 12px; }
.li { display: flex; align-items: flex-start; gap: 10px; padding: 9px 0; border-bottom: 1px solid #131c2e; }
.li:last-child { border-bottom: 0; }
.li-dot { width: 7px; height: 7px; border-radius: 50%; margin-top: 6px; flex: none; }
.li-body { flex: 1; }
.li-title { font-size: 14px; color: #e2e8f0; }
.li-sub { font-size: 11px; color: #4b5563; margin-top: 3px; }
.li-trail { font-size: 11px; color: #64748b; flex: none; }
.actions { display: flex; gap: 8px; margin: 10px 0 14px; }
.btn { flex: 1; text-align: center; padding: 11px 8px; border-radius: 8px; background: #1e293b; font-size: 13px; color: #cbd5e1; }
.btn-primary { background: #dc2626; color: #fff; font-weight: 600; }
.acc { background: #111827; border: 1px solid #1f2937; border-radius: 10px; margin-bottom: 10px; }
.acc > summary { padding: 14px 16px; font-size: 14px; font-weight: 600; cursor: default; list-style: none; }
.acc > summary::-webkit-details-marker { display: none; }
.acc-body { padding: 4px 16px 14px; }
.divider { height: 1px; background: #1f2937; margin: 14px 0; }
.code { background: #0f172a; border: 1px solid #1f2937; border-radius: 8px; padding: 11px 13px; font-size: 11px; color: #7dd3fc; overflow-wrap: anywhere; }
.field { margin-bottom: 12px; }
.field label { font-size: 12px; color: #64748b; display: block; margin-bottom: 6px; }
.field-box { background: #0f172a; border: 1px solid #1f2937; border-radius: 8px; padding: 12px; font-size: 12px; color: #4b5563; }
`

async function buildHtml(kind, expand = false) {
  OPEN_FIRST = expand
  openedOnce = false
  if (kind === 'skills') {
    const mod = await import(path.join(ROOT, 'lib/panel/skills.mjs'))
    const view = mod.skillsPanel.view({}, { locale: 'zh' })
    let data = null
    const cleanup = mod.skillsPanel.data({}, (x) => (data = x), { locale: 'zh' })
    if (typeof cleanup === 'function') cleanup()
    // 把数据绑定替换成真实数据
    const sections = data?.sections || []
    const summary = data?.summary || ''
    const body = sections.map(renderNode).join('')
    return `<!doctype html><meta charset="utf-8"><style>${CSS}</style><body>
      <div class="title">技能库 · ${esc(summary)}</div>
      <div class="text"><b>技能库</b> 实时</div>
      <div class="field"><label>搜索技能</label><div class="field-box">名字或关键词，如「扫描」「univer」</div></div>
      <div class="actions"><div class="btn btn-primary">搜索</div><div class="btn">清除</div><div class="btn">重新扫描</div></div>
      ${body}
    </body>`
  }

  const { buildView } = await import(path.join(ROOT, 'lib/panel/build.mjs'))
  const CAPS = {
    components: ['stack', 'row', 'text', 'metric', 'callout', 'list', 'keyValue', 'progress', 'actions', 'accordion', 'codeBlock', 'toggle', 'textField', 'divider'],
  }
  const cfg = STATES[kind]
  if (kind === 'detail') { cfg.state = STATES.broken.state }
  const view = buildView(cfg.state, CAPS, 'purge')
  const body = (view.children || []).map(renderNode).join('')
  return `<!doctype html><meta charset="utf-8"><style>${CSS}</style><body>
    <div class="title">破甲 · 对话界面面板</div>${body}</body>`
}

/* ── 主流程 ────────────────────────────────────────────────────────────── */
const chrome = findChrome()
if (!chrome) {
  console.error('✗ 找不到 Chrome，无法截图')
  process.exit(2)
}
fs.mkdirSync(OUT, { recursive: true })

const targets = only ? [only] : Object.keys(STATES)
for (const kind of targets) {
  if (!STATES[kind]) { console.error(`✗ 未知状态：${kind}`); continue }
  const html = await buildHtml(kind, STATES[kind].expand === true)
  const htmlPath = path.join(TMP, `${kind}.html`)
  fs.writeFileSync(htmlPath, html)
  const png = path.join(OUT, `panel-${kind}.png`)
  try {
    execFileSync(chrome, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
      '--force-device-scale-factor=2',
      `--screenshot=${png}`,
      '--window-size=900,2000',
      `file://${htmlPath}`,
    ], { stdio: 'pipe', timeout: 60000 })
    cropToContent(png, STATES[kind].maxH || 100000)
    const size = fs.statSync(png).size
    console.log(`  ✓ ${path.relative(ROOT, png)}  ${(size / 1024).toFixed(0)} KB  (${STATES[kind].label})`)
  } catch (e) {
    console.error(`  ✗ ${kind} 截图失败：${String(e.message).slice(0, 120)}`)
  }
}

/** 按内容裁剪：找到最后一行非背景色，裁掉下面的空白。 */
function cropToContent(png, maxH = 100000) {
  try {
    const py = [
      'import sys',
      'from PIL import Image',
      'p = sys.argv[1]',
      'im = Image.open(p).convert("RGB")',
      'w, h = im.size',
      'bg = im.getpixel((5, 5))',
      'last = h - 1',
      'px = im.load()',
      'for y in range(h - 1, 0, -1):',
      '    row_same = True',
      '    for x in range(0, w, 7):',
      '        if px[x, y] != bg:',
      '            row_same = False',
      '            break',
      '    if not row_same:',
      '        last = y',
      '        break',
      'pad = 40',
      'MAXH = int(sys.argv[2]) if len(sys.argv) > 2 else 100000',
      'im.crop((0, 0, w, min(h, last + pad, MAXH))).save(p)',
      'print(f"  裁剪 {h} → {min(h, last + pad)}")',
    ].join('\n')
    execFileSync('python3', ['-c', py, png, String(maxH)], { stdio: 'pipe', timeout: 60000 })
  } catch {
    /* 没装 PIL 就保留原图 */
  }
}

fs.rmSync(TMP, { recursive: true, force: true })
console.log('\n提示：这些图是按真实视图 JSON 渲染的示例状态，数字不是某台机器的实际值。')