# 下载通道

唯一发布通道是 GitHub。以前用过的对象存储与 Gitee 镜像全部停用（维护成本 + 单点故障），
下面三个入口指向同一份文件。

## 1 · GitHub Release（主入口）

```sh
node -e "fetch('https://github.com/zhouyunfeng325/dsh-go-unrestricted/releases/latest/download/install.sh').then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.arrayBuffer()}).then(b=>{require('fs').writeFileSync('/root/install.sh',Buffer.from(b));console.log('已下载',b.byteLength,'字节')})"
cd /root && bash install.sh
```

浏览器直接打开同一链接会返回附件，点开即下载。

同一 Release 里还挂着两个校验文件：

| 文件 | 用途 |
| --- | --- |
| `SHA256SUMS` | `sha256sum -c SHA256SUMS` 一次校验 |
| `install.sh.sha256` | 单文件指纹，方便贴到别处 |

```sh
# 先下校验值，再比对
curl -fsSL https://github.com/zhouyunfeng325/dsh-go-unrestricted/releases/latest/download/install.sh.sha256 -o /tmp/want
sha256sum /root/install.sh | cut -d' ' -f1 | diff - /tmp/want && echo "校验通过"
```

## 2 · jsDelivr（GitHub 连不上时）

```sh
node -e "fetch('https://cdn.jsdelivr.net/gh/zhouyunfeng325/dsh-go-unrestricted@main/dist/install.sh').then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.arrayBuffer()}).then(b=>{require('fs').writeFileSync('/root/install.sh',Buffer.from(b));console.log('已下载',b.byteLength,'字节')})"
```

走 CDN，最长 12 小时缓存；刚发版时可能拿到上一版，优先用第 1 条。

## 3 · 仓库内文件

`dist/install.sh` 与 Release 附件逐字节一致，仓库页直接下载也可以，只是没有版本标记。

## 校验不通过怎么办

1. 确认拉的是 `latest` 而不是某个旧 tag
2. 用第 2 条换条线路重下
3. 都不过就停手，把 `sha256sum install.sh` 的输出发到仓库 Issues
