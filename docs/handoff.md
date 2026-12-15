# 授权 SaaS 项目交接

## 基线与用途
2026-12-16：本轮以 GitHub `main` 的 `af4edb9` 为代码基线。交付以 Git 提交的源码、测试和部署文件为准。本机独立验证库用于迁移、首启和测试；没有连接、登录或修改任何生产实例，线上运行版本仍需在目标主机确认。

多租户授权平台：后台管理客户、产品/方案、功能、授权和设备，提供 RBAC、审计、开发者中心、公开许可证 API、凭证/签名、备份策略与恢复演练。Next.js 16.4.6 App Router、React 19.3、TypeScript、Tailwind 4、Prisma 7.10.1 + pg adapter、PostgreSQL 16；锁定 npm 依赖，Vitest/Playwright。当前工作机 Node.js 24.16.0，隔离数据库 PostgreSQL 16.16。

| 范围 | 职责 |
| --- | --- |
| `src/app/`、`src/components/` | 页面、API、业务组件、开发者文档和探活 |
| `src/lib/` | 鉴权、数据层、授权领域模块、后台任务与备份 |
| `prisma/`、`prisma7.config.ts` | schema、迁移、隔离开发 seed 与 CLI 配置 |
| `packages/universal-installer/` | 独立安装器与测试；不是运行时入口，旧记录保留 |
| `scripts/`、`.github/` | 构建、部署、检查、清理与 CI |
| `public/`、`sdk-examples/`、`tests/` | 静态资源、SDK 示例和单测/集成/E2E |

## 已完成与实测
- 生产构建生成 105 个静态页面；类型检查、ESLint、OpenAPI 检查、主应用 390 项单测、独立安装器 112 项单测均通过。Prisma schema 校验通过，`npm audit` 报告 0 个已知漏洞。
- 在隔离 PostgreSQL 16.16 数据库成功应用全部 11 条迁移。生产 `SEED_MODE=core` 首启创建 1 个组织、1 个管理员、4 个产品与套餐及组织签名密钥；独立沙箱的演示首启包含 14 个客户与 240 份授权。两者均使用本机临时目录和数据库。
- systemd 与 Compose 新装教程已按当前部署脚本、生产种子护栏、Compose 服务依赖复核。CI 增加 Compose 配置校验和 Docker 镜像构建步骤。工作机未运行 Docker Engine，容器镜像构建待 GitHub Actions 验证。
- 本次未连接生产数据库或服务，未做公网管理员登录、邮件投递、异地备份或真实设备验收。

## 待办
- P0：离机保存生产和沙箱 dump、角色、实际 env、签名/加密密钥、网站代理与续期配置；在隔离机器验证恢复后再重装。
- P0：部署至实际服务器前确认备份、环境配置、签名及加密密钥已异地保存，并完成隔离恢复演练。
- P1：实际安装后登录后台、配置真实产品 API 凭证和邮件投递，并用真实客户端完成签发、激活、心跳、解绑和备份验收。
- P2：在目标主机验证 systemd/Compose 实际启动、反代 TLS、续期与告警投递；核对部署提交与 GitHub Actions 容器构建结果。
