# GitHub-prv

GitHub提速，个人仓库，DSH Go自动更新，引擎重启

## 功能

- 使用 GitHub 令牌登录，查看公开与私有仓库、分支和文件。
- 仓库列表支持搜索、公开/私有筛选、最近更新时间范围（7/30/90 天）与分页。
- 点击仓库进入独立详情页，查看分支、目录与文件并下载。
- 支持本机引擎重启（受 App 自动重启规则保护，10 分钟内最多 3 次）。
- 浅克隆 + 部分克隆 + 稀疏检出下载仓库或单个文件夹；跟踪提交，识别远端更新。
- DSH Go 更新包：8 路并发 Range 下载，失败重试并回退镜像，完成后校验 SHA-256。
- 打开 DSH Go 时自动检查更新；有新版本时在后台下载到 `/sdcard/Download/DSH-Go/`，不自动安装，由用户手动安装。

## 安装与使用

- 从 DSH Go 插件市场安装，或在本机执行 `dsh plugin --profile web add <插件目录>`。
- 输入框上方状态条显示更新状态，点按打开「更新提速」面板；加号面板与 GitHub-prv 面板顶部也提供入口。
- GitHub 令牌保存在 `$DSH_HOME/dsh-go/local-github/token`（权限 600），由本机 Git 凭据助手复用。

## 数据与网络

- GitHub 仓库信息通过 GitHub REST API 获取；仓库下载使用 GitHub 与本地 `git`。
- 更新清单来自 `https://dl.chimneys.ai/update.json`，失败时回退 GitHub Release；安装包仅保存到手机下载目录，不执行安装。
- 下载失败时自动重试，并回退到 GitHub 与 gh-proxy 下载地址；校验不通过的安装包会被删除。

## 兼容版本

- DSH：`>=0.2.1-rc.2 <0.3.0-0` 或 `>=0.3.0-alpha.1 <0.4.0-0`
- 需要 Node 22+ 与 `git`

## 开发与测试

```sh
node --test test/*.test.js
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load --lang zh --app 2.1.0
```

## 许可

MIT
