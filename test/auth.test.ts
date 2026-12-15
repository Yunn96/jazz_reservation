import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { at, startTestServer } from './helpers.ts';
import { startFakeToss } from './fake-toss.ts';

test('가입은 일반 회원으로만 가능하며 로그인 재발급·로그아웃·12시간 만료 뒤에 이전 쿠키는 무효다', async t => {
  const s = await startTestServer(at('19:00:00'), { demo: false });
  t.after(s.close);
  const post = (action: string, body: object, cookie = '') => fetch(`${s.base}/api/auth/${action}`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const session = (cookie: string) => fetch(s.base + '/api/auth/session', { headers: { cookie } }).then(r => r.json());
  const data = { name: '예약자', loginId: 'Test_Member', password: 'only for tests 1234', role: 'admin', user: 'jisu' };
  assert.equal((await post('register', { ...data, password: 'short' })).status, 400);
  const created = await post('register', data);
  assert.equal(created.status, 201);
  const setCookie = created.headers.get('set-cookie')!;
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const cookie = setCookie.split(';')[0];
  const user = (await created.json()).user;
  assert.notEqual(user.id, 'jisu');
  assert.deepEqual(user, { id: user.id, name: '예약자', role: 'member' });
  assert.deepEqual((await session(cookie)).user, user);
  const stored = (await s.db.query(
    'SELECT a.password_hash, s.token_hash FROM accounts a JOIN auth_sessions s ON s.user_id = a.user_id WHERE a.user_id = $1',
    [user.id],
  )).rows[0];
  assert.notEqual(stored.password_hash, data.password);
  assert.equal(stored.token_hash, createHash('sha256').update(cookie.split('=')[1]).digest('hex'));
  assert.equal((await post('register', { ...data, loginId: 'test_member' })).status, 409);
  assert.equal((await post('login', { ...data, password: 'incorrect' })).status, 401);
  const login = await post('login', { loginId: 'test_member', password: data.password }, cookie);
  assert.equal(login.status, 200);
  const renewed = login.headers.get('set-cookie')!.split(';')[0];
  assert.notEqual(cookie, renewed);
  assert.equal((await session(cookie)).user, null);
  assert.deepEqual((await session(renewed)).user, user);
  assert.equal((await post('logout', {}, renewed)).status, 200);
  assert.equal((await session(renewed)).user, null);
  const last = (await post('login', data)).headers.get('set-cookie')!.split(';')[0];
  s.clock.set(at('19:00:00') + 12 * 3600_000);
  assert.equal((await session(last)).user, null);
});

test('주소·본문의 사용자명과 무관하게 세션 본인만 예약하고 공개 화면은 개인 기록을 반환하지 않는다', async t => {
  const s = await startTestServer(at('19:00:00'), { demo: false });
  t.after(s.close);
  const applied = await s.postWithStatus('/api/meetups/1/apply?user=minho', { user: 'minho' }, 'jisu');
  assert.equal(applied.body.view.me.id, 'jisu');
  assert.equal(applied.body.outcome, 'held');
  const other = await (await s.get('/api/meetups/1?user=jisu', 'minho')).json();
  assert.equal(other.me.id, 'minho');
  assert.equal(other.me.status.state, 'none');
  const guest = await (await fetch(s.base + '/api/public/meetups/1?user=jisu')).json();
  assert.equal(guest.me, null);
  assert.equal(guest.seats.remaining, 0);
  const list = await (await fetch(s.base + '/api/public/meetups')).json();
  assert.equal(list.me, null);
  assert.equal(list.meetups[0].myStatus.state, 'none');
  assert.equal((await s.postWithStatus('/api/meetups/1/demo/reset', {})).status, 404);
  assert.equal((await s.state('jisu')).me.status.state, 'held');
});

test('소유자만 자신의 주문을 승인·재확인할 수 있고 다른 회원에게 예약번호가 보이지 않는다', async t => {
  const toss = await startFakeToss();
  const s = await startTestServer(at('19:00:00'), { demo: false, toss: toss.toss });
  t.after(async () => { await s.close(); await toss.close(); });
  await s.apply('jisu');
  const { order } = await s.createOrder('jisu', { user: 'minho' });
  assert.equal(order.userId, 'jisu');
  const id = order.orderId;
  const key = toss.authorize(id, order.amount);
  const hidden = { status: 404, body: { outcome: 'unknown_order' } };
  assert.deepEqual(await s.confirm(id, key, 1, 'minho'), hidden);
  assert.equal(toss.log.confirmRequests.length, 0);
  assert.equal((await (await s.get('/api/orders/' + id)).json()).outcome, 'not_started');
  toss.next({ kind: 'lose-response' });
  toss.setLookupDown(true);
  assert.equal((await s.confirm(id, key, order.amount)).body.outcome, 'pending');
  toss.setLookupDown(false);
  const lookups = toss.log.lookups;
  assert.deepEqual(await s.check(id, 'minho'), hidden);
  assert.equal(toss.log.lookups, lookups);
  const paid = await s.check(id);
  assert.equal(paid.body.outcome, 'paid');
  assert.match(paid.body.reservationNo, /^M1-/);
  const other = await s.get('/api/orders/' + id, 'minho');
  assert.deepEqual({ status: other.status, body: await other.json() }, hidden);
  assert.deepEqual(await (await s.get('/api/orders/not-found', 'minho')).json(), hidden.body);
  assert.equal(toss.log.approvals, 1);
});

test('시연 회원의 초기화는 거절하고, 시연 관리자는 행사 하나만 초기화할 수 있다', async t => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);
  await s.apply('minho');
  await s.apply('minho', 2);
  assert.equal((await s.postWithStatus('/api/meetups/1/demo/reset', { role: 'admin' }, 'minho')).status, 403);
  assert.equal((await s.state('minho')).me.status.state, 'held');
  assert.equal((await s.postWithStatus('/api/meetups/1/demo/reset', {}, 'jisu')).status, 200);
  assert.equal((await s.state('minho')).me.status.state, 'none');
  assert.equal((await s.state('minho', 2)).me.status.state, 'held');
});
