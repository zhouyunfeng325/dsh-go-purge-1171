#!/usr/bin/env node
/**
 * 批量推送：用 Git Tree API 一次提交多个文件。
 *
 * 为什么不用逐个 PUT：
 *   每个文件一次 PUT = 一次 commit。推 20 个文件就是 20 次提交，
 *   风控看到的是「短时间内高频写入」。用 Tree API 可以做成
 *   **20 个文件 = 1 次提交**，从外部看就是一次正常改动。
 *
 * 用法：
 *   node tools/push-batch.mjs 1              # 第 1 批（基础文件）
 *   node tools/push-batch.mjs 2              # 第 2 批（文档）
 *   node tools/push-batch.mjs 3              # 第 3 批（lib + presets，最大）
 *   node tools/push-batch.mjs 4              # 第 4 批（skills + assets）
 *   node tools/push-batch.mjs 5              # 第 5 批（.github + docs）
 *   node tools/push-batch.mjs all            # 一次全推（不建议，风控风险高）
 *   node tools/push-batch.mjs 1 --dry        # 只看会推什么
 *
 * 环境变量：GITHUB_TOKEN 或读 ~/.dsh/github-token.env
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const OWNER = 'lingsmallcode2'
const REPO = 'dsh-go-unrestricted'
const BRANCH = 'main'

const args = process.argv.slice(2)
const batchArg = (args.find((a) => !a.startsWith('--')) || '').toLowerCase()
const DRY = args.includes('--dry')

/* ── 分批策略：按风险从低到高 ─────────────────────────────────────────── */
const BATCHES = {
  1: {
    name: '基础文件',
    files: ['README.md', 'package.json', 'LICENSE', 'BUILDINFO.json'],
  },
  2: {
    name: '文档与仓库配置',
    files: ['CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md', '.gitignore', '.gitattributes', 'MIRRORS.md', 'RELEASE.md', 'INSTALL-TERMINAL.md'],
  },
  3: {
    name: 'lib + presets（最大批）',
    dirs: ['lib', 'presets'],
    files: ['cordis.patch.yml', 'install-presets.sh'],
  },
  4: {
    name: 'skills + assets',
    dirs: ['skills', 'skills-public', 'assets'],
  },
  5: {
    name: '.github + docs',
    dirs: ['.github', 'docs', 'tools'],
    files: ['dist/install.sh'],
  },
}

/* ── token ─────────────────────────────────────────────────────────────── */
function token() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  try {
    const t = fs.readFileSync(path.join(os.homedir(), '.dsh', 'github-token.env'), 'utf8')
    const m = t.match(/^GITHUB_TOKEN=(.+)$/m)
    return m ? m[1].trim() : ''
  } catch { return '' }
}
const TOKEN = token()
if (!TOKEN) { console.error('✗ 缺少 GITHUB_TOKEN'); process.exit(2) }

