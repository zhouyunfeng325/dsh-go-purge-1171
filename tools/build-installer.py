#!/usr/bin/env python3
"""确定性重建 dist/install.sh：header + 全部文件块 + trailer。

替代旧 make-installer.py 的「就地替换」：那种做法在块被别处引用/重复时会整块丢掉。
这里每次都从树里重新生成块区，块顺序固定、内容就是当前文件，天然幂等。

用法：python3 tools/build-installer.py [--check]
"""
import json, os, re, sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(BASE, 'dist', 'install.sh')
HEAD_MARK = 'cat > "$DIR/'
TAIL_MARK = '# ── 挂进 profile ─'

ROOT_FILES = ['package.json', 'cordis.patch.yml', 'install-presets.sh', 'README.md',
              'CHANGELOG.md', 'INSTALL-TERMINAL.md', 'LICENSE', 'RELEASE.md', 'MIRRORS.md']
ROOT_DIRS = ['lib', 'presets', 'skills', 'skills-public', 'tools', 'panel-plugin', 'assets']

# 发布物里只保留运行时用得着的脚本。发布链路（publish-oss / publish-github /
# gitee-release / mirror-upload / oss-put / release.sh）连同构建器自己一律不进包：
# 它们写着桶名、上传入口和凭据路径，对使用者没有用，只会让安装包看起来像后门。
TOOLS_RUNTIME = {'mount-profile.sh', 'uninstall.sh', 'restart.sh', 'export-report.mjs'}

# 只打进这两个面板插件 / 两篇公开技能。目录里被别人塞进来的东西（例如本机私装的
# local-token）不能跟着发出去 —— 发布包只含登记过的内容。
# 技能库面板已并入 lib/panel/skills.mjs，不再作为独立插件打包。
PANEL_PLUGINS = set()  # local-token 已由并发的另一会话删除，别再引用
PUBLIC_SKILLS = {'dsh-go-ui', 'dsh-vision'}

def collect():
    rels = []
    for f in ROOT_FILES:
        if os.path.isfile(os.path.join(BASE, f)):
            rels.append(f)
    for d in ROOT_DIRS:
        root = os.path.join(BASE, d)
        for dp, _dn, fns in os.walk(root):
            for fn in sorted(fns):
                if fn.endswith('.bak') or '.bak-' in fn:
                    continue
                if d == 'tools' and fn not in TOOLS_RUNTIME:
                    continue
                rel = os.path.relpath(os.path.join(dp, fn), BASE).replace(os.sep, '/')
                if d == 'panel-plugin':
                    parts = rel.split('/')
                    if len(parts) < 3 or parts[1] not in PANEL_PLUGINS:
                        continue
                if d == 'skills-public':
                    parts = rel.split('/')
                    if len(parts) < 3 or parts[1] not in PUBLIC_SKILLS:
                        continue
                rels.append(os.path.relpath(os.path.join(dp, fn), BASE).replace(os.sep, '/'))
    return rels

def tag_of(rel):
    return '__DSHGO__' + re.sub(r'[^A-Za-z0-9]+', '_', rel).upper() + '__'

# ── 目录 ────────────────────────────────────────────────────────────────────
# 装到全新目录时子目录必须先存在：1.7.5 及之前 header 只写 `mkdir -p "$DIR/lib"`，
# 于是第 119 个块 `cat > "$DIR/lib/panel/actions.mjs"` 在干净机器上直接
#   line 15343: .../lib/panel/actions.mjs: No such file or directory
# set -e 立刻退出 → 面板与三模式预设全部缺失。这里按内嵌文件清单自动生成 mkdir。
MK_BEGIN = '# ── 目录（build-installer.py 自动生成，勿手改） ─'
MK_END = '# ── 目录结束 ─'


def dirs_of(rels):
    return sorted({os.path.dirname(r) for r in rels if os.path.dirname(r)})


def render_mkdir(rels):
    dirs = dirs_of(rels)
    items = ['"$DIR"'] + [f'"$DIR/{d}"' for d in dirs]
    return MK_BEGIN + '\nmkdir -p ' + ' \\\n  '.join(items) + '\n' + MK_END


def strip_mkdir(block):
    out, skip = [], False
    for line in block.split('\n'):
        if line.startswith(MK_BEGIN):
            skip = True
            continue
        if skip:
            if line.startswith(MK_END):
                skip = False
            continue
        if line.strip() == 'mkdir -p "$DIR/lib"':
            continue
        out.append(line)
    return '\n'.join(out)

text = open(SRC, encoding='utf-8').read()
head_at = text.index(HEAD_MARK)
# 尾段从「最后一行以标记开头」处切：工具脚本正文里也会出现这个字符串。
tail_at = max(i for i, line in enumerate(text.split('\n')) if False) if False else None
lines_all = text.split('\n')
cand = [i for i, line in enumerate(lines_all) if line.startswith(TAIL_MARK)]
tail_at = len('\n'.join(lines_all[:cand[-1]])) + (1 if cand[-1] else 0)
head = text[:head_at]
tail = text[tail_at:]

rels = collect()
# 注入版本号：安装器要用它命名版本目录（dsh-go-unrestricted-versions/<ver>）。
# 每次构建都跟着 package.json 走，手改这里没有意义。
PKG_VERSION = json.load(open(os.path.join(BASE, 'package.json'), encoding='utf-8')).get('version', 'dev')
if re.search(r'^PKG_VERSION="[^"]*"$', head, re.M):
    head = re.sub(r'^PKG_VERSION="[^"]*"$', f'PKG_VERSION="{PKG_VERSION}"', head, count=1, flags=re.M)
elif 'set -eu' in head:
    head = head.replace('set -eu', f'set -eu\nPKG_VERSION="{PKG_VERSION}"', 1)
else:
    sys.exit('!! header 里找不到 set -eu，无法注入 PKG_VERSION')

head = strip_mkdir(head)
ANCHOR = 'echo "→ 写入 $DIR"'
if ANCHOR not in head:
    sys.exit('!! header 里找不到锚点 echo "→ 写入 $DIR"')
head = head.replace(ANCHOR, render_mkdir(rels) + '\n' + ANCHOR, 1)

parts = [head.rstrip('\n')]
n = 0
for rel in rels:
    path = os.path.join(BASE, rel)
    body = open(path, encoding='utf-8').read()
    if body.endswith('\n'):
        body = body[:-1]
    tag = tag_of(rel)
    if tag in body:
        sys.exit(f'!! {rel} 正文里出现标记 {tag}')
    parts.append(f'cat > "$DIR/{rel}" <<\'{tag}\'\n{body}\n{tag}')
    n += 1
parts.append('chmod +x "$DIR/tools/"*.sh "$DIR/tools/export-report.mjs" 2>/dev/null || true\n')
parts.append(tail)
out = '\n\n'.join(p if p.endswith('\n') else p for p in [parts[0]])  # placeholder
out = parts[0] + '\n\n' + '\n'.join(parts[1:-2]) + '\n\n' + parts[-2] + '\n' + parts[-1]

if '--check' in sys.argv:
    same = out == text
    print(('一致' if same else '不一致') + f' · {n} 个块 · {len(out.encode())} 字节')
    sys.exit(0 if same else 1)

open(SRC, 'w', encoding='utf-8').write(out)
print(f'重建完成：{n} 个块 · {len(out.encode())} 字节')
