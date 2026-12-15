import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startTestServer } from './helpers.ts';

// 가짜 시계로 시각을 바로 옮기므로 실제로 10분을 기다리지 않는다.

async function jisuHoldsAt1900() {
  const s = await startTestServer(at('19:00:00'));
  const res = await s.apply('jisu');
  assert.equal(res.outcome, 'held');
  return s;
}

test('A4: 민호의 신청은 19:09:59에는 실패하고, 19:10:00 정각에는 성공한다', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  // 마감 1초 전: 지수의 확보가 아직 유효하다.
  s.clock.set(at('19:09:59'));
  const early = await s.apply('minho');
  assert.equal(early.outcome, 'sold_out');
  assert.deepEqual((await s.state('jisu')).me.status, { state: 'held', heldUntil: at('19:10:00') });

  // 마감 정각: 지수의 확보는 만료됐고(R1) 민호가 새 10분을 받는다.
  s.clock.set(at('19:10:00'));
  const onTime = await s.apply('minho');
  assert.equal(onTime.outcome, 'held');
  assert.deepEqual(onTime.view.me.status, { state: 'held', heldUntil: at('19:20:00') });
  assert.deepEqual(onTime.view.seats, { confirmed: 4, held: 1, remaining: 0 });

  assert.deepEqual((await s.state('jisu')).me.status, { state: 'none' });

  // 이후 지수가 예전 화면에서 결제 성공을 눌러도 확정되지 않고, 민호의 확보도 그대로다. (R4)
  s.clock.set(at('19:10:05'));
  const oldScreenPay = await s.pay('jisu', 'success');
  assert.equal(oldScreenPay.outcome, 'not_held');
  assert.deepEqual(oldScreenPay.view.me.status, { state: 'none' });
  assert.deepEqual(oldScreenPay.view.seats, { confirmed: 4, held: 1, remaining: 0 });
  assert.deepEqual((await s.state('minho')).me.status, { state: 'held', heldUntil: at('19:20:00') });
});

test('A4: 아무도 가져가지 않았어도 마감이 지난 확보로 결제하면 확정되지 않는다 (R4)', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:12:00'));
  const res = await s.pay('jisu', 'success');

  assert.equal(res.outcome, 'expired');
  assert.deepEqual(res.view.me.status, { state: 'none' });
  assert.deepEqual(res.view.seats, { confirmed: 4, held: 0, remaining: 1 });
});

test('A4: 19:10:00 정각에는 아무도 신청하기 전이라도 자리가 빈자리로 보인다', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:10:00'));
  const jisu = await s.state('jisu');

  assert.deepEqual(jisu.me.status, { state: 'none' });
  assert.deepEqual(jisu.seats, { confirmed: 4, held: 0, remaining: 1 });
});

test('Q1(R8): 만료된 자리를 아무도 가져가지 않았다면 지수가 다시 신청해 새 10분을 받는다', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  // 마감 전 재신청은 연장이 아니다(R2).
  s.clock.set(at('19:09:59'));
  assert.equal((await s.apply('jisu')).outcome, 'already_held');

  // 만료 뒤 재신청은 그 시각부터 새 10분이다(R8).
  s.clock.set(at('19:12:00'));
  const res = await s.apply('jisu');
  assert.equal(res.outcome, 'held');
  assert.deepEqual(res.view.me.status, { state: 'held', heldUntil: at('19:22:00') });
  assert.deepEqual(res.view.seats, { confirmed: 4, held: 1, remaining: 0 });
});
