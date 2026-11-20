#!/usr/bin/env node
/**
 * 插件构造期体检：用桩 ctx 跑一遍插件的 apply()，专抓「加载期就崩」的错误。
 *
 * 为什么需要这个：宿主对失败的插件只打一行 `N entries did not activate`，
 * 具体插件只是静默不加载 —— 能力全丢，但没人看得见。这次的实例是
 * `cannot get property "settings" without inject` 和
 * `does not provide an export named 'installSettingsSection'`，
 * 都发生在构造期，用桩跑一遍就能提前发现，不用来回重启引擎。
 *
 * 桩模拟的是 cordis 的两条硬规则：
 *   1. 模块静态导出的 `inject` 数组里的服务，可以直接从 ctx 取；
 *   2. 其余服务必须走 ctx.inject([...], cb)，直接取属性会抛错。
 *
 * 局限（重要）：桩只盖到 cordis 的表面，重插件会在桩里因为拿不到真服务而 FAIL，
 * 例如 dsh-mnemon 依赖 effect 的销毁顺序、dsh-connect-workbuddy 的 bundle 有 TDZ。
 * 所以 FAIL 只当作「值得看一眼」，真正权威的证据是引擎启动日志：
 * `dsh: warning: N entries did not activate` 后面那几行。
 *
 * 用法：
 *   node tools/plugin-boot-stub.mjs <插件目录> [entry=lib/index.js]
 */
import { pathToFileURL } from 'node:url'
import { readFileSync, existsSync, mkdirSync, cpSync, symlinkSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const HOST_MODULES = '/opt/dsh/node_modules'
const PROFILE_MODULES = '/root/.dsh/profiles/web/node_modules'

/**
 * 真机运行时宿主会拦截 @deepseek-ai/* 的裸包解析，裸 node 不会。
 * 所以直接 import 失败时，把插件复制到临时目录，并铺一层 node_modules 软链：
 *   @deepseek-ai / @earendil-works → 宿主 /opt/dsh/node_modules
 *   其余（cheerio / undici / react …）→ profile 的 node_modules
 */
function scratchCopy(dir) {
  const scratch = join(tmpdir(), `dsh-stub-${Date.now().toString(36)}`)
  mkdirSync(scratch, { recursive: true })
  // 只跳过插件自己目录**下面**的 node_modules：
  // 插件本身可能就放在 .../node_modules/@scope/name，用整串包含判断会把根目录也滤掉。
  cpSync(dir, scratch, {
    recursive: true,
    filter: (src) => !src.slice(dir.length).split('/').includes('node_modules'),
  })
  const nm = join(scratch, 'node_modules')
  mkdirSync(nm, { recursive: true })
  const link = (name, target) => {
    try { symlinkSync(target, join(nm, name), 'dir') } catch { /* 已存在或不可链，忽略 */ }
  }
  if (existsSync(PROFILE_MODULES)) {
    for (const name of readdirSync(PROFILE_MODULES)) {
      if (name.startsWith('.') || name === '@deepseek-ai' || name === '@earendil-works') continue
      link(name, join(PROFILE_MODULES, name))
    }
  }
  for (const scope of ['@deepseek-ai', '@earendil-works']) {
    if (existsSync(join(HOST_MODULES, scope))) link(scope, join(HOST_MODULES, scope))
  }
  return scratch
}

const dir = process.argv[2]
if (!dir) {
  console.error('usage: node tools/plugin-boot-stub.mjs <plugin-dir> [entry]')
  process.exit(2)
}
const pkgPath = join(dir, 'package.json')
const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, 'utf8')) : {}
const entry = process.argv[3] || pkg.main || 'lib/index.js'
const entryPath = resolve(dir, entry)

