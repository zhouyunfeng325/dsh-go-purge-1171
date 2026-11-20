#!/usr/bin/env node
/**
 * 把 BUILDINFO.json 的 version 对齐到 package.json。
 *
 * 为什么需要：BUILDINFO 是安装器写的「盘上装的是哪个版本」指纹，
 * 而用 link/源码树跑的时候它不会自己更新，巡检就会一直报
 * 「树被替换：指纹 1.7.68 ≠ 代码 1.7.69」。
 *
 * 用法：node tools/stamp-buildinfo.mjs [--sha <installer sha256>]
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const file = join(ROOT, 'BUILDINFO.json')
const prev = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}

const shaIdx = process.argv.indexOf('--sha')
const sha = shaIdx > 0 ? process.argv[shaIdx + 1] : (prev.installerSha256 ?? 'unknown')
const bytes = shaIdx > 0 ? Number(prev.installerBytes ?? 0) : (prev.installerBytes ?? 0)

const next = {
  version: pkg.version,
  builtAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  installerSha256: sha,
  installerBytes: bytes,
  source: prev.source ?? 'dsh-go-unrestricted install.sh',
}
writeFileSync(file, JSON.stringify(next) + '\n', 'utf8')
console.log(`${prev.version ?? '(none)'} → ${next.version}  ${file}`)
