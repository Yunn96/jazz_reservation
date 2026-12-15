import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { CONFERENCE_ID, JAZZ_ID } from '../src/catalog.ts';
import { resetDemo } from '../src/db.ts';
import { HOLD_MS } from '../src/reservation.ts';
import { startFakeToss } from './fake-toss.ts';
import { at, startTestServer } from './helpers.ts';

// 실제 가입 세션 통합 테스트
// 다른 예약 테스트(helpers.testSessions)는 jisu·minho 세션을 DB에 직접 넣어 쓴다.
// 이 파일은 가입 API로 회원 A·B를 만들고, 서버가 Set-Cookie로 내준 쿠키만 들고 예약·주문·결제까지 진행한다.
// 비밀번호는 테스트마다 무작위로 만들고 출력하지 않는다.

const secret = () => `test only ${randomBytes(12).toString('hex')}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// 브라우저 하나처럼 쿠키 하나를 들고 다닌다. 서버가 Set-Cookie를 보내면 그 값으로 바꾼다.
function browser(base: string) {
  let cookie = '';
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { cookie, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
    return { status: res.status, body: await res.json() };
  };
  return {
    get cookie() { return cookie; },
    useCookie(value: string) { cookie = value; },
    get: (path: string) => call('GET', path),
    post: (path: string, body?: unknown) => call('POST', path, body),
  };
}

const publicView = (base: string, meetupId: number) => fetch(`${base}/api/public/meetups/${meetupId}`).then(r => r.json());

test('실제 가입 세션: 가입·로그인으로 받은 쿠키만으로 예약·주문·결제하고, 남의 계정·주문·초기화에는 접근하지 못한다', async t => {
  const toss = await startFakeToss();
  const s = await startTestServer(at('19:00:00'), { demo: false, toss: toss.toss });
  t.after(async () => { await s.close(); await toss.close(); });
  const a = browser(s.base);
  const b = browser(s.base);
  const passwordA = secret();
  const passwordB = secret();

  const confBefore = await publicView(s.base, CONFERENCE_ID);
  assert.equal(confBefore.meetup.fee, 35000);
  assert.deepEqual(confBefore.seats, { confirmed: 2, held: 0, remaining: 3 });
  assert.deepEqual((await publicView(s.base, JAZZ_ID)).seats, { confirmed: 4, held: 0, remaining: 1 });

  // 1. 회원가입 및 로그인 성공 — 본문에 role·user를 넣어도 일반 회원, 회원 번호는 서버가 만든다
  const regA = await a.post('/api/auth/register', { loginId: 'Member_A', name: '회원A', password: passwordA, role: 'admin', user: 'jisu' });
  const regB = await b.post('/api/auth/register', { loginId: 'member_b', name: '회원B', password: passwordB });
  assert.equal(regA.status, 201);
  assert.equal(regB.status, 201);
  const idA: string = regA.body.user.id;
  const idB: string = regB.body.user.id;
  assert.match(idA, UUID);
  assert.match(idB, UUID);
  assert.notEqual(idA, idB);
  assert.deepEqual(regA.body.user, { id: idA, name: '회원A', role: 'member' });
  assert.deepEqual((await a.get('/api/auth/session')).body.user, regA.body.user);
  assert.deepEqual((await b.get('/api/auth/session')).body.user, regB.body.user);
  const signupCookieA = a.cookie;
  const loginA = await a.post('/api/auth/login', { loginId: 'member_a', password: passwordA });
  assert.equal(loginA.status, 200);
  assert.equal(loginA.body.user.id, idA);
  assert.notEqual(a.cookie, signupCookieA, '로그인하면 새 쿠키');

  // 2. 중복 아이디 가입 거절 (대소문자만 바꿔도 같은 아이디)
  const dup = await browser(s.base).post('/api/auth/register', { loginId: 'MEMBER_A', name: '다른사람', password: secret() });
  assert.deepEqual(dup, { status: 409, body: { error: 'login_id_taken' } });
  const counts = await s.db.query<{ accounts: number; users: number }>(
    `SELECT (SELECT count(*)::int FROM accounts WHERE login_id IN ('member_a', 'member_b')) AS accounts,
            (SELECT count(*)::int FROM users WHERE name = '다른사람') AS users`,
  );
  assert.deepEqual(counts.rows[0], { accounts: 2, users: 0 }, '거절된 가입은 사용자 행을 남기지 않는다');

  // 3. 잘못된 비밀번호 로그인 거절 — 없는 아이디와 같은 응답, 쿠키 없음
  const stranger = browser(s.base);
  const invalid = { status: 401, body: { error: 'invalid_credentials' } };
  assert.deepEqual(await stranger.post('/api/auth/login', { loginId: 'member_a', password: passwordB }), invalid);
  assert.deepEqual(await stranger.post('/api/auth/login', { loginId: 'nobody_here', password: passwordA }), invalid);
  assert.equal(stranger.cookie, '');

  // 6. A와 B가 마지막 한 자리를 동시에 신청하면 한 명만 확보
  const [applyA, applyB] = await Promise.all([a.post(`/api/meetups/${JAZZ_ID}/apply`), b.post(`/api/meetups/${JAZZ_ID}/apply`)]);
  assert.deepEqual([applyA.body.outcome, applyB.body.outcome].sort(), ['held', 'sold_out']);
  const aWon = applyA.body.outcome === 'held';
  const [winner, loser] = aWon ? [a, b] : [b, a];
  const [winnerId, loserId] = aWon ? [idA, idB] : [idB, idA];
  const held = (aWon ? applyA : applyB).body.view;
  assert.equal(held.me.id, winnerId);
  assert.deepEqual(held.seats, { confirmed: 4, held: 1, remaining: 0 });
  const deadline: number = held.me.status.heldUntil;
  assert.equal(deadline, at('19:00:00') + HOLD_MS);
  const heldRows = await s.db.query('SELECT user_id FROM seats WHERE meetup_id = $1 AND status = $2', [JAZZ_ID, 'held']);
  assert.deepEqual(heldRows.rows, [{ user_id: winnerId }], '좌석 주인은 가입 때 발급한 회원 번호');

  // 7. 같은 회원이 다시 신청해도 마감 시각 유지
  s.clock.set(at('19:05:00'));
  const again = await winner.post(`/api/meetups/${JAZZ_ID}/apply`);
  assert.equal(again.body.outcome, 'already_held');
  assert.equal(again.body.view.me.status.heldUntil, deadline);
  assert.deepEqual(again.body.view.seats, { confirmed: 4, held: 1, remaining: 0 });

  // 5. URL·본문의 user 값을 바꿔도 다른 회원에 접근 불가
  for (const spoof of [winnerId, 'jisu']) {
    const peek = await loser.get(`/api/meetups/${JAZZ_ID}?user=${spoof}`);
    assert.equal(peek.body.me.id, loserId);
    assert.deepEqual(peek.body.me.status, { state: 'none' });
    assert.deepEqual([peek.body.me.payments, peek.body.me.orders], [[], []]);
    const list = await loser.get(`/api/meetups?user=${spoof}`);
    assert.equal(list.body.me.id, loserId);
    assert.deepEqual(list.body.meetups.find((m: { id: number }) => m.id === JAZZ_ID).myStatus, { state: 'none' });
    const forged = await loser.post(`/api/meetups/${JAZZ_ID}/apply?user=${spoof}`, { user: spoof });
    assert.equal(forged.body.outcome, 'sold_out');
    assert.equal(forged.body.view.me.id, loserId);
  }
  assert.equal((await winner.get(`/api/meetups/${JAZZ_ID}`)).body.me.status.heldUntil, deadline, '위조 요청 뒤에도 마감 그대로');

  // 8. 다른 회원의 주문 조회·승인·재확인 차단 (결제사에도 요청이 가지 않음)
  const created = await winner.post(`/api/meetups/${JAZZ_ID}/orders`, { amount: 100, user: loserId });
  assert.equal(created.body.outcome, 'order_created');
  const order = created.body.order;
  assert.equal(order.userId, winnerId);
  assert.equal(order.amount, 25000);
  assert.equal((await loser.post(`/api/meetups/${JAZZ_ID}/orders`, { user: winnerId })).body.outcome, 'not_held');
  const paymentKey = toss.authorize(order.orderId, order.amount);
  const hidden = { status: 404, body: { outcome: 'unknown_order' } };
  assert.deepEqual(await loser.get(`/api/orders/${order.orderId}`), hidden);
  assert.deepEqual(await loser.post('/api/payments/confirm', { orderId: order.orderId, paymentKey, amount: order.amount }), hidden);
  assert.deepEqual(await loser.post(`/api/payments/${order.orderId}/check`), hidden);
  assert.deepEqual([toss.log.confirmRequests.length, toss.log.lookups], [0, 0]);
  assert.equal((await s.db.query('SELECT status FROM orders WHERE order_id = $1', [order.orderId])).rows[0].status, 'created');

  const paid = await winner.post('/api/payments/confirm', { orderId: order.orderId, paymentKey, amount: order.amount });
  assert.equal(paid.body.outcome, 'paid');
  const reservationNo: string = paid.body.reservationNo;
  assert.match(reservationNo, /^M1-[2-9A-HJ-NP-Z]{6}$/);
  assert.equal(toss.log.approvals, 1);
  assert.deepEqual(await loser.get(`/api/orders/${order.orderId}`), hidden, '결제 뒤에도 남의 주문은 보이지 않음');
  const myList = (await winner.get('/api/meetups')).body.meetups.find((m: { id: number }) => m.id === JAZZ_ID);
  const otherList = (await loser.get('/api/meetups')).body.meetups.find((m: { id: number }) => m.id === JAZZ_ID);
  assert.deepEqual([myList.myReservationNo, otherList.myReservationNo], [reservationNo, null]);

  // 9. 일반 회원의 데이터 초기화 차단 (일반 모드에서는 시연 도구 자체가 없음)
  for (const user of [loser, winner]) {
    assert.equal((await user.post(`/api/meetups/${JAZZ_ID}/demo/reset`)).status, 404);
    assert.equal((await user.post('/api/demo/hold-time', { seconds: 30 })).status, 404);
  }
  const jazzAfter = (await winner.get(`/api/meetups/${JAZZ_ID}`)).body;
  assert.deepEqual(jazzAfter.seats, { confirmed: 5, held: 0, remaining: 0 });
  assert.equal(jazzAfter.me.reservationNo, reservationNo);

  // 10. 재즈 예약이 컨퍼런스 좌석과 가격에 영향 없음
  const confAfter = await publicView(s.base, CONFERENCE_ID);
  assert.equal(confAfter.meetup.fee, 35000);
  assert.deepEqual(confAfter.seats, confBefore.seats);
  const myConf = (await winner.get(`/api/meetups/${CONFERENCE_ID}`)).body.me;
  assert.deepEqual([myConf.status, myConf.payments, myConf.orders], [{ state: 'none' }, [], []]);
  const confRows = await s.db.query<{ n: number }>(
    `SELECT (SELECT count(*) FROM seats WHERE meetup_id = $1 AND user_id = ANY($2))
          + (SELECT count(*) FROM orders WHERE meetup_id = $1)::int AS n`, [CONFERENCE_ID, [idA, idB]],
  );
  assert.equal(Number(confRows.rows[0]!.n), 0);

  // 가입부터 예약까지 DB에 남은 것: 사용자 → 계정(해시) → 세션(해시) → 좌석 → 주문
  const stored = await s.db.query(
    `SELECT u.name, a.login_id, a.role, length(a.password_hash) AS hash_len, length(a.password_salt) AS salt_len,
            s.status AS seat, s.reservation_no, o.status AS order_status, o.amount_krw
     FROM users u JOIN accounts a ON a.user_id = u.id
     JOIN seats s ON s.user_id = u.id AND s.meetup_id = $2
     JOIN orders o ON o.user_id = u.id AND o.meetup_id = $2
     WHERE u.id = $1`, [winnerId, JAZZ_ID],
  );
  assert.deepEqual(stored.rows, [{
    name: aWon ? '회원A' : '회원B', login_id: aWon ? 'member_a' : 'member_b', role: 'member', hash_len: 128, salt_len: 32,
    seat: 'confirmed', reservation_no: reservationNo, order_status: 'paid', amount_krw: 25000,
  }]);
  const plain = await s.db.query(
    'SELECT count(*)::int AS n FROM accounts WHERE password_hash IN ($1, $2) OR password_salt IN ($1, $2)', [passwordA, passwordB],
  );
  assert.equal(plain.rows[0].n, 0, '비밀번호 원문은 저장하지 않음');

  // 4. 로그아웃 후 기존 세션 사용 불가 — 쿠키를 그대로 다시 보내도 401
  const oldCookie = winner.cookie;
  const tokenHash = createHash('sha256').update(oldCookie.split('=')[1]!).digest('hex');
  assert.equal((await winner.post('/api/auth/logout')).status, 200);
  assert.equal((await s.db.query('SELECT count(*)::int AS n FROM auth_sessions WHERE token_hash = $1', [tokenHash])).rows[0].n, 0);
  const replay = browser(s.base);
  replay.useCookie(oldCookie);
  assert.equal((await replay.get('/api/auth/session')).body.user, null);
  const loginRequired = { status: 401, body: { error: 'login_required' } };
  assert.deepEqual(await replay.get('/api/meetups'), loginRequired);
  assert.deepEqual(await replay.get(`/api/orders/${order.orderId}`), loginRequired);
  assert.deepEqual(await replay.post(`/api/meetups/${CONFERENCE_ID}/apply`), loginRequired);
  assert.deepEqual((await publicView(s.base, CONFERENCE_ID)).seats, confBefore.seats);
  assert.deepEqual((await loser.get('/api/auth/session')).body.user.id, loserId, '다른 회원의 세션은 그대로');
});

test('실제 가입 세션 B1: 가입한 두 회원이 재즈 마지막 자리에 동시에 신청하면 10번 모두 한 명만 확보한다', async t => {
  const s = await startTestServer(at('19:00:00'), { demo: false });
  t.after(s.close);
  const members = [browser(s.base), browser(s.base)];
  const ids: string[] = [];
  for (const [i, m] of members.entries()) {
    const reg = await m.post('/api/auth/register', { loginId: `racer_${i}`, name: `경쟁${i}`, password: secret() });
    assert.equal(reg.status, 201);
    ids.push(reg.body.user.id);
  }

  const wins = [0, 0];
  for (let round = 1; round <= 10; round++) {
    await resetDemo(s.db, JAZZ_ID, at('19:00:00')); // 테스트 스키마에서만 직접 되돌린다
    const results = await Promise.all(members.map(m => m.post(`/api/meetups/${JAZZ_ID}/apply`)));
    const outcomes = results.map(r => r.body.outcome);
    assert.deepEqual([...outcomes].sort(), ['held', 'sold_out'], `${round}번째`);
    const winner = outcomes.indexOf('held');
    wins[winner]!++;
    const owners = await s.db.query('SELECT user_id FROM seats WHERE meetup_id = $1 AND status = $2', [JAZZ_ID, 'held']);
    assert.deepEqual(owners.rows, [{ user_id: ids[winner] }], `${round}번째`);
  }
  t.diagnostic(`10번 모두 한 명만 확보 (회원0 ${wins[0]}번, 회원1 ${wins[1]}번)`);
});

test('실제 가입 세션 · 시연 모드: 웹으로 가입한 회원은 관리자 권한을 받지 못하고 초기화·확보 시간 변경이 거절된다', async t => {
  const s = await startTestServer(at('19:00:00')); // 시연 모드
  t.after(s.close);
  const m = browser(s.base);
  const reg = await m.post('/api/auth/register', { loginId: 'demo_member', name: '시연회원', password: secret(), role: 'admin' });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.user.role, 'member');
  assert.match(m.cookie, /^jazz_demo_session=/);
  assert.equal((await m.post(`/api/meetups/${JAZZ_ID}/apply`)).body.outcome, 'held');

  const denied = { status: 403, body: { error: 'admin_required' } };
  assert.deepEqual(await m.post(`/api/meetups/${JAZZ_ID}/demo/reset`, { role: 'admin' }), denied);
  assert.deepEqual(await m.post('/api/demo/hold-time', { seconds: 30 }), denied);

  const view = (await m.get(`/api/meetups/${JAZZ_ID}`)).body;
  assert.equal(view.me.status.state, 'held');
  assert.equal(view.me.status.heldUntil, at('19:00:00') + HOLD_MS);
  assert.deepEqual(view.seats, { confirmed: 4, held: 1, remaining: 0 });
  assert.equal(view.settings.holdSeconds, HOLD_MS / 1000);
});
