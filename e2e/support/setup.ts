import { expect, type Page } from '@playwright/test';
import { watchConsole } from './console.ts';
import type { Fixtures } from './fixtures.ts';
import { mockBackend } from './mockApi.ts';
import { serveRemotes, type RemoteName } from './remotes.ts';

/** 每个用例的准备：接口回固定数据、收集控制台问题，按需让某个子应用坏掉或变慢。 */
export async function prepare(
  page: Page,
  options: {
    fixtures?: Fixtures;
    failing?: RemoteName[];
    slow?: RemoteName[];
    stopped?: RemoteName[];
  } = {},
) {
  const problems = watchConsole(page);
  const remotes = await serveRemotes(page, {
    failing: options.failing,
    slow: options.slow,
    stopped: options.stopped,
  });
  const api = await mockBackend(page, options.fixtures);
  return {
    ...api,
    problems,
    restartRemotes: remotes.restart,
    /** 用例结束时核对：没有漏拦截的接口，控制台没有错误与警告。 */
    verify() {
      expect(api.unmocked, 'unmocked API requests').toStrictEqual([]);
      expect(problems, 'console problems').toStrictEqual([]);
    },
  };
}

/** 页面内容出现、加载状态都结束。 */
export async function settled(page: Page, heading: string) {
  await expect(
    page.getByRole('heading', { level: 1, name: heading }),
  ).toBeVisible();
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
}
