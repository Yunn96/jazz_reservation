import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Duplex } from 'node:stream';
import { once } from 'node:events';
import { createApp } from '../src/app.ts';
import type { Db } from '../src/db.ts';

// 포트를 열지 않고도 실제 Express 라우터를 통과시켜, 거절해야 할 요청이 DB 변경이나 결제사까지 가지 않는지 본다.
function client(demo = false, role: 'member' | 'admin' = 'member') {
  const calls: string[] = [];
  const db = {
    async query(sql: string, values: unknown[]) {
      if (sql.includes('FROM auth_sessions')) {
        calls.push('session');
        return { rows: [{ id: 'mine', name: '나', role }] };
      }
      if (sql.includes('FROM orders') && /(?:o\.)?user_id = \$2/.test(sql) && values[1] === 'mine') {
        calls.push('owned');
        return { rows: [] };
      }
      throw new Error('예상하지 않은 조회 또는 변경');
    },
  } as unknown as Db;
  const denied = async (): Promise<never> => { calls.push('gateway'); throw new Error('결제사 호출 금지'); };
  const toss = { clientKey: 'test', gateway: { confirm: denied, lookup: denied } };
  const server = createServer(createApp({ db, demo, clock: Date.now, toss }));
  const cookie = (demo ? 'jazz_demo_session=' : 'jazz_session=') + 'a'.repeat(64);

  async function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const output: Buffer[] = [];
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) { output.push(Buffer.from(chunk)); done(); },
    });
    const done = once(socket, 'finish');
    server.emit('connection', socket);
    const fields = { host: 'localhost', connection: 'close', 'content-type': 'application/json',
      'content-length': Buffer.byteLength(raw), ...headers };
    socket.push([
      `${body === undefined ? 'GET' : 'POST'} ${path} HTTP/1.1`,
      ...Object.entries(fields).map(([key, value]) => `${key}: ${value}`), '', raw,
    ].join('\r\n'));
    await done;
    socket.destroy();
    const [head, payload] = Buffer.concat(output).toString().split('\r\n\r\n');
    assert.match(head, /cache-control: no-store/i);
    return { status: Number(head.split(' ')[1]), body: JSON.parse(payload) };
  }
  return { calls, cookie, request };
}

test('세션 없는 요청은 주소와 본문에 사용자를 넣어도 개인정보·예약·결제에 접근하지 못한다', async () => {
  const { calls, request } = client();
  for (const path of ['/api/meetups', '/api/meetups/1', '/api/orders/example']) {
    assert.equal((await request(path + '?user=jisu')).status, 401);
  }
  for (const path of ['/api/meetups/1/apply', '/api/meetups/1/orders', '/api/payments/confirm', '/api/payments/example/check']) {
    assert.equal((await request(path, { user: 'jisu' })).status, 401);
  }
  assert.deepEqual(calls, []);
});

test('일반 모드의 초기화는 관리자도 불가하며 시연 모드의 일반 회원에게는 관리자 권한이 없다', async () => {
  const normal = client(false, 'admin');
  const demo = client(true);
  for (const path of ['/api/meetups/1/demo/reset', '/api/demo/hold-time']) {
    assert.equal((await normal.request(path, {}, { cookie: normal.cookie })).status, 404);
    assert.equal((await demo.request(path, {})).status, 401);
    assert.equal((await demo.request(path, { role: 'admin' }, { cookie: demo.cookie })).status, 403);
  }
  assert.deepEqual(normal.calls, []);
  assert.deepEqual(demo.calls, ['session', 'session']);
});

test('다른 사람의 주문을 읽거나 승인·재확인할 수 없으며 결제사를 호출하지 않는다', async () => {
  const { request, cookie, calls } = client();
  const hidden = { status: 404, body: { outcome: 'unknown_order' } };
  assert.deepEqual(await request('/api/orders/foreign?user=jisu', undefined, { cookie }), hidden);
  assert.deepEqual(await request('/api/payments/confirm', { orderId: 'foreign', paymentKey: 'fake', amount: 25000, user: 'jisu' }, { cookie }), hidden);
  assert.deepEqual(await request('/api/payments/foreign/check', { user: 'jisu' }, { cookie }), hidden);
  assert.deepEqual(calls, ['session', 'owned', 'session', 'owned', 'session', 'owned']);
});

test('다른 출처에서 보낸 요청과 웹 폼 요청은 변경 전에 거절한다', async () => {
  const { request, cookie, calls } = client();
  assert.equal((await request('/api/auth/logout', {}, { cookie, origin: 'https://example.invalid' })).status, 403);
  assert.equal((await request('/api/meetups/1/apply', {}, { cookie, 'content-type': 'text/plain' })).status, 415);
  assert.deepEqual(calls, []);
});
