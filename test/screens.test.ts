import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeToss } from './fake-toss.ts';
import { at, startTestServer } from './helpers.ts';

// 화면설계서(01~09)와 ‘내 예약’(10) 화면 분리에 필요한 서버 쪽 약속을 확인한다.
// (화면 안의 버튼·문구는 브라우저에서 직접 확인하고 PLAN.md에 따로 기록한다)

async function withToss(t: TestContext) {
  const toss = await startFakeToss();
  const s = await startTestServer(at('19:00:00'), { demo: false, toss: toss.toss });
  t.after(async () => {
    await s.close();
    await toss.close();
  });
  return { s, toss };
}

test('화면 주소: 01~10 화면의 주소가 모두 같은 화면 파일을 돌려주고, 화면 코드 파일도 열린다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);

  const screens = [
    '/login', '/register',
    '/', // 01
    '/meetups/1', // 02
    '/meetups/1/checkout', // 03
    '/payments/success', // 결제창에서 돌아오는 곳
    '/payments/fail',
    '/orders/m1-0123456789abcdef0123', // 05·07·08
    '/meetups/2/reservation', // 06
    '/meetups/1/expired', // 08
    '/meetups/1/sold-out', // 09
    '/me', // 10
  ];
  for (const path of screens) {
    const res = await fetch(`${s.base}${path}?user=jisu`);
    assert.equal(res.status, 200, path);
    const html = await res.text();
    assert.match(html, /<main class="wrap" id="screen">/, path);
    assert.match(html, /src="\/app\.js"/, path);
  }

  const modules = ['/app.js', '/ui.js', '/format.js'].concat(
    ['auth', 'list', 'detail', 'checkout', 'payment-return', 'order', 'ended', 'reservation', 'expired', 'sold-out', 'mine'].map(
      (name) => `/screens/${name}.js`,
    ),
  );
  for (const path of modules) {
    const res = await fetch(s.base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type') ?? '', /javascript/, path);
  }
});

test('05 주문 결과 읽기: GET /api/orders/:id는 결제사에 묻지 않고, 다시 확인(POST)을 눌렀을 때만 결제사에 조회한다', async (t) => {
  const { s, toss } = await withToss(t);
  assert.equal((await s.apply('jisu')).outcome, 'held');
  const created = await s.createOrder('jisu');
  const orderId: string = created.order.orderId;
  const paymentKey = toss.authorize(orderId, created.order.amount);

  // 승인은 됐는데 응답이 끊기고 조회도 안 되는 상황 → 결과 모름(pending)
  toss.next({ kind: 'lose-response' });
  toss.setLookupDown(true);
  s.clock.set(at('19:03:00'));
  assert.equal((await s.confirm(orderId, paymentKey, 25000)).body.outcome, 'pending');

  const before = { lookups: toss.log.lookups, confirms: toss.log.confirmRequests.length };
  for (let i = 0; i < 3; i++) {
    const r = await s.get(`/api/orders/${orderId}`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.outcome, 'pending');
    assert.equal(body.order.orderId, orderId);
    assert.deepEqual(body.view.me.status, { state: 'paying', heldUntil: at('19:10:00'), orderId });
  }
  assert.deepEqual({ lookups: toss.log.lookups, confirms: toss.log.confirmRequests.length }, before, '읽기만으로는 결제사 요청이 늘지 않는다');

  // ‘결과 다시 확인’ → 결제사 조회로 승인 확인 → 확정
  toss.setLookupDown(false);
  const checked = await s.check(orderId);
  assert.equal(checked.body.outcome, 'paid');
  const reservationNo = checked.body.reservationNo;

  // 06: 같은 주문을 다시 읽어도 같은 예약번호, 승인은 1번
  const again = await (await s.get(`/api/orders/${orderId}`)).json();
  assert.equal(again.outcome, 'paid');
  assert.equal(again.reservationNo, reservationNo);
  assert.equal(toss.log.approvals, 1);

  const missing = await s.get(`/api/orders/m1-nope`);
  assert.equal(missing.status, 404);
});

test('10 내 예약: 목록 응답에 행사별 내 예약번호가 담기고, 다른 사람에게는 보이지 않는다', async (t) => {
  const s = await startTestServer(at('19:00:00')); // 시연 모드(모의 결제)
  t.after(s.close);

  assert.equal((await s.apply('jisu', 2)).outcome, 'held');
  const paid = await s.pay('jisu', 'success', 2);
  assert.equal(paid.outcome, 'confirmed');
  const reservationNo: string = paid.view.me.reservationNo;
  assert.match(reservationNo, /^M2-/);

  const jisu = Object.fromEntries((await s.list('jisu')).meetups.map((m: any) => [m.id, m]));
  assert.equal(jisu[2].myReservationNo, reservationNo);
  assert.deepEqual(jisu[2].myStatus, { state: 'confirmed' });
  assert.equal(jisu[1].myReservationNo, null);

  const minho = Object.fromEntries((await s.list('minho')).meetups.map((m: any) => [m.id, m]));
  assert.equal(minho[2].myReservationNo, null);
});

test('08 기한 종료: 결제하지 못하고 끝난 내 확보의 원래 마감 시각을 알려 주고, 다른 사람이 가져가면 지운다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);
  assert.equal((await s.apply('jisu')).outcome, 'held');

  s.clock.set(at('19:09:59'));
  assert.equal((await s.state('jisu')).me.expiredHoldUntil, null); // 아직 결제 대기 (03)

  s.clock.set(at('19:10:00'));
  const ended = await s.state('jisu');
  assert.deepEqual(ended.me.status, { state: 'none' });
  assert.equal(ended.me.expiredHoldUntil, at('19:10:00')); // 08: 원래 마감 19:10

  assert.equal((await s.apply('minho')).outcome, 'held');
  assert.equal((await s.state('jisu')).me.expiredHoldUntil, null); // 자리가 민호에게 넘어감
});
