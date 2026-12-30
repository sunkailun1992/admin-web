# 管理后台的镜像：前一个阶段构建出静态文件，后一个阶段是不以 root 运行的 nginx 加上这些文件。
# 页面、子应用与接口都从 8443 端口的 https 进来，接口由 nginx 转给网关；怎么转见 docker/nginx.conf，怎么部署见 README。
# 后一个阶段只拷文件、不跑命令，所以在一种架构上就能构建出两种架构的镜像。

FROM --platform=$BUILDPLATFORM node:26.5.0-trixie-slim@sha256:715e55e4b84e4bb0ff48e49b398a848f08e55daed8eb6a0ea1839ae53bc57583 AS build
# 物料清单也列这一阶段的：页面打包以后，后一个阶段里已经认不出用了哪些 npm 包。
ARG BUILDKIT_SBOM_SCAN_STAGE=true
ENV CI=1 HUSKY=0 TURBO_TELEMETRY_DISABLED=1
WORKDIR /src
# pnpm 用哪一版只写在 package.json 的 packageManager 里。
COPY package.json ./
RUN npm install --global --allow-scripts=pnpm "$(node -p 'require("./package.json").packageManager')"
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build && node scripts/assemble-site.mjs /site

FROM nginxinc/nginx-unprivileged:1.31-trixie@sha256:09b0d3eda2aa592d2487f284519419015cab010d7df16cd0fe224b585fc60eb6
# 网关在哪，写成 主机:端口。启动时由基础镜像的脚本填进模板，写到 /tmp：根文件系统可以是只读的，/tmp 要能写。
ENV ADMIN_WEB_GATEWAY=gateway:7100 \
    NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 \
    NGINX_ENVSUBST_OUTPUT_DIR=/tmp
COPY docker/nginx.conf docker/proxy.conf docker/headers.conf /etc/nginx/
COPY docker/gateway.conf.template /etc/nginx/templates/
COPY --from=build /site /usr/share/admin-web
EXPOSE 8443
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s \
    CMD ["curl", "--fail", "--silent", "--insecure", "--output", "/dev/null", "https://127.0.0.1:8443/healthz"]
