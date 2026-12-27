import type { Page } from '@playwright/test';

export const REMOTES = ['system', 'message', 'ai', 'rag'] as const;
export type RemoteName = (typeof REMOTES)[number];

/** 子应用在主应用同源下的目录（apps/shell/apps.json 写的地址）；预览时由主应用转给各子应用的预览服务。 */
export const remotePath = (name: RemoteName) => `/remotes/${name}/`;

const manifest = (name: RemoteName) => `**${remotePath(name)}mf-manifest.json`;

/**
 * 子应用照主应用构建出来的清单加载，与部署后一样，这里只用来制造故障：
 * failing 的清单回 503；slow 的清单一直不回（测“很慢”）；stopped 的清单连接被拒，直到调用返回的 restart。
 */
export async function serveRemotes(
  page: Page,
  options: {
    failing?: RemoteName[];
    slow?: RemoteName[];
    stopped?: RemoteName[];
  } = {},
): Promise<{ restart: () => void }> {
  for (const name of options.slow ?? [])
    await page.route(
      manifest(name),
      // 不回也不放行：请求一直挂着，直到页面关闭。
      () => new Promise<void>(() => {}),
    );
  let running = false;
  for (const name of options.stopped ?? [])
    await page.route(manifest(name), (route) =>
      running ? route.fallback() : route.abort('connectionrefused'),
    );
  for (const name of options.failing ?? [])
    await page.route(manifest(name), (route) =>
      route.fulfill({ status: 503, body: 'Service Unavailable' }),
    );
  return {
    restart: () => {
      running = true;
    },
  };
}
