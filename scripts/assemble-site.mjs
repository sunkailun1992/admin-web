// 把构建好的各应用拼成一个静态站点：主应用在根下，apps/shell/apps.json 登记的子应用在 remotes/<名称>/。
// 镜像里的站点就是它拼的（Dockerfile）；要放到别的静态服务器上，也用它。
// 用法：先 pnpm build，再 node scripts/assemble-site.mjs <目录>
import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 构建报告，运行时用不到。
const REPORTS = new Set(['mf-stats.json', '.vite']);

export function assembleSite(root, site) {
  if (existsSync(site) && readdirSync(site).length)
    throw new Error(`${site} 不是空的：以前拼的文件不能混进来，换一个目录`);
  const remotes = JSON.parse(
    readFileSync(join(root, 'apps/shell/apps.json'), 'utf8'),
  );
  const parts = [
    { name: 'shell', entry: 'index.html', target: site },
    ...remotes.map(({ name }) => ({
      name,
      entry: 'mf-manifest.json',
      target: join(site, 'remotes', name),
    })),
  ];
  for (const { name, entry } of parts)
    if (!existsSync(join(root, 'apps', name, 'dist', entry)))
      throw new Error(`${name} 还没有构建，先跑 pnpm build`);
  for (const { name, target } of parts)
    cpSync(join(root, 'apps', name, 'dist'), target, {
      recursive: true,
      filter: (path) => !REPORTS.has(basename(path)),
    });
}

if (import.meta.main) {
  const [site] = process.argv.slice(2);
  if (!site) {
    console.error('用法：node scripts/assemble-site.mjs <目录>');
    process.exit(2);
  }
  assembleSite(fileURLToPath(new URL('..', import.meta.url)), site);
}
