// 核对构建好的镜像：照部署时的限制（根文件系统只读、不以 root 运行、去掉全部能力）真起一份，后面接一个顶替网关的
// 进程，逐条看它给什么、转什么。
// 用法：node scripts/check-image.mjs <镜像> [命令 参数…]。给了命令，就在最后带着 ADMIN_WEB_E2E_URL 跑它，CI 用它对着
// 镜像跑固定数据一组浏览器测试。要有 Docker 与 openssl。
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  API_PROXY_PREFIXES,
  GATEWAY_PREFIXES,
} from '../packages/config-vite/src/proxy.ts';

const [image, ...command] = process.argv.slice(2);
if (!image) {
  console.error('用法：node scripts/check-image.mjs <镜像> [命令 参数…]');
  process.exit(2);
}

const root = fileURLToPath(new URL('..', import.meta.url));
const run = promisify(execFile);
const docker = async (...args) => (await run('docker', args)).stdout.trim();
/** 容器的日志：访问的在 stdout，出错的在 stderr。 */
const logs = (container, ...options) =>
  run('docker', ['logs', ...options, container]);

// 浏览器打开页面时带的 Accept。
const PAGE = { Accept: 'text/html,application/xhtml+xml' };
const MIB = 1 << 20;
/** Keycloak 登录完跳回来的地址，里面的授权码不能进日志。 */
const CALLBACK = '/login/oauth2/code/keycloak?state=s&code=not-for-the-log';
const id = `admin-web-check-${process.pid}`;
const tlsDirectory = mkdtempSync(join(tmpdir(), 'admin-web-tls-'));
const containers = [];
/** 签过的证书，核对时信它们。 */
const trusted = [];
let port;
// 有没过的，或者准备的那几步就没走完，最后把容器的日志打出来。
let failed = true;

/** 一条核对。 */
const check = (title, body, options = {}) =>
  test(title, options, async () => {
    try {
      await body();
    } catch (error) {
      failed = true;
      throw error;
    }
  });

/** 等一个事件。内容被中间攒着时它一直不来，等满一分钟就算没过。 */
const event = (emitter, name, patience = 60_000) =>
  once(emitter, name, { signal: AbortSignal.timeout(patience) });

/** 反复问到成立为止，一分钟都不成立就算没过。 */
async function until(probe) {
  const end = Date.now() + 60_000;
  for (;;) {
    const found = await probe();
    if (found) return found;
    assert.ok(Date.now() < end, `一分钟都没有等到：${probe}`);
    await pause(200);
  }
}

/**
 * 这台机器的网卡，IPv6 地址都查完重了没有。刚起来的容器，它在这边的那块网卡要一两秒才查完；查完那一下 Chromium
 * 当成换了网络，把 HTTP/2 的连接整条关掉，正在传的请求都断（ERR_NETWORK_CHANGED）。每行第五项是标志，0x40 是还在查；
 * 不是 Linux 的没有这个文件。
 */
const addressesSettled = () =>
  !existsSync('/proc/net/if_inet6') ||
  readFileSync('/proc/net/if_inet6', 'utf8')
    .split('\n')
    .every((line) => !(parseInt(line.trim().split(/\s+/)[4], 16) & 0x40));

/** 每次都新开连接，证书照常核对。 */
const connection = (on = port) => ({
  host: '127.0.0.1',
  port: on,
  servername: 'localhost',
  ca: trusted,
  agent: false,
});

async function read(response) {
  return {
    status: response.statusCode,
    headers: response.headers,
    names: response.rawHeaders.filter((_, index) => index % 2 === 0),
    text: Buffer.concat(await response.toArray()).toString(),
  };
}

async function send(path, { method = 'GET', headers = {}, on, patience } = {}) {
  const request = https.request({ ...connection(on), path, method, headers });
  request.end();
  const [response] = await event(request, 'response', patience);
  return read(response);
}

const json = async (path, options) =>
  JSON.parse((await send(path, options)).text);
