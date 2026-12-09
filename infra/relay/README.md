# Neko Connect 中继

中继是 Neko Connect 的自托管控制面：账号登录、把你的电脑（环境）绑定到账号、给手机和网页签发连接凭证、为每台电脑开 Cloudflare 隧道，以及转发 Android 推送。

日常的 API 和 WebSocket 流量不经过中继：客户端拿到凭证后直接连到电脑的隧道地址。

## 部署（Docker）

需要一台有公网 IP 的服务器和一个域名。

1. 把 `RELAY_DOMAIN`（例如 `relay.example.com`）的 A/AAAA 记录指到服务器。
2. 复制配置并填写：

   ```bash
   cd infra/relay
   cp .env.example .env
   ```

3. 启动（Caddy 会自动申请 HTTPS 证书）：

   ```bash
   docker compose up -d --build
   ```

4. 打开 nekocode → 设置 → Neko Connect，填入 `https://relay.example.com`，注册的**第一个账号自动成为管理员**。

### 账号与注册

- 注册模式默认是 `invite`：管理员生成邀请码，新用户凭邀请码注册。可改成 `open`（任何人可注册）或 `closed`（关闭注册）。
- 管理员可以禁用、删除用户，重置密码，调整角色。系统不允许移除最后一个管理员。
- 禁用或删除用户会立刻吊销其所有登录会话；删除用户还会撤销其电脑的绑定。

### 隧道

电脑需要一个公网可达的地址，手机才能连上。每台电脑会分到一个 `RELAY_TUNNEL_DOMAIN` 下的主机名，例如 `abc123.tunnels.example.com`。

- **Cloudflare 命名隧道（首选）**：填写 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_ZONE_ID`、`RELAY_TUNNEL_DOMAIN`。中继会在**你自己的** Cloudflare 账号里为每台电脑创建隧道和 DNS 记录，电脑上的 nekocode 用 `cloudflared` 接入，流量不经过中继服务器。
  - API Token 权限：`Account › Cloudflare Tunnel › Edit`，以及隧道域名所在 Zone 的 `Zone › DNS › Edit`。
- **中继 WebSocket 隧道（备用）**：不填 Cloudflare 变量时自动启用（`RELAY_FALLBACK_TUNNEL=true`，默认开启）。电脑通过 WebSocket 连到中继，流量经中继服务器转发。
  - 额外添加一条泛域名记录：`*.tunnels.example.com` 的 A/AAAA 指向本服务器。
  - Caddy 会在每个主机名首次访问时自动签发证书，只为中继分配过的主机名签发。
- `RELAY_DEFAULT_TUNNEL_LIMIT` 是每个账号的隧道上限，管理员可以单独调整。

### 数据

- Postgres 存账号、绑定关系和隧道记录（`postgres` 卷），启动时自动迁移。
- 中继的签名密钥在首次启动时生成，保存在 `relay-data` 卷的 `/data/signing-key.pem`（中继隧道的令牌密钥在 `/data/tunnel-secret`）。丢失后所有已签发的凭证都会失效，需要重新登录和绑定，请一并备份。

## 环境变量

| 变量                         | 说明                                               |
| ---------------------------- | -------------------------------------------------- |
| `RELAY_PUBLIC_URL`           | 中继对外地址，例如 `https://relay.example.com`     |
| `DATABASE_URL`               | Postgres 连接串                                    |
| `PORT` / `HOST`              | 监听地址，默认 `0.0.0.0:8080`                      |
| `RELAY_DATA_DIR`             | 签名密钥目录，默认 `/data`                         |
| `CLOUDFLARE_*`               | 见上文「隧道」                                     |
| `RELAY_TUNNEL_DOMAIN`        | 隧道主机名的上级域名                               |
| `RELAY_TUNNEL_NAMESPACE`     | 隧道名前缀，同一 Cloudflare 账号跑多个中继时区分用 |
| `RELAY_FALLBACK_TUNNEL`      | 未配置 Cloudflare 时启用中继隧道，默认 `true`      |
| `RELAY_TUNNEL_CONTROL_PORT`  | 中继隧道控制端口，默认 `8081`                      |
| `RELAY_TUNNEL_PUBLIC_PORT`   | 中继隧道公网流量端口，默认 `8082`                  |
| `RELAY_DEFAULT_TUNNEL_LIMIT` | 每个账号默认隧道数，默认 `3`                       |
| `RELAY_TUNNEL_CLEANUP_MODE`  | 闲置隧道清理：`off`（默认）/`dry-run`/`enabled`    |
| `FCM_SERVICE_ACCOUNT`        | Firebase 服务账号 JSON，用于 Android 推送          |

## 开发

```bash
vp run --filter t3code-relay start     # 需要 RELAY_PUBLIC_URL 和 DATABASE_URL
vp run --filter t3code-relay db:generate  # 修改 src/persistence/schema.ts 后生成迁移
```

## 代码结构

- [`src/main.ts`](./src/main.ts)：Node 入口，读取配置、迁移数据库、组装服务并启动 HTTP。
- [`src/accounts`](./src/accounts)：账号、会话、邀请码和管理员接口。
- [`src/http/Api.ts`](./src/http/Api.ts)：中继 HTTP 处理器与鉴权边界。
- [`src/environments`](./src/environments)：环境绑定、凭证、隧道分配与连接。
- [`src/cloudflare`](./src/cloudflare)：Cloudflare 隧道与 DNS 的 REST 客户端。
- [`src/agentActivity`](./src/agentActivity)：移动设备注册、活动状态与 FCM 推送。

鉴权边界改动前请先读 [Environment Authentication Profile](../../docs/internals/04_environment-auth.md)。
