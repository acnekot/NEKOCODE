<p align="center">
  <img src="./assets/prod/nekocode-web-icon-192x192.png" width="80" height="80" alt="nekocode logo" />
</p>

<h1 align="center">nekocode</h1>

<p align="center">自托管的编程 agent 控制台：电脑上跑 agent，手机上远程控制。</p>

> [!IMPORTANT]
> nekocode 是基于 [T3 Code](https://github.com/pingdotgg/t3code) 源代码的**非官方分支**，与 T3 Tools, Inc. 没有任何关联，也未获得其认可或维护。
> 上游代码使用 MIT 许可证，见 [LICENSE](./LICENSE) 和 [NOTICE.md](./NOTICE.md)。

## 和上游的区别

- **品牌**：名称、图标、域名全部替换为 nekocode。
- **隐私**：不向任何第三方发送使用数据。
- **远程连接**：中继服务器自己部署，账号系统自己管，服务器地址由用户填写（开发中）。
  - 主线路：你自己的 Cloudflare 账号下的命名隧道。
  - 备用线路：Cloudflare 连不上时，经你的中继服务器走 WebSocket 隧道。
- **客户端**：桌面版、网页版、安卓 APK。

## 支持的 agent

Claude Code、Codex、Cursor、OpenCode、Grok Build、Antigravity、Kiro、Pi、Muse Code、fx，以及任何 [ACP](./docs/user/providers-acp.md) agent。电脑上装好并登录其中一个即可，例如 `claude auth login` 或 `codex login`。

## 安装

从 [Releases](https://github.com/acnekot/nekocode/releases/latest) 下载桌面版。

命令行版（目前命令名仍是 `t3`）：

```bash
curl -fsSL https://raw.githubusercontent.com/acnekot/nekocode/main/scripts/install.sh | sh
```

Windows PowerShell：

```powershell
irm https://raw.githubusercontent.com/acnekot/nekocode/main/scripts/install.ps1 | iex
```

## 文档

- [安装与首次运行](./docs/user/install.md)
- [远程访问](./docs/user/remote-access.md)
- [权限模式](./docs/user/permission-modes.md)
- [全部文档](./docs/README.md)
- [从源码构建](./docs/operations/00_development.md#first-checkout)

## 许可证

源代码使用 [MIT 许可证](./LICENSE)，保留上游 T3 Tools, Inc. 的版权声明。