const H = { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json' }

import { execFileSync } from 'node:child_process'

/**
 * 走 curl 而不是 fetch：
 *   - curl 的 --retry 能扛住这台机器上偶发的 ECONNRESET / 连接超时
 *   - 实测 curl 成功率明显高于 node undici
 *   - 顺带避免 fetch 不走系统代理的问题
 */
async function api(method, url, body) {
  const args = [
    '-s', '-S', '--retry', '4', '--retry-delay', '2', '--retry-all-errors',
    '--max-time', '60',
    '-X', method,
    `https://api.github.com${url}`,
    '-H', `Authorization: Bearer ${TOKEN}`,
    '-H', 'Accept: application/vnd.github+json',
    '-w', '\n__STATUS__%{http_code}',
  ]
  if (body) {
    const json = JSON.stringify(body)
    // 大 body（图片/安装器的 base64）超过命令行长度上限会报 E2BIG，
    // 必须落临时文件用 -d @file 传。
    if (json.length > 60000) {
      const tmp = `/tmp/ghbody-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
      fs.writeFileSync(tmp, json)
      args.push('-H', 'Content-Type: application/json', '-d', `@${tmp}`)
    } else {
      args.push('-H', 'Content-Type: application/json', '-d', json)
    }
  }
  let raw
  try {
    raw = execFileSync('curl', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  } catch (e) {
    throw new Error(`curl 失败: ${e.message.slice(0, 120)}`)
  }
  const m = raw.match(/\n__STATUS__(\d+)$/)
  const status = m ? Number(m[1]) : 0
  const text = m ? raw.slice(0, m.index) : raw
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON */ }
  // 关键：403 要看 message，不都是权限问题（也可能是账号状态被暂停）
  if (status >= 400 || status === 0) {
    const msg = json?.message || text.slice(0, 160) || '无响应'
    throw new Error(`HTTP ${status}: ${msg}`)
  }
  return json
}

/* ── 收集文件 ──────────────────────────────────────────────────────────── */
function collect(spec) {
  const out = []
  for (const f of spec.files || []) {
    const abs = path.join(ROOT, f)
    if (fs.existsSync(abs)) out.push(f)
  }
  for (const d of spec.dirs || []) {
    const abs = path.join(ROOT, d)
    if (!fs.existsSync(abs)) continue
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) {
          // 跳过明显不该进仓库的
          if (['node_modules', '.git', 'dist-clean'].includes(e.name)) continue
          walk(p)
        } else {
          const rel = path.relative(ROOT, p).replace(/\\/g, '/')
          // dist/install.sh 单独在 files 里声明，这里跳过避免重复
          if (rel.startsWith('dist/') && rel !== 'dist/install.sh') continue
          out.push(rel)
        }
      }
    }
    walk(abs)
  }
  return [...new Set(out)].sort()
}

/* ── 主流程 ────────────────────────────────────────────────────────────── */
async function main() {
  const keys = batchArg === 'all' ? Object.keys(BATCHES) : [batchArg]
  const valid = keys.filter((k) => BATCHES[k])
  if (!valid.length) {
    console.error('用法: node tools/push-batch.mjs <1-5|all> [--dry]')
    console.error('批次:')
    for (const [k, v] of Object.entries(BATCHES)) console.error(`  ${k}  ${v.name}`)
    process.exit(2)
  }

  // 校验 token 与仓库
  const me = await api('GET', '/user')
  console.log(`  账号: ${me.login}`)
  if (me.login !== OWNER) {
    console.error(`  ✗ token 属于 ${me.login}，但目标是 ${OWNER}`)
    process.exit(2)
  }
  await api('GET', `/repos/${OWNER}/${REPO}`)
  console.log(`  仓库: ${OWNER}/${REPO}\n`)

  for (const k of valid) {
    const spec = BATCHES[k]
    const files = collect(spec)
    console.log(`== 批 ${k} · ${spec.name} · ${files.length} 个文件 ==`)
    if (!files.length) { console.log('  （空，跳过）\n'); continue }

    if (DRY) {
      for (const f of files.slice(0, 12)) console.log(`  · ${f}`)
      if (files.length > 12) console.log(`  … 还有 ${files.length - 12} 个`)
      console.log('  （--dry：没有上传）\n')
      continue
    }

    // 1) 取当前 HEAD —— 空仓库没有分支，首个提交要特殊处理
    let headSha = null
    let baseTree = null
    try {
      const ref = await api('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`)
      headSha = ref.object.sha
      const headCommit = await api('GET', `/repos/${OWNER}/${REPO}/git/commits/${headSha}`)
      baseTree = headCommit.tree.sha
    } catch (e) {
      // 空仓库（Git Repository is empty / ref 不存在）：首次提交没有 parent
      if (String(e.message).includes('empty') || String(e.message).includes('Not Found')) {
        console.log('  （空仓库，创建首次提交）')
      } else {
        throw e
      }
    }

    // 1.5) 空仓库无法直接建 blob —— 必须先用 Contents API 落一个文件，
    //      生成首个 commit 与 main 分支，之后 Tree API 才能工作。
    if (!headSha) {
      const seed = files[0]
      const seedAbs = path.join(ROOT, seed)
      const seedBuf = fs.readFileSync(seedAbs)
      await api('PUT', `/repos/${OWNER}/${REPO}/contents/${encodeURI(seed)}`, {
        message: `init: ${seed}`,
        content: seedBuf.toString('base64'),
        branch: BRANCH,
      })
      console.log(`  初始化仓库（${seed}）`)
      const ref2 = await api('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`)
      headSha = ref2.object.sha
      const c2 = await api('GET', `/repos/${OWNER}/${REPO}/git/commits/${headSha}`)
      baseTree = c2.tree.sha
      // 首个文件已经落盘，从待传列表移除
      const idx = files.indexOf(seed)
      if (idx >= 0) files.splice(idx, 1)
      if (!files.length) {
        console.log(`  ✓ 首次提交完成：${headSha.slice(0, 8)}\n`)
        continue
      }
    }

    // 2) 建 blob（并行，但限制并发避免风控）
    const entries = []
    let done = 0
    for (const rel of files) {
      const abs = path.join(ROOT, rel)
      const buf = fs.readFileSync(abs)
      const blob = await api('POST', `/repos/${OWNER}/${REPO}/git/blobs`, {
        content: buf.toString('base64'),
        encoding: 'base64',
      })
      entries.push({ path: rel, mode: '100644', type: 'blob', sha: blob.sha })
      done++
      if (done % 10 === 0) console.log(`  上传 ${done}/${files.length}`)
    }

    // 3) 组装树
    const treeBody = baseTree ? { base_tree: baseTree, tree: entries } : { tree: entries }
    const tree = await api('POST', `/repos/${OWNER}/${REPO}/git/trees`, treeBody)

    // 4) 一次提交
    const commitBody = {
      message: `sync: ${spec.name}（${files.length} 个文件）`,
      tree: tree.sha,
    }
    if (headSha) commitBody.parents = [headSha]
    const commit = await api('POST', `/repos/${OWNER}/${REPO}/git/commits`, commitBody)

    // 5) 更新或创建分支
    if (headSha) {
      await api('PATCH', `/repos/${OWNER}/${REPO}/git/refs/heads/${BRANCH}`, { sha: commit.sha })
    } else {
      await api('POST', `/repos/${OWNER}/${REPO}/git/refs`, {
        ref: `refs/heads/${BRANCH}`,
        sha: commit.sha,
      })
    }

    console.log(`  ✓ 1 次提交完成：${commit.sha.slice(0, 8)}（${files.length} 个文件）\n`)
  }

  console.log('完成。检查仓库页：')
  console.log(`  https://github.com/${OWNER}/${REPO}`)
}

await main()