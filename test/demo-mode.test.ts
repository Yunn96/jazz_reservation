import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tossSettingsFrom } from '../src/payments.ts';
import { startFakeToss } from './fake-toss.ts';
import { at, startTestServer } from './helpers.ts';

// 방문자 모드와 시연 모드의 차이
// - 방문자: 결제 성공은 결제사 승인으로만. 모의 결제와 확보 시간 변경은 쓸 수 없다. 확보는 언제나 10분.
// - 시연: 모의 결제 성공·실패 버튼, 확보 시간 30초 ↔ 10분 전환

test('방문자 모드: 모의 결제와 확보 시간 변경은 거절되고, 확보는 10분이다', async (t) => {
  const toss = await startFakeToss();
  const s = await startTestServer(at('19:00:00'), { demo: false, toss: toss.toss });
  t.after(async () => {
    await s.close();
    await toss.close();
  });

  const held = await s.apply('jisu');
  assert.deepEqual(held.view.me.status, { state: 'held', heldUntil: at('19:10:00') });
  assert.deepEqual(held.view.settings, { demo: false, holdSeconds: 600, toss: { ready: true, clientKey: toss.toss.clientKey } });

  const mock = await s.postWithStatus('/api/meetups/1/pay', { user: 'jisu', result: 'success' });
  assert.deepEqual(mock, { status: 404, body: { error: 'mock_payments_disabled' } });
  assert.equal((await s.holdTime(30)).status, 404);

  const after = await s.state('jisu');
  assert.deepEqual(after.me.status, { state: 'held', heldUntil: at('19:10:00') });
  assert.deepEqual(after.seats, { confirmed: 4, held: 1, remaining: 0 });
});

test('시연 모드: 확보 시간을 30초로 줄이면 새 확보부터 적용되고(19:00:30 정각 만료), 10분으로 되돌릴 수 있다', async (t) => {
  const s = await startTestServer(at('19:00:00'), { demo: true });
  t.after(s.close);

  assert.equal((await s.holdTime(5)).status, 400); // 30초·10분 말고는 받지 않는다
  const changed = await s.holdTime(30);
  assert.equal(changed.status, 200);
  assert.equal(changed.body.settings.holdSeconds, 30);

  const jisu = await s.apply('jisu');
  assert.deepEqual(jisu.view.me.status, { state: 'held', heldUntil: at('19:00:30') });

  s.clock.set(at('19:00:29'));
  assert.equal((await s.apply('minho')).outcome, 'sold_out');
  s.clock.set(at('19:00:30'));
  const minho = await s.apply('minho');
  assert.equal(minho.outcome, 'held');
  assert.deepEqual(minho.view.me.status, { state: 'held', heldUntil: at('19:01:00') });

  // 10분으로 되돌려도 이미 확보한 민호의 마감은 그대로(R2), 다음 확보부터 10분
  assert.equal((await s.holdTime(600)).body.settings.holdSeconds, 600);
  assert.deepEqual((await s.state('minho')).me.status, { state: 'held', heldUntil: at('19:01:00') });
  const conf = await s.apply('jisu', 2);
  assert.deepEqual(conf.view.me.status, { state: 'held', heldUntil: at('19:10:30') });
});

test('시연 모드: 모의 결제 성공도 예약번호를 받고, 결제사 결과를 확인 중인 자리는 모의 결제로 바꿀 수 없다', async (t) => {
  const toss = await startFakeToss();
  const s = await startTestServer(at('19:00:00'), { demo: true, toss: toss.toss });
  t.after(async () => {
    await s.close();
    await toss.close();
  });

  // 민호: 컨퍼런스에서 모의 결제 성공 → 예약번호
  await s.apply('minho', 2);
  const mock = await s.pay('minho', 'success', 2);
  assert.equal(mock.outcome, 'confirmed');
  assert.match(mock.view.me.reservationNo, /^M2-[2-9A-HJ-NP-Z]{6}$/);

  // 지수: 재즈 결제사 승인 결과를 모르는 상태(응답 유실 + 조회 실패)에서 모의 결제를 눌러도 확정되지 않는다
  await s.apply('jisu');
  const created = await s.createOrder('jisu');
  const paymentKey = toss.authorize(created.order.orderId, 25000);
  toss.next({ kind: 'lose-response' });
  toss.setLookupDown(true);
  assert.equal((await s.confirm(created.order.orderId, paymentKey, 25000)).body.outcome, 'pending');

  const blocked = await s.pay('jisu', 'success');
  assert.equal(blocked.outcome, 'in_progress');
  assert.equal(blocked.view.me.status.state, 'paying');
  assert.equal(blocked.view.me.reservationNo, null);
});

test('결제 설정: 키가 없으면 결제창을 끄고 주문을 만들지 않으며, live 키·결제위젯 키는 받지 않는다', async (t) => {
  const s = await startTestServer(at('19:00:00'), { demo: false, toss: null });
  t.after(s.close);

  await s.apply('jisu');
  const res = await s.postWithStatus('/api/meetups/1/orders', { user: 'jisu' });
  assert.equal(res.status, 503);
  assert.equal(res.body.error, 'payments_not_configured');
  assert.equal((await s.state('jisu')).settings.toss.ready, false);
  assert.equal(Number((await s.db.query('SELECT count(*) AS n FROM orders')).rows[0].n), 0);

  assert.equal(tossSettingsFrom({}).ready, false);
  assert.equal(tossSettingsFrom({ TOSS_CLIENT_KEY: 'live_ck_x', TOSS_SECRET_KEY: 'live_sk_x' }).ready, false);
  assert.equal(tossSettingsFrom({ TOSS_CLIENT_KEY: 'test_gck_x', TOSS_SECRET_KEY: 'test_gsk_x' }).ready, false);
  assert.equal(tossSettingsFrom({ TOSS_CLIENT_KEY: 'test_ck_x', TOSS_SECRET_KEY: 'test_sk_x' }).ready, true);
});