const noop = () => () => {}
const fakeSettings = { describe: () => [], replace: async () => {}, edit: async () => {}, update: async () => {} }
const fakeServer = { register: noop, get: () => undefined }
const fakeTools = { register: noop, define: (t) => t }
const fakePrompt = { section: noop }
const provided = {
  settings: fakeSettings,
  webServer: fakeServer,
  server: fakeServer,
  tools: fakeTools,
  systemPrompt: fakePrompt,
  llm: { stream: async () => ({}) },
  dshGo: { panel: noop, on: noop, insert: noop, toast: noop },
}

/** cordis 自带的 ctx 成员：任何插件都能直接用，不用 inject。 */
const BUILTIN = new Set([
  'logger', 'fiber', 'scope', 'root', 'ctx', 'effect', 'on', 'once', 'off', 'emit',
  'inject', 'plugin', 'dispose', 'get', 'set', 'provide', 'isolate', 'extend',
])

let mod
let loadedFrom = entryPath
try {
  mod = await import(pathToFileURL(entryPath).href)
} catch (e) {
  if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e
  // 裸包解析失败：铺一层软链后再来一次
  const scratch = scratchCopy(dir)
  loadedFrom = join(scratch, entry)
  try {
    mod = await import(pathToFileURL(loadedFrom).href)
  } finally {
    // 留到进程退出前删：ESM 已加载完成，删目录不影响运行
    process.on('exit', () => { try { rmSync(scratch, { recursive: true, force: true }) } catch {} })
  }
}
const staticDeps = new Set(Array.isArray(mod.inject) ? mod.inject : [])

function makeCtx() {
  const declared = new Set(staticDeps)
  const logger = { info: noop, warn: noop, error: noop, debug: noop, trace: noop }
  const services = {
    logger,
    effect: (fn) => {
      try {
        const d = typeof fn === 'function' ? fn() : undefined
        if (typeof d === 'function') d()
      } catch {
        /* effect 内部错误不算构造失败 */
      }
      return noop()
    },
    on: () => noop(),
    once: () => noop(),
    off: () => {},
    emit: () => {},
    set: () => {},
    plugin: () => {},
    provide: () => noop(),
    inject: (deps, cb) => {
      for (const d of deps) declared.add(d)
      // 子 ctx 也是一个 ctx：服务按声明挂上，其余成员仍然可用
      const child = makeCtx()
      for (const d of deps) {
        if (!(d in provided)) continue
        Object.defineProperty(child, '__svc_' + d, { value: provided[d], configurable: true })
      }
      const payload = {}
      for (const d of deps) if (provided[d]) payload[d] = provided[d]
      cb(new Proxy(payload, {
        get(t, k) {
          if (k in t) return t[k]
          if (k in services) return services[k]
          if (BUILTIN.has(k)) return services[k] ?? noop()
          return undefined
        },
      }))
      return noop()
    },
  }
  return new Proxy(services, {
    get(t, k) {
      if (k in services) return services[k]
      if (k in provided) {
        if (!declared.has(k)) throw new Error(`cannot get property "${String(k)}" without inject`)
        return provided[k]
      }
      if (BUILTIN.has(k)) return noop()
      return undefined
    },
  })
}

try {
  if (typeof mod.apply !== 'function') throw new Error('模块没有导出 apply()')
  // 破甲自己的 apply 会真的去打宿主补丁（dsh-purge），桩测不该有副作用：
  // 只验证能构造出来，不真跑。其它插件没有这个风险，照常跑。
  if (pkg.name === 'dsh-go-unrestricted') {
    console.log(`SKIP ${pkg.name} · 本插件 apply 有宿主副作用，桩测跳过（用 selfcheck 验证）`)
    process.exit(0)
  }
  mod.apply(makeCtx(), {})
  console.log(`OK   ${pkg.name ?? dir} · apply 成功 · inject=${JSON.stringify(mod.inject ?? [])}`)
} catch (e) {
  console.error(`FAIL ${pkg.name ?? dir} · ${e.message}`)
  if (process.env.STUB_TRACE) console.error(e.stack)
  process.exit(1)
}