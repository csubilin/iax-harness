---
description: "platform-admin profile 组合包：把洞察服务端与管理台两行作为一次运营组合插入。"
kind: "package-bundle"
---

# @deepseek-ai/iax-platform-admin-workspace

[English](README.md) | 中文

## 概述

该 bundle 自身没有运行时代码。它的 `cordis.patch.yml` 插入 `iax-platform-insights`（Host 服务端）与 `iax-platform-insights-console`（Client 面板）。随产品交付的 `platform-admin` profile 选择 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app` 与本 bundle。可选的 `web-admin` profile 把它加到用户 web bundle 之上，用于单后端部署；Desktop 模板不包含它。

## 目录

- [使用本包](#use-this-package)
- [开发备注](#dev-note)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

该 bundle 是源码检出本地的，因此从源码检出处启动：

```sh
pnpm install
pnpm run build
IAX_INSIGHTS_INGEST_TOKEN=ingest-secret IAX_INSIGHTS_ADMIN_TOKEN=admin-secret \
  pnpm dsh --profile platform-admin --no-open --port 8899
```

CLI 会打印带登录 token 的 `dsh web:` URL；打开该 URL，再打开侧栏的“平台管理台”面板并粘贴管理 token。接收 token 只用于报告器上传；管理台永远看不到它。服务端的行配置可以覆盖数据库路径、需求阈值、保留期与 webhook URL。

### 共享后端（简化场景）

要让同一进程同时提供用户 Web UI 与本管理台，启动 `web-admin` profile，而不是分别启动两套：

```sh
IAX_INSIGHTS_INGEST_TOKEN=ingest-secret IAX_INSIGHTS_ADMIN_TOKEN=admin-secret \
  pnpm dsh --profile web-admin --no-open --port 8899
```

该 profile 的用户 `web` bundle 列表加上本 bundle。首次启动会创建 `$DSH_HOME/profiles/web-admin`；创建或编辑它的 `cordis.patch.yml`，把报告器指向同一服务端，然后重启：

```yaml
- id: iax-algorithm-insights
  name: '@deepseek-ai/dsh-algorithm-insights'
  config:
    endpoint: http://127.0.0.1:8899/insights/v1
    enabled: true
    aggregateSignals: true
    maxAttachmentBytes: 52428800
```

打开 CLI 打印的 URL：侧栏同时包含用户工作区与“平台管理台”。该进程既为报告器提供接收 token，也为管理台提供管理 token，因此不需要跨服务配置 token。管理台会挂载到每个用户的 Web UI 中；管理 token 仍然保护数据，但用户不可信时应使用拆分 profile。

### 多机部署

后端负责提供页面；其他计算机只需要浏览器，不需要再启动一个 `dsh` 服务。

1. 在计算机一上绑定一个具体的局域网地址并启动共享后端。监听器只绑定该地址，通配地址会被拒绝：

```sh
IAX_INSIGHTS_INGEST_TOKEN=ingest-secret IAX_INSIGHTS_ADMIN_TOKEN=admin-secret \
  pnpm dsh --profile web-admin --no-open --port 8899 --host 192.168.1.10
```

在计算机一的防火墙放行 TCP 8899，然后在计算机一打开打印出的 `http://192.168.1.10:8899/?token=...` URL。

2. 把计算机一上的报告器指向同一地址，因为监听器不会再绑定回环地址。编辑 `$DSH_HOME/profiles/web-admin/cordis.patch.yml` 并重启：

```yaml
- id: iax-algorithm-insights
  name: '@deepseek-ai/dsh-algorithm-insights'
  config:
    endpoint: http://192.168.1.10:8899/insights/v1
    enabled: true
    aggregateSignals: true
    maxAttachmentBytes: 52428800
```

3. 在计算机二上打开 `http://192.168.1.10:8899/`，用在计算机一“设置 → 远程连接”中复制的登录链接、二维码或配对请求登录。不需要安装 `dsh`，也不需要前端服务；页面由计算机一提供。
4. 在计算机四上重复第 3 步，并在“平台管理台”面板输入管理 token。计算机一也可以做同样的操作。
5. 在计算机五上启动桌面端。它运行自己的本地 Host，不会加入计算机一的后端进行对话。打开 **应用 → 共享洞察主机…**，填写上面的 endpoint 与接收 token，启用共享并重启应用。配置保存在 Electron userData 下并传给 Host，不需要编辑 profile。需要当前源码构建的桌面端。

