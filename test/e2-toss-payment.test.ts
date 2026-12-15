import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { FAKE_CLIENT_KEY, startFakeToss } from './fake-toss.ts';
import { at, startTestServer } from './helpers.ts';

// E2: 결제사 테스트 결제창 → 승인 확인 → 좌석 확정과 예약번호
// 방문자 모드(시연 모드 꺼짐)에서 결제 성공은 결제사 승인 결과로만 정해지는지 확인한다.
// 결제사는 test/fake-toss.ts의 가짜 서버이고, 앱은 실제 토스용 코드(tossGateway)로 그 서버와 HTTP로 통신한다.

const RESERVATION_NO = /^M1-[2-9A-HJ-NP-Z]{6}$/;

async function setup(t: TestContext, startAt = at('19:00:00')) {
  const toss = await startFakeToss();
  const s = await startTestServer(startAt, { demo: false, toss: toss.toss });
  t.after(async () => {
    await s.close();
    await toss.close();
  });
  return { s, toss };
}

// 19:00에 지수가 재즈 마지막 자리를 확보하고(마감 19:10) 주문을 만든 뒤 결제창에서 카드 인증까지 마친 상태
async function jisuAuthorized(s: Awaited<ReturnType<typeof setup>>['s'], toss: Awaited<ReturnType<typeof setup>>['toss']) {
  assert.equal((await s.apply('jisu')).outcome, 'held');
  const created = await s.createOrder('jisu');
  assert.equal(created.outcome, 'order_created');
  const orderId: string = created.order.orderId;
  const paymentKey = toss.authorize(orderId, created.order.amount);
  return { orderId, paymentKey };
}

async function countRows(s: { db: { query: Function } }, sql: string): Promise<number> {
  const { rows } = await s.db.query(sql);
  return rows[0].n;
}

test('E2 성공: 서버가 정한 행사·신청자·참가비로 주문 → 결제창 인증 → 승인 확인 → 좌석 확정과 예약번호, 새로고침해도 같은 번호', async (t) => {
  const { s, toss } = await setup(t);
  assert.equal((await s.apply('jisu')).outcome, 'held');

  // 브라우저가 금액·주문명을 바꿔 보내도 무시하고, DB의 참가비(25,000원)로 주문을 저장한다.
  s.clock.set(at('19:02:00'));
  const created = await s.createOrder('jisu', { amount: 100, orderName: '아무거나' });
  assert.equal(created.outcome, 'order_created');
  assert.equal(created.clientKey, FAKE_CLIENT_KEY);
  const { orderId, amount, meetupId, userId, orderName } = created.order;
  assert.deepEqual({ amount, meetupId, userId, orderName }, {
    amount: 25000,
    meetupId: 1,
    userId: 'jisu',
    orderName: '금요일 밤, 재즈 살롱 참가비',
  });
  assert.match(orderId, /^[A-Za-z0-9_=-]{6,64}$/); // 결제사 주문번호 규칙
  const saved = await s.db.query('SELECT meetup_id, user_id, seat_no, amount_krw, status FROM orders WHERE order_id = $1', [orderId]);
  assert.deepEqual(saved.rows, [{ meetup_id: 1, user_id: 'jisu', seat_no: 5, amount_krw: 25000, status: 'created' }]);

  // 결제창 인증 → 성공 주소로 돌아와 승인 요청
  const paymentKey = toss.authorize(orderId, 25000);
  s.clock.set(at('19:03:00'));
  const res = await s.confirm(orderId, paymentKey, 25000);

  assert.equal(res.status, 200);
  assert.equal(res.body.outcome, 'paid');
  assert.match(res.body.reservationNo, RESERVATION_NO);
  const reservationNo: string = res.body.reservationNo;
  assert.deepEqual(res.body.view.me.status, { state: 'confirmed' });
  assert.equal(res.body.view.me.reservationNo, reservationNo);
  assert.deepEqual(res.body.view.seats, { confirmed: 5, held: 0, remaining: 0 });
  // 결제사에는 주문별 멱등 키를 붙여 한 번만 승인 요청 (시크릿 키 인증이 틀리면 가짜 결제사가 401로 거절함)
  assert.equal(toss.log.approvals, 1);
  assert.deepEqual(toss.log.confirmRequests, [{ orderId, idempotencyKey: `confirm-${orderId}` }]);

  // 새로고침(같은 성공 주소를 다시 열기): 결제사에 다시 묻지 않고 같은 예약번호
  s.clock.set(at('19:04:00'));
  const again = await s.confirm(orderId, paymentKey, 25000);
  assert.equal(again.body.outcome, 'paid');
  assert.equal(again.body.reservationNo, reservationNo);
  assert.equal(toss.log.confirmRequests.length, 1);

  // 상세 화면을 다시 열어도, 마감(19:10)이 지나도 같은 예약번호
  s.clock.set(at('19:30:00'));
  const view = await s.state('jisu');
  assert.deepEqual(view.me.status, { state: 'confirmed' });
  assert.equal(view.me.reservationNo, reservationNo);
  assert.equal(view.me.orders[0].status, 'paid');
  assert.equal((await s.apply('minho')).outcome, 'sold_out');

  // DB: 예약번호가 붙은 자리도, 승인된 주문도 하나뿐
  assert.equal(await countRows(s, `SELECT count(*)::int AS n FROM seats WHERE reservation_no IS NOT NULL`), 1);
  assert.equal(await countRows(s, `SELECT count(*)::int AS n FROM orders WHERE status = 'paid'`), 1);
});

