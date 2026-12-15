import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startTestServer } from './helpers.ts';

// 모든 시나리오는 19:00에 지수가 마지막 자리를 확보한 상태(마감 19:10)에서 시작한다.
async function jisuHoldsAt1900() {
  const s = await startTestServer(at('19:00:00'));
  const res = await s.apply('jisu');
  assert.equal(res.outcome, 'held');
  return s;
}

test('C1: 19:05에 모의 결제에 성공하면 예약이 확정되어 총 5명이 된다', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:05:00'));
  const res = await s.pay('jisu', 'success');

  assert.equal(res.outcome, 'confirmed');
  assert.deepEqual(res.view.me.status, { state: 'confirmed' });
  assert.deepEqual(res.view.seats, { confirmed: 5, held: 0, remaining: 0 });
  assert.deepEqual(res.view.me.payments, [{ at: at('19:05:00'), result: 'success', outcome: 'confirmed' }]);
});

test('C1: 결제를 다시 누르거나 19:10이 지나도 확정 인원은 5명 그대로다 (R6)', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:05:00'));
  await s.pay('jisu', 'success');

  // 결제 다시 누르기
  s.clock.set(at('19:06:00'));
  const again = await s.pay('jisu', 'success');
  assert.equal(again.outcome, 'already_confirmed');
  assert.deepEqual(again.view.seats, { confirmed: 5, held: 0, remaining: 0 });

  // 마감 시각이 지나도 확정은 풀리지 않고, 민호는 신청할 수 없다.
  s.clock.set(at('19:30:00'));
  const jisu = await s.state('jisu');
  assert.deepEqual(jisu.me.status, { state: 'confirmed' });
  assert.deepEqual(jisu.seats, { confirmed: 5, held: 0, remaining: 0 });
  assert.equal((await s.apply('minho')).outcome, 'sold_out');
  assert.equal((await s.apply('jisu')).outcome, 'already_confirmed');
});

test('C1: 결제 성공 요청 두 건이 겹쳐 들어와도 확정은 한 번만 반영된다 (R6)', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:05:00'));
  const results = await Promise.all([s.pay('jisu', 'success'), s.pay('jisu', 'success')]);

  assert.deepEqual(results.map((r) => r.outcome).sort(), ['already_confirmed', 'confirmed']);
  const jisu = await s.state('jisu');
  assert.deepEqual(jisu.seats, { confirmed: 5, held: 0, remaining: 0 });
  assert.equal(jisu.me.payments.length, 2); // 시도는 두 번 모두 기록된다
});

test('D1: 19:05에 모의 결제에 실패하면 확정되지 않고 확보와 마감 시각은 그대로다 (R5)', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:05:00'));
  const res = await s.pay('jisu', 'fail');

  assert.equal(res.outcome, 'payment_failed');
  assert.deepEqual(res.view.me.status, { state: 'held', heldUntil: at('19:10:00') });
  assert.deepEqual(res.view.seats, { confirmed: 4, held: 1, remaining: 0 });

  // 실패한 사이에 민호가 신청해도 자리는 여전히 지수의 것이다.
  assert.equal((await s.apply('minho')).outcome, 'sold_out');
});

test('D1: 결제에 실패해도 마감 전이면 다시 시도해 확정할 수 있다', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:05:00'));
  await s.pay('jisu', 'fail');
  s.clock.set(at('19:08:00'));
  await s.pay('jisu', 'fail');
  s.clock.set(at('19:09:00'));
  const res = await s.pay('jisu', 'success');

  assert.equal(res.outcome, 'confirmed');
  assert.deepEqual(res.view.seats, { confirmed: 5, held: 0, remaining: 0 });
  // 결제 기록: 최신이 위
  assert.deepEqual(res.view.me.payments, [
    { at: at('19:09:00'), result: 'success', outcome: 'confirmed' },
    { at: at('19:08:00'), result: 'fail', outcome: 'payment_failed' },
    { at: at('19:05:00'), result: 'fail', outcome: 'payment_failed' },
  ]);
});

test('Q2(R9): 서버가 19:09:59에 받은 결제는 확정되고, 19:10:00 정각에 받은 결제는 확정되지 않는다', async (t) => {
  const early = await jisuHoldsAt1900();
  t.after(early.close);
  early.clock.set(at('19:09:59'));
  const beforeDeadline = await early.pay('jisu', 'success');
  assert.equal(beforeDeadline.outcome, 'confirmed');
  assert.deepEqual(beforeDeadline.view.seats, { confirmed: 5, held: 0, remaining: 0 });

  const late = await jisuHoldsAt1900();
  t.after(late.close);
  late.clock.set(at('19:10:00'));
  const onDeadline = await late.pay('jisu', 'success');
  assert.equal(onDeadline.outcome, 'expired');
  assert.deepEqual(onDeadline.view.me.status, { state: 'none' });
  assert.deepEqual(onDeadline.view.seats, { confirmed: 4, held: 0, remaining: 1 });
});

test('결제: 확보한 적 없는 사람의 결제와 잘못된 결제 결과는 거절한다', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  const minho = await s.pay('minho', 'success');
  assert.equal(minho.outcome, 'not_held');
  assert.deepEqual(minho.view.seats, { confirmed: 4, held: 1, remaining: 0 });

  assert.equal((await s.pay('jisu', 'maybe')).error, 'invalid_result');
  assert.equal((await s.pay('nobody', 'success')).error, 'login_required');
  assert.deepEqual((await s.state('jisu')).me.status, { state: 'held', heldUntil: at('19:10:00') });
});
