import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { assembleSite } from '../assemble-site.mjs';

/** 在临时目录里摆出一个构建好的仓库，返回它与要拼到的目录。 */
function repository(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'admin-web-site-'));
  t.after(() => rmSync(root, { recursive: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, site: join(root, 'site') };
}

const registry = (...names) =>
  JSON.stringify(
    names.map((name) => ({ name, entry: `/remotes/${name}/mf-manifest.json` })),
  );
const listed = (directory) =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name).slice(directory.length + 1),
    )
    .sort();

const built = {
  'apps/shell/apps.json': registry('system', 'rag'),
  'apps/shell/dist/index.html': '<div id="root"></div>',
  'apps/shell/dist/assets/index-1.js': '',
  'apps/shell/dist/mf-stats.json': '{}',
  'apps/shell/dist/.vite/manifest.json': '{}',
  'apps/system/dist/mf-manifest.json': '{}',
  'apps/system/dist/mf-stats.json': '{}',
  'apps/system/dist/assets/routes-1.js': '',
  'apps/rag/dist/mf-manifest.json': '{}',
  // 没有登记的不带。
  'apps/draft/dist/mf-manifest.json': '{}',
};

test('the site has the shell at its root and every registered remote below it, without build reports', (t) => {
  const { root, site } = repository(t, built);
  assembleSite(root, site);
  assert.deepEqual(listed(site), [
    'assets/index-1.js',
    'index.html',
    'remotes/rag/mf-manifest.json',
    'remotes/system/assets/routes-1.js',
    'remotes/system/mf-manifest.json',
  ]);
});

test('an app that was not built is named', (t) => {
  for (const [missing, name] of [
    ['apps/rag/dist/mf-manifest.json', 'rag'],
    ['apps/shell/dist/index.html', 'shell'],
  ]) {
    const files = { ...built };
    delete files[missing];
    const { root, site } = repository(t, files);
    assert.throws(() => assembleSite(root, site), new RegExp(`${name} .*构建`));
  }
});

test('files of an earlier site are not mixed in', (t) => {
  const { root, site } = repository(t, { ...built, 'site/old.js': '' });
  assert.throws(() => assembleSite(root, site), /不是空的/);
  assert.deepEqual(listed(site), ['old.js']);
});