test('E2 금액 대조: 결제창에서 돌아온 금액이 주문 금액과 다르면 결제사에 승인 요청하지 않고, 자리는 그대로다', async (t) => {
  const { s, toss } = await setup(t);
  const { orderId, paymentKey } = await jisuAuthorized(s, toss);

  s.clock.set(at('19:03:00'));
  const res = await s.confirm(orderId, paymentKey, 100);
  assert.equal(res.body.outcome, 'rejected');
  assert.equal(res.body.failure.code, 'AMOUNT_MISMATCH');
  assert.equal(toss.log.confirmRequests.length, 0);
  assert.deepEqual(res.body.view.me.status, { state: 'held', heldUntil: at('19:10:00') });

  // 같은 확보로 새 주문을 만들어 올바른 금액으로 결제하면 확정된다
  const second = await s.createOrder('jisu');
  const key2 = toss.authorize(second.order.orderId, 25000);
  const ok = await s.confirm(second.order.orderId, key2, 25000);
  assert.equal(ok.body.outcome, 'paid');
});

test('E2 최종 거절: 결제사가 카드 승인을 거절하면 확정하지 않고, 확보와 원래 마감(19:10)은 그대로라 마감 전 재시도로 확정할 수 있다', async (t) => {
  const { s, toss } = await setup(t);
  const { orderId, paymentKey } = await jisuAuthorized(s, toss);

  toss.next({ kind: 'reject', code: 'REJECT_CARD_PAYMENT', message: '한도초과 혹은 잔액부족으로 결제에 실패했습니다.' });
  s.clock.set(at('19:05:00'));
  const res = await s.confirm(orderId, paymentKey, 25000);

  assert.equal(res.body.outcome, 'rejected');
  assert.deepEqual(res.body.failure, { code: 'REJECT_CARD_PAYMENT', message: '한도초과 혹은 잔액부족으로 결제에 실패했습니다.' });
  assert.equal(res.body.reservationNo, null);
  assert.deepEqual(res.body.view.me.status, { state: 'held', heldUntil: at('19:10:00') });
  assert.deepEqual(res.body.view.seats, { confirmed: 4, held: 1, remaining: 0 });
  assert.equal(res.body.view.me.orders[0].failureCode, 'REJECT_CARD_PAYMENT');
  assert.equal((await s.apply('minho')).outcome, 'sold_out');

  // 같은 주문을 다시 보내도(새로고침) 거절 그대로이고 결제사에 다시 요청하지 않는다
  const again = await s.confirm(orderId, paymentKey, 25000);
  assert.equal(again.body.outcome, 'rejected');
  assert.equal(toss.log.confirmRequests.length, 1);

  // 마감 전 재시도: 새 주문 → 승인 → 확정
  s.clock.set(at('19:08:00'));
  const retry = await s.createOrder('jisu');
  const key2 = toss.authorize(retry.order.orderId, 25000);
  const ok = await s.confirm(retry.order.orderId, key2, 25000);
  assert.equal(ok.body.outcome, 'paid');
  assert.deepEqual(ok.body.view.seats, { confirmed: 5, held: 0, remaining: 0 });
});

