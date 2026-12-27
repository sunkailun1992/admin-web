import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// 子应用在 apps/shell 登记三份：apps.json（上线）、apps.dev.json（开发）、preview-ports.json（预览与浏览器测试）。
// 漏一份就有一种情形加载不到它，那时的报错只会说清单取不到；这里直接指出漏的是哪一份、哪个端口对不上。
const root = fileURLToPath(new URL('../..', import.meta.url));
const registry = (file) =>
  JSON.parse(readFileSync(join(root, 'apps/shell', file), 'utf8'));

/** 子应用 → 它自己的 vite.config.ts 里写的端口。 */
const remotes = Object.fromEntries(
  readdirSync(join(root, 'apps')).flatMap((app) => {
    const file = join(root, 'apps', app, 'vite.config.ts');
    const config = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (!/role:\s*'remote'/.test(config)) return [];
    const port = (key) =>
      Number(config.match(new RegExp(`${key}:\\s*(\\d+)`))?.[1]);
    return [[app, { dev: port('devPort'), preview: port('previewPort') }]];
  }),
);
const names = Object.keys(remotes).sort();

test('every remote is registered for production, development and preview', () => {
  assert.ok(names.length >= 4, `只找到子应用 ${names.join('、')}`);
  for (const file of ['apps.json', 'apps.dev.json'])
    assert.deepEqual(
      registry(file)
        .map(({ name }) => name)
        .sort(),
      names,
      `apps/shell/${file} 登记的子应用与 apps/ 下的不一致`,
    );
  assert.deepEqual(
    Object.keys(registry('preview-ports.json')).sort(),
    names,
    'apps/shell/preview-ports.json 登记的子应用与 apps/ 下的不一致',
  );
});

test('registered addresses and ports match each remote', () => {
  for (const { name, entry } of registry('apps.json'))
    assert.equal(entry, `/remotes/${name}/mf-manifest.json`);
  for (const { name, entry } of registry('apps.dev.json'))
    assert.equal(
      entry,
      `http://localhost:${remotes[name]?.dev}/mf-manifest.json`,
      `apps.dev.json 里 ${name} 的地址与它的 devPort 不一致`,
    );
  for (const [name, port] of Object.entries(registry('preview-ports.json')))
    assert.equal(
      port,
      remotes[name]?.preview,
      `preview-ports.json 里 ${name} 的端口与它的 previewPort 不一致`,
    );
});
