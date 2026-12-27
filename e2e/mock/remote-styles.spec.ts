import { expect, test } from '@playwright/test';
import { remotePath, REMOTES } from '../support/remotes.ts';
import { prepare, settled } from '../support/setup.ts';

const REMOTE_PATHS = REMOTES.map(remotePath);

test('opening a remote page keeps the shell theme: remotes bring only their own utilities', async ({
  page,
}) => {
  const run = await prepare(page);
  await page.goto('/dashboard');
  await settled(page, '工作台');
  // 主应用换主题的做法：样式入口里再引一个主题包，它的 :root 变量排在默认主题后面。这里在主应用样式之后补一条同样的变量。
  await page.addStyleTag({ content: ':root { --primary: rgb(1, 2, 3); }' });
  await page
    .getByRole('navigation')
    .getByRole('link', { name: '租户管理', exact: true })
    .click();
  await settled(page, '租户管理');

  const remoteSheets = await page.evaluate((paths) => {
    const links = [
      ...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
    ];
    return links
      .map((link) => new URL(link.href).pathname)
      .filter((href) => paths.some((path) => href.startsWith(path)));
  }, REMOTE_PATHS);
  // system 的工具类样式跟着它的 ./routes 进了页面。
  expect(
    remoteSheets.some((href) => href.startsWith(remotePath('system'))),
  ).toBe(true);
  for (const href of remoteSheets) {
    const css = await (await page.request.get(href)).text();
    // 主题变量与 Tailwind 的基础样式只由主应用加载一次。
    expect(css, href).not.toMatch(/--(primary|background|foreground):/);
    expect(css, href).not.toContain('@layer base');
  }
  expect(
    await page.evaluate(() =>
      getComputedStyle(document.documentElement)
        .getPropertyValue('--primary')
        .trim(),
    ),
  ).toBe('rgb(1, 2, 3)');
  run.verify();
});

test('remote builds carry no standalone page (it is only for development)', async ({
  request,
}) => {
  for (const path of REMOTE_PATHS) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(404);
    expect((await request.get(`${path}mf-manifest.json`)).ok(), path).toBe(
      true,
    );
  }
});
