import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startTestServer } from './helpers.ts';

// 모든 시나리오는 19:00에 지수가 마지막 자리를 확보한 상태에서 시작한다.
async function jisuHoldsAt1900() {
  const s = await startTestServer(at('19:00:00'));
  const res = await s.apply('jisu');
  assert.equal(res.outcome, 'held');
  return s;
}

test('A2: 19:01에 민호가 신청하면 실패하고, 지수의 마감 시각은 그대로다', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:01:00'));
  const minho = await s.apply('minho');

  assert.equal(minho.outcome, 'sold_out');
  assert.deepEqual(minho.view.me.status, { state: 'none' });
  assert.deepEqual(minho.view.seats, { confirmed: 4, held: 1, remaining: 0 });

  const jisu = await s.state('jisu');
  assert.deepEqual(jisu.me.status, { state: 'held', heldUntil: at('19:10:00') });
});

test('A3: 19:05에 지수가 창을 다시 열면 기존 확보와 마감 시각이 그대로 보인다', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:05:00'));
  const jisu = await s.state('jisu');

  assert.deepEqual(jisu.me.status, { state: 'held', heldUntil: at('19:10:00') });
  assert.deepEqual(jisu.seats, { confirmed: 4, held: 1, remaining: 0 });
});

test('A3: 19:05에 지수가 신청을 다시 눌러도 자리가 더 줄거나 마감 시각이 늘지 않는다', async (t) => {
  const s = await jisuHoldsAt1900();
  t.after(s.close);

  s.clock.set(at('19:05:00'));
  const again = await s.apply('jisu');
  const thirdTime = await s.apply('jisu');

  for (const res of [again, thirdTime]) {
    assert.equal(res.outcome, 'already_held');
    assert.deepEqual(res.view.me.status, { state: 'held', heldUntil: at('19:10:00') });
    assert.deepEqual(res.view.seats, { confirmed: 4, held: 1, remaining: 0 });
  }
});
