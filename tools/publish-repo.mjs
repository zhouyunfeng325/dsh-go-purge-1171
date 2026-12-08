#!/usr/bin/env node
/**
 * 仓库内容同步：把 README / CHANGELOG / 面板截图推到 GitHub 仓库。
 *
 * 为什么单独一步：publish.sh 只传 Release 资产（install.sh + 校验文件），
 * 但 README 和截图是**仓库文件**，不传上去 GitHub 页面上就是旧内容 / 裂图。
 *
 *   node tools/publish-repo.mjs              # 只报告哪些文件会变
 *   node tools/publish-repo.mjs --write      # 真上传
 *
 * 凭据与 publish.sh 同一份：~/.dsh/github-token.env 里的 GITHUB_TOKEN。
 * 只读 token 会返回 403，不会静默跳过。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const REPO = 'zhouyunfeng325/dsh-go-unrestricted'
const BRANCH = 'main'
const WRITE = process.argv.includes('--write')

/* ── 要同步的文件：文本 + 二进制分开处理 ─────────────────────────────── */
const TEXT_FILES = [
  'README.md',
  'CHANGELOG.md',
  'MIRRORS.md',
  'RELEASE.md',
  'INSTALL-TERMINAL.md',
  // GitHub 标准件：这些不推上去，仓库页就没有 issue 模板、没有 CI、没有安全报告入口
  'SECURITY.md',
  'CONTRIBUTING.md',
  '.gitignore',
  '.gitattributes',
  '.github/ISSUE_TEMPLATE/bug.yml',
  '.github/ISSUE_TEMPLATE/feature.yml',
  '.github/ISSUE_TEMPLATE/config.yml',
  '.github/workflows/ci.yml',
  '.github/workflows/release-verify.yml',
]

function shotFiles() {
  const dir = path.join(ROOT, 'docs', 'shots')
  try {
    return fs.readdirSync(dir).filter((f) => /\.(png|jpg|webp|gif)$/i.test(f)).map((f) => path.join('docs', 'shots', f))
  } catch {
    return []
  }
}

/* ── token ─────────────────────────────────────────────────────────────── */
function token() {
  const f = path.join(os.homedir(), '.dsh', 'github-token.env')
  try {
    const m = fs.readFileSync(f, 'utf8').match(/^GITHUB_TOKEN=(.+)$/m)
    return (m ? m[1] : '').trim()
  } catch {
    return ''
  }
}

const TOKEN = token()
if (!TOKEN) {
  console.error('✗ 缺少 ~/.dsh/github-token.env 里的 GITHUB_TOKEN')
  process.exit(2)
}

const H = { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json' }

async function api(method, url, body) {
  const res = await fetch(`https://api.github.com${url}`, {
    method,
    headers: { ...H, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON */ }
  return { status: res.status, json, text }
}

/** 取远端文件当前 sha（不存在返回 null）。 */
async function remoteSha(rel) {
  const r = await api('GET', `/repos/${REPO}/contents/${encodeURI(rel)}?ref=${BRANCH}`)
  if (r.status === 200 && r.json?.sha) return r.json.sha
  return null
}

async function main() {
  // 1) 校验 token 与目标仓库
  const me = await api('GET', '/user')
  if (me.status !== 200) {
    console.error(`✗ token 无效（HTTP ${me.status}）`)
    process.exit(2)
  }
  console.log(`  账号: ${me.json.login} · 仓库: ${REPO}`)

  const targets = [...TEXT_FILES.filter((f) => fs.existsSync(path.join(ROOT, f))), ...shotFiles()]
  console.log(`  待同步 ${targets.length} 个文件\n`)

  const changed = []
  for (const rel of targets) {
    const abs = path.join(ROOT, rel)
    const local = fs.readFileSync(abs)
    const localB64 = local.toString('base64')
    const sha = await remoteSha(rel)

    // 远端已存在时先比内容：GET contents 拿回 base64，逐字节比
    let same = false
    if (sha) {
      const r = await api('GET', `/repos/${REPO}/contents/${encodeURI(rel)}?ref=${BRANCH}`)
      if (r.status === 200 && r.json?.content) {
        same = r.json.content.replace(/\s/g, '') === localB64
      }
    }

    if (same) {
      console.log(`  = ${rel}（未变）`)
      continue
    }
    changed.push({ rel, abs, localB64, sha, size: local.length })
    console.log(`  ${sha ? '~' : '+'} ${rel}  ${(local.length / 1024).toFixed(0)} KB`)
  }

  if (!changed.length) {
    console.log('\n✓ 仓库内容已是最新，无需上传')
    return
  }

  if (!WRITE) {
    console.log(`\n（${changed.length} 个文件待上传，加 --write 才真推）`)
    return
  }

  console.log('')
  let ok = 0
  let fail = 0
  for (const c of changed) {
    const body = {
      message: `docs: sync ${c.rel}`,
      content: c.localB64,
      branch: BRANCH,
      ...(c.sha ? { sha: c.sha } : {}),
    }
    const r = await api('PUT', `/repos/${REPO}/contents/${encodeURI(c.rel)}`, body)
    if (r.status === 200 || r.status === 201) {
      ok++
      console.log(`  ✓ ${c.rel}`)
    } else {
      fail++
      console.log(`  ✗ ${c.rel}  HTTP ${r.status}  ${(r.json?.message || r.text || '').slice(0, 80)}`)
    }
    await new Promise((z) => setTimeout(z, 400)) // 别触发二级限流
  }
  console.log(`\n完成：${ok} 个上传，${fail} 个失败`)
  if (fail) process.exit(1)
}

await main()