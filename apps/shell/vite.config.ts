import { defineAppConfig } from '@admin-web/config-vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  defineConfig,
  mergeConfig,
  type Plugin,
  type ProxyOptions,
} from 'vite';
import previewPorts from './preview-ports.json' with { type: 'json' };
import { parseRegistry } from './src/remotes/registry.ts';

/**
 * 子应用注册表（运行时配置，加子应用不用重新构建主应用）。构建时把 apps.json 写进产物：子应用在同源的
 * /remotes/<名称>/ 下，部署时可以替换这个文件。开发服务器给的是 apps.dev.json，直接指向各子应用的开发端口：
 * 开发时子应用的模块地址写的是全源，经不了同源路径。两份都先校验，不合法就报错。
 */
function appsRegistry(): Plugin {
  let root = '';
  const read = (file: string) => {
    const json = readFileSync(resolve(root, file), 'utf8');
    parseRegistry(JSON.parse(json));
    return json;
  };
  return {
    name: 'admin-web:apps-registry',
    configResolved(config) {
      root = config.root;
    },
    configureServer(server) {
      server.middlewares.use('/apps.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(read('apps.dev.json'));
      });
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'apps.json',
        source: read('apps.json'),
      });
    },
  };
}

/**
 * 预览时把 /remotes/<名称>/ 转给对应的子应用，和部署后由反向代理转发一样，用的是同一份构建产物。
 * 端口写在 preview-ports.json，与各子应用 vite.config.ts 的 previewPort 一致，浏览器测试也按它起预览服务。
 */
const remotesProxy: Record<string, ProxyOptions> = Object.fromEntries(
  Object.entries(previewPorts).map(([name, port]) => [
    `/remotes/${name}/`,
    {
      target: `http://localhost:${port}`,
      rewrite: (path: string) => path.slice(`/remotes/${name}`.length),
    },
  ]),
);

const app = defineAppConfig({
  name: 'shell',
  role: 'host',
  devPort: 8000,
  previewPort: 8001,
});

export default defineConfig((env) =>
  mergeConfig(app(env), {
    plugins: [appsRegistry()],
    preview: { proxy: remotesProxy },
  }),
);