test('E2 최종 거절(마감 뒤 확인): 19:09:59에 시작한 승인이 결과를 모르다가 19:11에 거절로 확인되면, 그때 자리가 풀려 민호가 가져간다', async (t) => {
  const { s, toss } = await setup(t);
  const { orderId, paymentKey } = await jisuAuthorized(s, toss);

  toss.next({ kind: 'server-error' }); // 첫 승인 요청은 결제사 일시 오류 → 결과를 모름
  s.clock.set(at('19:09:59'));
  const first = await s.confirm(orderId, paymentKey, 25000);
  assert.equal(first.body.outcome, 'pending');
  assert.deepEqual(first.body.view.me.status, { state: 'paying', heldUntil: at('19:10:00'), orderId });

  // 마감이 지나도 결과를 확인할 때까지 자리는 보호된다 (P2)
  s.clock.set(at('19:10:30'));
  assert.equal((await s.apply('minho')).outcome, 'sold_out');

  toss.next({ kind: 'reject', code: 'REJECT_CARD_COMPANY', message: '결제 승인이 거절되었습니다.' });
  s.clock.set(at('19:11:00'));
  const checked = await s.check(orderId);
  assert.equal(checked.body.outcome, 'rejected');
  assert.equal(checked.body.failure.code, 'REJECT_CARD_COMPANY');
  // 다시 확인은 주문 조회 → 승인 기록 없음 → 같은 멱등 키로 승인 재요청 (두 번 승인될 수 없음)
  assert.deepEqual(new Set(toss.log.confirmRequests.map((r) => r.idempotencyKey)), new Set([`confirm-${orderId}`]));

  // 원래 마감(19:10)이 지났으므로 거절이 확인된 순간 빈자리가 되고, 민호가 가져간다
  assert.deepEqual(checked.body.view.me.status, { state: 'none' });
  assert.deepEqual(checked.body.view.seats, { confirmed: 4, held: 0, remaining: 1 });
  assert.equal((await s.apply('minho')).outcome, 'held');
});

test('E2 마감 정각: 승인 요청이 19:10:00 정각에 도착하면 결제사에 승인 요청하지 않고, 자리는 민호가 가져갈 수 있다', async (t) => {
  const { s, toss } = await setup(t);
  const { orderId, paymentKey } = await jisuAuthorized(s, toss);

  s.clock.set(at('19:10:00'));
  const res = await s.confirm(orderId, paymentKey, 25000);
  assert.equal(res.body.outcome, 'expired');
  assert.equal(res.body.failure.code, 'DEADLINE_PASSED');
  assert.equal(toss.log.confirmRequests.length, 0); // 승인 요청을 보내지 않으므로 돈이 나가지 않는다
  assert.deepEqual(res.body.view.me.status, { state: 'none' });
  assert.deepEqual(res.body.view.seats, { confirmed: 4, held: 0, remaining: 1 });

  assert.equal((await s.apply('minho')).outcome, 'held');
  // 지수가 성공 주소를 새로고침해도 마감 판정은 그대로
  assert.equal((await s.confirm(orderId, paymentKey, 25000)).body.outcome, 'expired');
  assert.equal(toss.log.confirmRequests.length, 0);
});

test('E2 마감 직전(P2): 19:09:59에 승인 처리를 시작한 좌석은 결제사 응답이 19:10 이후에 와도 보호되고 확정된다', async (t) => {
  const { s, toss } = await setup(t);
  const { orderId, paymentKey } = await jisuAuthorized(s, toss);

  toss.setConfirmDelay(300); // 결제사 응답이 늦게 온다
  s.clock.set(at('19:09:59'));
  const received = toss.confirmReceived();
  const inFlight = s.confirm(orderId, paymentKey, 25000);
  await received; // 결제사가 승인 요청을 받은 시점 = 우리 서버는 이미 좌석을 결제 확인 중으로 바꿨다

  // 응답을 기다리는 사이 마감이 지났다. 민호가 신청해도 자리를 가져가지 못한다.
  s.clock.set(at('19:10:05'));
  assert.equal((await s.apply('minho')).outcome, 'sold_out');
  const during = await s.state('jisu');
  assert.deepEqual(during.me.status, { state: 'paying', heldUntil: at('19:10:00'), orderId });
  assert.deepEqual(during.seats, { confirmed: 4, held: 1, remaining: 0 });

  const res = await inFlight;
  assert.equal(res.body.outcome, 'paid');
  assert.match(res.body.reservationNo, RESERVATION_NO);
  assert.deepEqual(res.body.view.seats, { confirmed: 5, held: 0, remaining: 0 });
});

test('E2 승인 응답 유실: 결제사는 승인했는데 응답이 끊기면, 주문번호로 기존 주문을 조회해 확정한다 (승인은 한 번)', async (t) => {
  const { s, toss } = await setup(t);
  const { orderId, paymentKey } = await jisuAuthorized(s, toss);

  toss.next({ kind: 'lose-response' });
  s.clock.set(at('19:05:00'));
  const res = await s.confirm(orderId, paymentKey, 25000);

  assert.equal(res.body.outcome, 'paid');
  assert.match(res.body.reservationNo, RESERVATION_NO);
  assert.equal(toss.log.approvals, 1);
  assert.equal(toss.log.confirmRequests.length, 1);
  assert.equal(toss.log.lookups, 1);
});

