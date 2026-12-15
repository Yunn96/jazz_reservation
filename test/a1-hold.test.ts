import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startTestServer } from './helpers.ts';
import { deadlineText } from '../public/format.js';

test('시작 상태: 확정 4명, 잔여 1자리, 지수·민호는 신청 전', async (t) => {
  const s = await startTestServer(at('18:55:00'));
  t.after(s.close);

  const jisu = await s.state('jisu');
  assert.deepEqual(jisu.seats, { confirmed: 4, held: 0, remaining: 1 });
  assert.deepEqual(jisu.me.status, { state: 'none' });

  const minho = await s.state('minho');
  assert.deepEqual(minho.me.status, { state: 'none' });
});

test('A1: 19:00에 지수가 신청하면 마지막 자리를 확보하고, 19:10까지 결제 안내, 잔여 0', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);

  const res = await s.apply('jisu');

  assert.equal(res.outcome, 'held');
  assert.deepEqual(res.view.me.status, { state: 'held', heldUntil: at('19:10:00') });
  assert.equal(deadlineText(res.view.me.status.heldUntil), '19:10까지 결제해 주세요');
  assert.deepEqual(res.view.seats, { confirmed: 4, held: 1, remaining: 0 });

  // 민호의 화면에서도 잔여 좌석은 0이다.
  const minho = await s.state('minho');
  assert.equal(minho.seats.remaining, 0);
  assert.deepEqual(minho.me.status, { state: 'none' });
});

test('알 수 없는 사용자의 요청은 거절한다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);

  const res = await s.apply('nobody');
  assert.equal(res.error, 'login_required');
  assert.equal((await s.state('jisu')).seats.remaining, 1);
});
