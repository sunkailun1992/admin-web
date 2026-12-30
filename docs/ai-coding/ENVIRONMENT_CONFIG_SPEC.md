# GitHub 前端环境配置规范

代码只保留 main 长期分支；实际构建、后端地址和部署环境独立选择，不能由分支名推断已部署。

## 前端边界

前端不直接连接 Nacos，不保存 Nacos 地址、namespace、数据库、Redis、MQ、对象存储私钥或生产密钥。后端连接与业务配置由对应 Java 服务和其独立 Nacos 环境管理；不要在前端创建 Java profile、DDL 或复制后端公共工具。

## Vite / React 构建入口

- 只有一套构建配置，不分 dev、test、prod。每个应用（`apps/*`）有自己的一份 `.env`，`pnpm dev`、`pnpm build`、预览与测试都用它；本机要改就放 `.env.local`（不进 Git），流水线用同名环境变量盖过去。
- `VITE_` 开头的进浏览器包，只能放可公开的构建变量：`VITE_RELEASE_VERSION`、`VITE_TRAFFIC_LANE`，只用来在浏览器里辨认是哪一次构建（网关收到这两个头就删掉，走不走灰度由网关按登录用户定）；浏览器包内变量不可作为 secret。`ADMIN_WEB_GATEWAY_URL` 只给开发与预览代理，不进前端代码。
- 同一份产物部署到哪里都能用：接口与页面同源，子应用在同源的 `/remotes/<名称>/` 下（清单是 `apps/shell/apps.json`，写进产物，部署时可以替换）。`apps/shell/apps.dev.json` 只给开发服务器用，指向各子应用的开发端口，与部署到哪个环境无关。
- 镜像（根目录 `Dockerfile`）里只有页面与 nginx，运行时的变量只有 `ADMIN_WEB_GATEWAY`（网关的 `主机:端口`），证书挂进去；要转发的前缀改了，`docker/nginx.conf` 与 `packages/config-vite/src/proxy.ts` 一起改。
- 本地网关默认 http://localhost:7100；页面与接口同源，请求客户端不设 baseURL，不把本机地址写入页面。当前用户中心 `/auth/**` 不追加 `/user` 前缀。
- 个人 RAG 网关路径与后端保持 `/api/rag/**`，不追加 `/rag`；message 沿用自己的模块前缀 `/message`，不能批量改写各应用的接口前缀。
- 后端 Nacos SDK/Console/gRPC 端口和私有连接文件属于后端服务，不写入前端环境文件。

## 验证与发布

- 网关地址按实际部署配置；不能把公司地址或业务配置复制到个人入口。
- 前端展示、隐藏按钮和请求头不能替代后端身份、租户、权限与文件访问控制。
- 测试使用假配置、mock/stub 和明确测试环境；普通测试不连接真实后端或生产环境。
- 构建成功、部署和真实环境验收分别报告；新建分支不等于已有自动部署。
- 本仓 CI/自动化入口以实际 workflow 为准，不继承公司 GitLab/Jenkins lane。
