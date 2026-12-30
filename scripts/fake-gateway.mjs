// 核对镜像时顶替网关（scripts/check-image.mjs 把它放进容器里跑）：平常把收到的请求原样报回来；
// /api/check/ 下面的几个用来看中间那一层有没有把内容攒着、装不装得下长的响应头、等不等得了。
import { createServer } from 'node:http';
import { hostname } from 'node:os';

/** 流的编号 → 放行第二段。 */
const releases = new Map();
/** 上传的编号 → 已经收到的字节数。 */
const received = new Map();

const answer = (response, body) => {
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(body));
};

const checks = {
  // 先给一段；有人来放行，才给第二段。
  '/api/check/stream'({ id, response }) {
    response.setHeader('Content-Type', 'text/event-stream');
    response.write('data: first\n\n');
    releases.set(id, () => response.end('data: second\n\n'));
  },
  '/api/check/release'({ id, response }) {
    releases.get(id)();
    answer(response, {});
  },
  '/api/check/upload'({ id, request, response }) {
    received.set(id, 0);
    request.on('data', (chunk) =>
      received.set(id, received.get(id) + chunk.length),
    );
    request.on('end', () => answer(response, { bytes: received.get(id) }));
  },
  '/api/check/received'({ id, response }) {
    answer(response, { bytes: received.get(id) ?? 0 });
  },
  // nginx 缺省等一分钟，过了它才回。
  '/api/check/quiet'({ response }) {
    setTimeout(() => answer(response, {}), 65_000);
  },
  // 注销时网关回的地址带着身份令牌，很长。
  '/api/check/logout'({ response }) {
    response.statusCode = 202;
    response.setHeader(
      'Location',
      `https://id.example.test/logout?id_token_hint=${'t'.repeat(10_000)}`,
    );
    response.end();
  },
};

createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://gateway');
  // 网关走 https 时自己会带的两个头。
  response.setHeader(
    'Strict-Transport-Security',
    'max-age=31536000 ; includeSubDomains',
  );
  response.setHeader('X-Frame-Options', 'DENY');
  if (checks[pathname]) {
    checks[pathname]({ id: searchParams.get('id'), request, response });
    return;
  }
  request.resume();
  answer(response, {
    gateway: hostname(),
    method: request.method,
    url: request.url,
    headers: request.headers,
    // 让回答长到值得压缩。
    padding: ' '.repeat(4096),
  });
}).listen(7100);