const isPage = ({ status, headers, text }) =>
  status === 200 &&
  headers['content-type'].startsWith('text/html') &&
  text.includes('<div id="root">');

/** 文件名里带内容哈希的脚本，两处各一个：首页引用的、子应用清单里写着的。 */
async function hashedFiles() {
  const { text } = await send('/', { headers: PAGE });
  const { exposes } = await json('/remotes/system/mf-manifest.json');
  return [
    text.match(/"(\/assets\/[^"]+\.js)"/)[1],
    `/remotes/system/${exposes[0].assets.js.sync[0]}`,
  ];
}

/** 签一张证书，写到容器挂着的那两个文件里，返回它的指纹。 */
async function certificate() {
  const [cert, key] = ['cert.pem', 'key.pem'].map((file) =>
    join(tlsDirectory, file),
  );
  await run('openssl', [
    ...['req', '-x509', '-nodes', '-newkey', 'ec'],
    ...['-pkeyopt', 'ec_paramgen_curve:prime256v1', '-days', '2'],
    ...['-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
    ...['-keyout', key, '-out', cert],
  ]);
  // 容器里的用户不是这台机器上的用户，也要读得到。
  chmodSync(tlsDirectory, 0o755);
  chmodSync(key, 0o644);
  trusted.push(readFileSync(cert, 'utf8'));
  const { stdout } = await run('openssl', [
    ...['x509', '-in', cert, '-noout', '-fingerprint', '-sha256'],
  ]);
  return stdout.trim().split('=')[1];
}

/** 起一份镜像，返回它在这台机器上的端口。 */
async function startWeb(name, gateway) {
  containers.push(`${id}-${name}`);
  await docker(
    ...['run', '--detach', '--name', `${id}-${name}`, '--network', id],
    ...['--read-only', '--tmpfs', '/tmp:size=16m,mode=1777'],
    ...['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'],
    ...['--volume', `${tlsDirectory}:/etc/nginx/tls:ro`],
    ...['--publish', '127.0.0.1::8443'],
    ...(gateway ? ['--env', `ADMIN_WEB_GATEWAY=${gateway}`] : []),
    image,
  );
  const address = await docker('port', `${id}-${name}`, '8443/tcp');
  return Number(address.split(':').at(-1));
}

/** 起一个顶替网关的容器，用的是 Dockerfile 里构建那一步的 Node 镜像。 */
async function startGateway(name, alias = 'gateway') {
  const [, node] = readFileSync(join(root, 'Dockerfile'), 'utf8').match(
    /^FROM .*\b(node:\S+) AS build$/m,
  );
  containers.push(`${id}-${name}`);
  await docker(
    ...['run', '--detach', '--name', `${id}-${name}`, '--hostname', name],
    ...['--network', id, '--network-alias', alias],
    ...[
      '--volume',
      `${join(root, 'scripts/fake-gateway.mjs')}:/gateway.mjs:ro`,
    ],
    ...[node, 'node', '/gateway.mjs'],
  );
}

/** 等到经镜像问得到名叫 name 的那个网关。刚起来的容器还没在听，连不上就再问。 */
const answers = (name, on) =>
  until(async () => {
    const { status, text } = await send('/api/ready', { on }).catch(() => ({}));
    return status === 200 && JSON.parse(text).gateway === name;
  });

before(async () => {
  await certificate();
  await docker('network', 'create', id);
  port = await startWeb('web');
  failed = false;
});

after(async () => {
  if (failed)
    for (const container of containers) {
      const { stdout, stderr } = await logs(container, '--tail', '60').catch(
        (error) => error,
      );
      console.log(`---- ${container} 的日志\n${stdout}${stderr}`);
    }
  await docker('rm', '--force', '--volumes', ...containers).catch(() => {});
  await docker('network', 'rm', id).catch(() => {});
  rmSync(tlsDirectory, { recursive: true });
});

check('the image runs as an ordinary user', async () => {
  const user = await docker(
    ...['image', 'inspect', '--format', '{{.Config.User}}', image],
  );
  assert.match(user, /^[1-9]\d*(:\d+)?$/);
});

check('the container is healthy before there is a gateway', async () => {
  await until(async () => {
    const health = await docker(
      ...['inspect', '--format', '{{.State.Health.Status}}', `${id}-web`],
    );
    assert.notEqual(health, 'unhealthy');
    return health === 'healthy';
  });
  // 登录回调也走一遍：出错时记的那一行不能带着授权码，后面看日志的那一条一起核对。
  for (const path of ['/api/ready', CALLBACK])
    assert.equal((await send(path)).status, 502, path);
});

check('the front page and every registered remote are there', async () => {
  assert.ok(isPage(await send('/', { headers: PAGE })));
  const apps = await json('/apps.json');
  assert.deepEqual(
    apps,
    JSON.parse(readFileSync(join(root, 'apps/shell/apps.json'), 'utf8')),
  );
  for (const { entry } of apps) {
    const { path, name } = (await json(entry)).metaData.remoteEntry;
    const { pathname } = new URL(join(path, name), `https://localhost${entry}`);
    const { status, headers } = await send(pathname);
    assert.equal(status, 200, pathname);
    assert.match(headers['content-type'], /javascript/);
  }
});

check('page addresses open the app, missing files are not found', async () => {
  for (const path of [
    '/dashboard',
    '/system/tenant',
    '/rag-knowledge/graph?x=1',
    '/login?error',
  ])
    assert.ok(isPage(await send(path, { headers: PAGE })), path);
  for (const path of [
    '/assets/missing.js',
    '/remotes/system/assets/missing.js',
    '/remotes/system/missing.json',
    '/remotes/system/',
    '/remotes/missing/mf-manifest.json',
    '/.well-known/openid-configuration',
    // 构建报告不带进镜像。
    '/remotes/system/mf-stats.json',
  ])
    assert.equal((await send(path, { headers: PAGE })).status, 404, path);
});

check('only files with a hash in their name are kept for long', async () => {
  for (const path of await hashedFiles()) {
    const { status, headers } = await send(path);
    assert.equal(status, 200, path);
    assert.equal(
      headers['cache-control'],
      'public, max-age=31536000, immutable',
      path,
    );
  }
  assert.equal(
    (await send('/assets/missing.js')).headers['cache-control'],
    undefined,
  );
  for (const path of [
    '/',
    '/dashboard',
    '/apps.json',
    '/remoteEntry.js',
    '/remotes/rag/mf-manifest.json',
  ]) {
    const { headers } = await send(path, { headers: PAGE });
    assert.equal(headers['cache-control'], 'no-cache', path);
    const again = await send(path, {
      headers: { ...PAGE, 'If-None-Match': headers.etag },
    });
    assert.equal(again.status, 304, path);
  }
});

check('pages carry the security headers and no HSTS', async () => {
  for (const path of [
    '/',
    ...(await hashedFiles()),
    '/apps.json',
    '/remotes/ai/mf-manifest.json',
    '/assets/missing.js',
    '/.well-known/openid-configuration',
  ]) {
    const { headers } = await send(path, { headers: PAGE });
    assert.equal(headers['x-frame-options'], 'DENY', path);
    assert.equal(headers['x-content-type-options'], 'nosniff', path);
    assert.equal(
      headers['referrer-policy'],
      'strict-origin-when-cross-origin',
      path,
    );
    assert.equal(
      headers['content-security-policy'],
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
      path,
    );
    assert.equal(headers['strict-transport-security'], undefined, path);
    assert.equal(headers.server, 'nginx', path);
  }
});

check('scripts are compressed', async () => {
  const [script] = await hashedFiles();
  // 前面再接一层代理时，请求里会有 Via。
  for (const extra of [{}, { Via: '1.1 front' }]) {
    const { headers } = await send(script, {
      headers: { 'Accept-Encoding': 'gzip', ...extra },
    });
    assert.equal(headers['content-encoding'], 'gzip');
    assert.equal(headers.vary, 'Accept-Encoding');
  }
});

check('a gateway that comes up later is found', async () => {
  await startGateway('first');
  await answers('first');
});

check('API requests go to the gateway, opening a page does not', async () => {
  for (const prefix of API_PROXY_PREFIXES)
    for (const path of [prefix, `${prefix}/a%2Fb/c?d=%20e`]) {
      for (const method of ['GET', 'POST', 'DELETE']) {
        const seen = await json(path, { method });
        assert.deepEqual([seen.method, seen.url], [method, path]);
        // 没有要求用完就断，和网关的连接接着用。
        assert.equal(seen.headers.connection, undefined);
      }
      assert.ok(isPage(await send(path, { headers: PAGE })), path);
    }
  // 登录入口、Keycloak 回调与注销归网关，浏览器打开也是；给 MCP 客户端看的资源说明也在网关。
  for (const prefix of [
    ...GATEWAY_PREFIXES,
    '/.well-known/oauth-protected-resource',
  ])
    for (const path of [prefix, `${prefix}/x?y=1`])
      assert.equal((await json(path, { headers: PAGE })).url, path);
  // 只是开头一样的不归网关，不管是不是浏览器打开的。
  for (const path of ['/apidocs', '/messages', '/login', '/logout-done'])
    for (const headers of [PAGE, {}])
      assert.ok(isPage(await send(path, { headers })), path);
});

check('forwarding headers from the client are not believed', async () => {
  const forged = {
    Forwarded: 'for=203.0.113.9;host=evil.test;proto=http',
    'X-Forwarded-For': '203.0.113.9',
    'X-Forwarded-Host': 'evil.test',
    'X-Forwarded-Port': '1',
    'X-Forwarded-Prefix': '/evil',
    'X-Forwarded-Proto': 'http',
    'X-Real-IP': '203.0.113.9',
  };
  for (const [host, publicPort] of [
    ['admin.example.test', '443'],
    ['admin.example.test:10443', '10443'],
    ['[::1]', '443'],
    ['[::1]:10443', '10443'],
  ])
    for (const path of ['/api/x', '/oauth2/authorization/keycloak']) {
      const { headers } = await json(path, {
        headers: { ...forged, Host: host, 'X-Tenant-Id': '100' },
      });
      assert.equal(headers.host, host);
      assert.equal(headers['x-forwarded-host'], host);
      assert.equal(headers['x-forwarded-port'], publicPort, host);
      assert.equal(headers['x-forwarded-proto'], 'https');
      assert.match(headers['x-forwarded-for'], /^\d+\.\d+\.\d+\.\d+$/);
      assert.equal(headers['x-real-ip'], headers['x-forwarded-for']);
      assert.equal(headers.forwarded, undefined);
      assert.equal(headers['x-forwarded-prefix'], undefined);
      assert.doesNotMatch(JSON.stringify(headers), /203\.0\.113\.9|evil/);
      // 别的头照常过去。
      assert.equal(headers['x-tenant-id'], '100');
    }
});

check('answers of the gateway come back as they are, but HSTS', async () => {
  const { headers, names } = await send('/api/x', {
    headers: { 'Accept-Encoding': 'gzip' },
  });
  assert.equal(headers['strict-transport-security'], undefined);
  assert.equal(headers['content-security-policy'], undefined);
  assert.equal(
    names.filter((name) => name.toLowerCase() === 'x-frame-options').length,
    1,
  );
  assert.equal(headers['content-encoding'], 'gzip');
  const logout = await send('/api/check/logout', { method: 'POST' });
  assert.equal(logout.status, 202);
  assert.match(
    logout.headers.location,
    /^https:\/\/id\.example\.test\/.{10000}/,
  );
});

check('a stream is passed on piece by piece', async () => {
  const request = https.get({
    ...connection(),
    path: '/api/check/stream?id=stream',
    headers: { Accept: 'text/event-stream', 'Accept-Encoding': 'gzip' },
  });
  const [response] = await event(request, 'response');
  // 收到第一段才放行第二段。先让它停住，不然放行时到的那一段没有人接。
  const [first] = await event(response, 'data');
  response.pause();
  assert.equal(first.toString(), 'data: first\n\n');
  await send('/api/check/release?id=stream');
  assert.equal((await read(response)).text, 'data: second\n\n');
});

/** 开始一次上传，先只写一块；说好的总长是 length。 */
function upload(name, length) {
  const request = https.request({
    ...connection(),
    path: `/api/check/upload?id=${name}`,
    method: 'POST',
    headers: { 'Content-Length': length },
  });
  request.write(Buffer.alloc(MIB));
  return request;
}
const arrived = (name) =>
  until(async () => (await json(`/api/check/received?id=${name}`)).bytes > 0);

check('an upload is passed on while it is still arriving', async () => {
  // 比容器的 /tmp 大：中间落盘的话装不下。
  const request = upload('whole', 32 * MIB);
  const answered = event(request, 'response');
  await arrived('whole');
  for (let sent = 1; sent < 32; sent += 1)
    if (!request.write(Buffer.alloc(MIB))) await event(request, 'drain');
  request.end();
  const [response] = await answered;
  assert.deepEqual(JSON.parse((await read(response)).text), {
    bytes: 32 * MIB,
  });
});

check(
  'the largest upload of the gateway fits, a larger body does not',
  async () => {
    const fits = upload('fits', 1024 * MIB);
    fits.on('error', () => {}); // 传到一半就不传了
    await arrived('fits');
    fits.destroy();
    const refused = upload('refused', 2048 * MIB);
    const [response] = await event(refused, 'response');
    refused.destroy();
    assert.equal(response.statusCode, 413);
  },
);

check('plain http is sent to https at the same address', async () => {
  const request = http.get({
    host: '127.0.0.1',
    port,
    path: '/system/tenant?x=1',
    headers: { Host: 'admin.example.test:10443' },
    agent: false,
  });
  const [response] = await event(request, 'response');
  const { status, headers } = await read(response);
  assert.equal(status, 302);
  assert.equal(
    headers.location,
    'https://admin.example.test:10443/system/tenant?x=1',
  );
});

check('HTTP/2 is spoken', async () => {
  const session = http2.connect(`https://localhost:${port}`, connection());
  const request = session.request({ ':path': '/api/x' });
  const text = Buffer.concat(await request.toArray()).toString();
  session.close();
  assert.equal(
    JSON.parse(text).headers['x-forwarded-host'],
    `localhost:${port}`,
  );
});

check('an HTTP/2 upload is not held to 64 KB at a time', async () => {
  // Node 的客户端看不到对面许一个流先发多少，这里自己收发帧：说要传 32 MB，紧跟着发一个 PING。
  // 收到回的 PING 时，许多少已经都说过了。
  const frame = (type, flags, stream, payload) =>
    Buffer.concat([
      Buffer.from([0, payload.length >> 8, payload.length & 0xff]),
      Buffer.from([type, flags, 0, 0, 0, stream]),
      payload,
    ]);
  const field = (name, value) => [
    ...[0, name.length, ...Buffer.from(name)],
    ...[value.length, ...Buffer.from(value)],
  ];
  const socket = tls.connect({ ...connection(), ALPNProtocols: ['h2'] });
  socket.setTimeout(60_000, () => socket.destroy(new Error('一分钟没有回话')));
  await event(socket, 'secureConnect');
  socket.write(
    Buffer.concat([
      Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'),
      frame(4, 0, 0, Buffer.alloc(0)), // SETTINGS
      frame(
        ...[1, 4, 1], // HEADERS，头到此为止，内容还在后面
        Buffer.from([
          ...field(':method', 'POST'),
          ...field(':scheme', 'https'),
          ...field(':authority', 'localhost'),
          ...field(':path', '/api/check/upload?id=window'),
          ...field('content-length', `${32 * MIB}`),
        ]),
      ),
      frame(6, 0, 0, Buffer.alloc(8)), // PING
    ]),
  );
  let allowed = 65_535;
  let rest = Buffer.alloc(0);
  let answered = false;
  for await (const chunk of socket) {
    rest = Buffer.concat([rest, chunk]);
    while (rest.length >= 9 && rest.length >= 9 + rest.readUIntBE(0, 3)) {
      const end = 9 + rest.readUIntBE(0, 3);
      const [type, stream] = [rest[3], rest.readUInt32BE(5)];
      const payload = rest.subarray(9, end);
      rest = rest.subarray(end);
      // SETTINGS 的第 4 项是每个流开头许发多少，WINDOW_UPDATE 是另外再许多少。
      if (type === 4)
        for (let at = 0; at < payload.length; at += 6)
          if (payload.readUInt16BE(at) === 4)
            allowed = payload.readUInt32BE(at + 2);
      if (type === 8 && stream === 1) allowed += payload.readUInt32BE(0);
      if (type === 6) answered = true;
    }
    if (answered) break;
  }
  assert.ok(answered, '没等到回的 PING，连接就断了');
  assert.ok(allowed >= MIB / 2, `只许先发 ${allowed} 字节`);
});

check('a client that only speaks TLS 1.1 is turned away', async () => {
  const socket = tls.connect({
    ...connection(),
    minVersion: 'TLSv1.1',
    maxVersion: 'TLSv1.1',
    ciphers: 'DEFAULT:@SECLEVEL=0',
  });
  const [error] = await event(socket, 'error').catch((reason) => [reason]);
  socket.destroy();
  assert.equal(error.code, 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION');
});

check('the log has the path, not the query', async () => {
  await send(CALLBACK);
  const log = await until(async () => {
    const { stdout, stderr } = await logs(`${id}-web`);
    // 网关还没起来时的那一次，和刚才这一次。
    const both = [502, 200].every((status) =>
      stdout.includes(`"GET /login/oauth2/code/keycloak HTTP/1.1" ${status}`),
    );
    return both && stdout + stderr;
  });
  assert.doesNotMatch(log, /not-for-the-log|healthz/);
});

check('a new certificate is used from the next connection on', async () => {
  const served = async () => {
    const socket = tls.connect(connection());
    await event(socket, 'secureConnect');
    const { fingerprint256 } = socket.getPeerCertificate();
    socket.destroy();
    return fingerprint256;
  };
  const old = await served();
  const fresh = await certificate();
  assert.notEqual(fresh, old);
  assert.equal(await served(), fresh);
});

/** 网关过了一分钟才回的那个请求，趁跑给的命令时等它。 */
let quiet;

check('a gateway that moved to another address is found again', async () => {
  // 先起第二个再拿掉第一个，两个的地址就一定不同。
  await startGateway('second');
  await docker('rm', '--force', `${id}-first`);
  await answers('second');
  quiet = send('/api/check/quiet', { patience: 120_000 }).catch((error) => ({
    error,
  }));
});

check('the gateway can be given as an address', async () => {
  // 它不叫 gateway，照给的地址才找得到。
  await startGateway('third', 'third');
  const address = await docker(
    ...['inspect', `${id}-third`, '--format'],
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
  );
  await answers('third', await startWeb('by-address', `${address}:7100`));
});

check(
  'the given command passes against the image',
  async () => {
    await until(addressesSettled);
    const child = spawn(command[0], command.slice(1), {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, ADMIN_WEB_E2E_URL: `https://localhost:${port}` },
    });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
  },
  { skip: !command.length },
);

check('an answer that takes more than a minute still arrives', async () => {
  const { status, error } = await quiet;
  assert.equal(status, 200, error);
});