test('E2 승인 응답 유실 + 조회 실패: 결과를 확인할 때까지 마감이 지나도 자리를 보호하고, 다시 확인하면 확정되며 새로고침해도 같은 번호', async (t) => {
  const { s, toss } = await setup(t);
  const { orderId, paymentKey } = await jisuAuthorized(s, toss);

  toss.next({ kind: 'lose-response' });
  toss.setLookupDown(true);
  s.clock.set(at('19:09:00'));
  const res = await s.confirm(orderId, paymentKey, 25000);
  assert.equal(res.body.outcome, 'pending');
  assert.deepEqual(res.body.view.me.status, { state: 'paying', heldUntil: at('19:10:00'), orderId });

  s.clock.set(at('19:12:00'));
  assert.equal((await s.apply('minho')).outcome, 'sold_out');
  assert.equal((await s.check(orderId)).body.outcome, 'pending'); // 결제사 조회가 계속 안 되면 계속 확인 중

  toss.setLookupDown(false);
  s.clock.set(at('19:13:00'));
  const checked = await s.check(orderId);
  assert.equal(checked.body.outcome, 'paid');
  const reservationNo = checked.body.reservationNo;
  assert.match(reservationNo, RESERVATION_NO);
  assert.equal(toss.log.approvals, 1); // 두 번 승인되지 않았다

  assert.equal((await s.confirm(orderId, paymentKey, 25000)).body.reservationNo, reservationNo);
  assert.equal((await s.check(orderId)).body.reservationNo, reservationNo);
  assert.equal((await s.state('jisu')).me.reservationNo, reservationNo);
});

test('E2 중복 응답: 같은 주문의 결과 확인 세 건이 동시에 와도 좌석 확정과 예약번호 저장은 한 번만, 모두 같은 번호를 받는다', async (t) => {
  const { s, toss } = await setup(t);
  const { orderId, paymentKey } = await jisuAuthorized(s, toss);

  toss.next({ kind: 'lose-response' });
  toss.setLookupDown(true);
  s.clock.set(at('19:05:00'));
  assert.equal((await s.confirm(orderId, paymentKey, 25000)).body.outcome, 'pending');

  // 새로고침·자동 확인·다시 확인 버튼이 겹쳐, 같은 승인 결과("DONE")가 세 번 들어온다
  toss.setLookupDown(false);
  s.clock.set(at('19:06:00'));
  const results = await Promise.all([s.check(orderId), s.check(orderId), s.confirm(orderId, paymentKey, 25000)]);

  assert.deepEqual(results.map((r) => r.body.outcome), ['paid', 'paid', 'paid']);
  assert.equal(new Set(results.map((r) => r.body.reservationNo)).size, 1);
  assert.equal(await countRows(s, `SELECT count(*)::int AS n FROM seats WHERE reservation_no IS NOT NULL`), 1);
  assert.equal(await countRows(s, `SELECT count(*)::int AS n FROM orders WHERE status = 'paid'`), 1);
  assert.deepEqual((await s.state('jisu')).seats, { confirmed: 5, held: 0, remaining: 0 });
  assert.equal(toss.log.approvals, 1);
});

test('E2 중복 응답: 성공 주소가 동시에 두 번 열려도 결제사 승인은 한 번이고, 두 화면 모두 같은 예약번호에 이른다', async (t) => {
  const { s, toss } = await setup(t);
  const { orderId, paymentKey } = await jisuAuthorized(s, toss);

  toss.setConfirmDelay(200);
  s.clock.set(at('19:05:00'));
  const [a, b] = await Promise.all([s.confirm(orderId, paymentKey, 25000), s.confirm(orderId, paymentKey, 25000)]);

  // 먼저 처리된 쪽은 확정, 나중 쪽은 결제사가 "같은 요청 처리 중"이라 답해 확인 중일 수 있다
  const outcomes = [a.body.outcome, b.body.outcome].sort();
  assert.ok(
    JSON.stringify(outcomes) === '["paid","paid"]' || JSON.stringify(outcomes) === '["paid","pending"]',
    `예상 밖 결과: ${outcomes}`,
  );
  assert.equal(toss.log.approvals, 1);
  assert.deepEqual(new Set(toss.log.confirmRequests.map((r) => r.idempotencyKey)), new Set([`confirm-${orderId}`]));

  // 확인 중이던 화면도 다시 확인하면 같은 예약번호
  const paidNo = [a, b].find((r) => r.body.outcome === 'paid')!.body.reservationNo;
  assert.equal((await s.check(orderId)).body.reservationNo, paidNo);
  assert.equal(await countRows(s, `SELECT count(*)::int AS n FROM seats WHERE reservation_no IS NOT NULL`), 1);
});