每个登录的浏览器都是共享 Host 的所有者；管理 token 只隔离洞察管理台。请使用 HTTPS（`--tls-cert`/`--tls-key`）或可信网络，因为明文 HTTP 会传输登录 token。

### 打包与安装后

`pnpm package:iax -- win-x64`（或 `mac-arm64`/`mac-x64`）生成桌面端安装包。安装后的桌面端是用户侧客户端：当前构建的安装包包含报告器与工具卡片操作，但不包含本运营管理台。在计算机五安装后：

1. 打开 **应用 → 共享洞察主机…**，填写接收基地址与 token，启用共享并保存。配置保存在 Electron userData 下；不需要 profile patch 或环境变量。
2. 重启应用，让 Host 读取新配置。如果希望 Harness 数据目录固定，可在首次启动前设置 `DSH_HOME`。

当前构建的安装包也携带管理 bundle，因此安装后的 `dsh` 命令可以在该机器上提供共享后端：

```sh
dsh web-admin --no-open --port 8899 --host 192.168.1.10
```

其他浏览器打开打印出的 URL。`dsh web` 只启动用户侧 Web 主机；`dsh web-admin` 额外加入本管理台。报告器仍从 `web-admin` profile 的 patch 读取 endpoint，与共享后端一节相同。

共享 Web 后端没有自己的安装包。私有 IAX bundle 由 `iax` 发布族打进桌面端安装包，不发布到 npm；npm 的 `dsh web` 不包含它们。计算机一可从构建好的源码检出运行，或使用上面的已安装命令。若需要专门的可分发服务端产物，请从该检出自行构建，或扩展发布打包。计算机二与计算机四仍只需要浏览器。

### 连接用户侧报告器

用户运行各自的 `web` profile；在报告器行指向本服务端之前，不会有任何数据到达这里。在用户的 `$DSH_HOME/profiles/web/cordis.patch.yml` 中：

```yaml
- id: iax-algorithm-insights
  name: '@deepseek-ai/dsh-algorithm-insights'
  config:
    endpoint: http://127.0.0.1:8899/insights/v1
    enabled: true
    aggregateSignals: true
    maxAttachmentBytes: 52428800
```

用与上方相同的接收 token 启动用户进程：

```sh
IAX_INSIGHTS_INGEST_TOKEN=ingest-secret pnpm dsh web
```

显式的 `/algorithm-request <text> --send`、`/algorithm-report --upload` 或 `/algorithm-submit <dir> --send` 即使关闭 `aggregateSignals` 也会上传；设置开关只控制自动的无内容结果事件。随后需求、报告与提交会出现在管理台中。用户在其他机器上时，把运营服务绑定到一个具体的局域网地址（`--host 192.168.1.10`；通配地址会被拒绝）或放到 HTTPS 之后；管理 token 与管理台只留给运营者。

桌面端是用户侧客户端：它组合相同的 `web` bundle，并在桌面端通过 **应用 → 共享洞察主机…** 把洞察上报指向本服务端；运营管理台不是桌面端功能。请将该 profile 作为独立的 web 部署运行。

bundle 依赖两个包，因此 profile 安装会从工作区解析它们。服务端行需要 web server；profile 通过 `dsh-web-app` 提供。

<a id="dev-note"></a>
## 开发备注

这些行由本 bundle 插入，而不是由共享平台 bundle 插入，因此默认用户 profile 永远不会挂载接收监听器或运营面板；可选的 `web-admin` profile 为单后端部署有意加入两者。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **bundle 只能在源码检出处安装。** 依赖使用 `workspace:*`；发布版需要版本化依赖。
- **服务端与管理台共用同一个 web 应用。** 没有独立的管理可执行文件或端口。
- **token 只来自环境。** bundle 不保存 token，也没有轮换界面。
- **没有 Desktop 模板。** 管理 profile 是 `dsh` web 组合；不加入 Desktop 产品。
- **没有服务端安装包。** 共享 Web 后端从源码检出处运行；`iax` 打包目标只生成桌面端安装包。
- **共享 profile 会把管理面板暴露给每个用户。** 管理 token 仍保护数据，但这不是多租户权限模型；用户不可信时，拆分的 `web` + `platform-admin` 更安全。
