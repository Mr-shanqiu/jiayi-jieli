# 嫁衣接力

一个让婚纱和嫁衣得以分享、传递的项目。仓库包含展示网站、借用平台的开发版本，以及产品和工程方案。

[在线互动演示](https://mr-shanqiu.github.io/jiayi-jieli/) · [前端开发与静态部署](website/README.md)

## 项目结构

- `website/`：React + Vite 前端，包含独立互动演示和业务前端。
- `server/`：Express + TypeScript 服务端，使用 PostgreSQL。
- `shared/`：前后端共用的类型和规则。
- `infra/`：本地数据库配置。
- `docs/`：产品需求、工程规格、开发任务和验收方案。

## 本地开发

需要 Node.js 20 或更新版本、npm 和 Docker。分别在根目录、`server/` 与 `website/` 安装依赖；参照 `server/.env.example` 创建本地 `server/.env` 并配置开发密钥。根目录的 `npm run db:up` 启动本地 PostgreSQL，`npm run migrate` 执行迁移，`npm run dev:api` 和 `npm run dev:web` 分别启动服务端与前端。前端开发服务器将 `/api` 请求转发到本地服务端。

在线演示仅在当前标签页模拟借还、上架、收藏和结算，不接受真实借用或付款。真实短信、支付、结算和运营能力仍需接入、验证并完成上线准备，当前项目不应直接用于真实交易。

请勿提交真实密钥、个人信息、本地数据库、上传文件或运行日志。产品方案从 [docs/PRD.md](docs/PRD.md) 开始阅读。
