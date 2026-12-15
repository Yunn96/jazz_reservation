import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONFERENCE_ID, JAZZ_ID } from '../src/catalog.ts';
import { ensureCatalog, ensureSchema } from '../src/db.ts';
import { getView } from '../src/reservation.ts';
import { at, createTestSchema, startTestServer } from './helpers.ts';

// E1: 여러 모임 목록 → 행사 상세 → 선택한 행사의 좌석 확보와 모의 결제.
// 시작 상태: 재즈(1번) 확정 4 / 잔여 1, 25,000원 · 컨퍼런스(2번) 확정 2 / 잔여 3, 35,000원

test('목록: 재즈 살롱과 컨퍼런스를 일정 순서로, 참가비·잔여석과 함께 DB에서 읽는다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);

  const list = await s.list('minho');

  assert.equal(list.me.name, '민호');
  assert.deepEqual(
    list.meetups.map((m: any) => [m.id, m.category, m.title, m.fee, m.capacity, m.seats.remaining, m.myStatus.state]),
    [
      [JAZZ_ID, '재즈 살롱', '금요일 밤, 재즈 살롱', 25000, 5, 1, 'none'],
      [CONFERENCE_ID, '컨퍼런스', '작은 팀의 AI 제품 컨퍼런스', 35000, 5, 3, 'none'],
    ],
  );
});

test('상세: 선택한 행사의 소개·프로그램·일시·장소·참가비·잔여석을 보여준다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);

  const conf = await s.state('minho', CONFERENCE_ID);

  assert.match(conf.meetup.description, /작은 팀은 고객의 첫 질문/);
  assert.deepEqual(conf.meetup.program[0], { time: '14:00', title: '두 팀의 제품 출시 이야기' });
  assert.equal(conf.meetup.program.length, 3);
  assert.equal(conf.meetup.beginsAt, Date.parse('2026-12-19T14:00:00+09:00'));
  assert.equal(conf.meetup.endsAt, Date.parse('2026-12-19T16:00:00+09:00'));
  assert.equal(conf.meetup.venue, '대전 · 유성 커뮤니티홀');
  assert.equal(conf.meetup.fee, 35000);
  assert.deepEqual(conf.seats, { confirmed: 2, held: 0, remaining: 3 });
  assert.deepEqual(conf.me.status, { state: 'none' });
  assert.deepEqual(conf.me.payments, []);
});

test('완료 기준: 지수가 재즈 마지막 자리를 확보·결제해도 컨퍼런스는 그대로이고, 민호는 컨퍼런스에 신청할 수 있다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);
  const confBefore: Record<string, any> = {
    jisu: await s.state('jisu', CONFERENCE_ID),
    minho: await s.state('minho', CONFERENCE_ID),
  };

  // 1) 지수가 재즈의 마지막 자리를 확보하면, 민호 목록에서 재즈 잔여석만 0이 된다.
  assert.equal((await s.apply('jisu', JAZZ_ID)).outcome, 'held');
  const minhoList = Object.fromEntries((await s.list('minho')).meetups.map((m: any) => [m.id, m]));
  assert.equal(minhoList[JAZZ_ID].seats.remaining, 0);
  assert.equal(minhoList[CONFERENCE_ID].seats.remaining, 3);

  // 2) 지수가 재즈 결제에 성공해도 컨퍼런스의 가격·잔여석·결제 기록은 그대로다.
  s.clock.set(at('19:05:00'));
  const paid = await s.pay('jisu', 'success', JAZZ_ID);
  assert.equal(paid.outcome, 'confirmed');
  assert.deepEqual(paid.view.seats, { confirmed: 5, held: 0, remaining: 0 });

  for (const user of ['jisu', 'minho']) {
    const after = await s.state(user, CONFERENCE_ID);
    assert.equal(after.meetup.fee, 35000, user);
    assert.deepEqual(after.meetup, confBefore[user].meetup, user);
    assert.deepEqual(after.seats, { confirmed: 2, held: 0, remaining: 3 }, user);
    assert.deepEqual(after.me.payments, [], user);
    assert.deepEqual(after.me.status, { state: 'none' }, user);
  }
  assert.deepEqual((await s.state('jisu', JAZZ_ID)).me.payments, [
    { at: at('19:05:00'), result: 'success', outcome: 'confirmed' },
  ]);

  // 3) 민호는 컨퍼런스에 신청할 수 있다. (재즈는 여전히 매진)
  const minhoConf = await s.apply('minho', CONFERENCE_ID);
  assert.equal(minhoConf.outcome, 'held');
  assert.deepEqual(minhoConf.view.me.status, { state: 'held', heldUntil: at('19:15:00') });
  assert.deepEqual(minhoConf.view.seats, { confirmed: 2, held: 1, remaining: 2 });
  assert.equal((await s.apply('minho', JAZZ_ID)).outcome, 'sold_out');
});

test('행사별 규칙: 같은 사람이 두 행사를 각각 확보하고, 중복 신청·만료·결제 실패와 재시도는 행사마다 따로 적용된다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);

  assert.equal((await s.apply('jisu', JAZZ_ID)).outcome, 'held'); // 재즈 마감 19:10
  s.clock.set(at('19:03:00'));
  const conf = await s.apply('jisu', CONFERENCE_ID); // 컨퍼런스 마감 19:13
  assert.equal(conf.outcome, 'held');
  assert.deepEqual(conf.view.me.status, { state: 'held', heldUntil: at('19:13:00') });

  // 중복 신청은 그 행사 안에서만 막히고, 어느 행사의 마감도 바뀌지 않는다. (R2)
  s.clock.set(at('19:04:00'));
  assert.equal((await s.apply('jisu', JAZZ_ID)).outcome, 'already_held');
  assert.deepEqual((await s.state('jisu', JAZZ_ID)).me.status, { state: 'held', heldUntil: at('19:10:00') });
  assert.deepEqual((await s.state('jisu', CONFERENCE_ID)).me.status, { state: 'held', heldUntil: at('19:13:00') });

  // 컨퍼런스 결제 실패는 컨퍼런스 기록에만 남는다. (R5)
  s.clock.set(at('19:05:00'));
  assert.equal((await s.pay('jisu', 'fail', CONFERENCE_ID)).outcome, 'payment_failed');
  assert.deepEqual((await s.state('jisu', JAZZ_ID)).me.payments, []);

  // 19:10:00: 재즈만 만료되고 컨퍼런스 확보는 아직 유효하다. (R1)
  s.clock.set(at('19:10:00'));
  const jazz = await s.state('jisu', JAZZ_ID);
  assert.deepEqual(jazz.me.status, { state: 'none' });
  assert.deepEqual(jazz.seats, { confirmed: 4, held: 0, remaining: 1 });
  assert.equal((await s.pay('jisu', 'success', JAZZ_ID)).outcome, 'expired'); // R4

  // 컨퍼런스는 실패 뒤 재시도로 확정된다.
  const confPaid = await s.pay('jisu', 'success', CONFERENCE_ID);
  assert.equal(confPaid.outcome, 'confirmed');
  assert.deepEqual(confPaid.view.seats, { confirmed: 3, held: 0, remaining: 2 });
  assert.deepEqual(confPaid.view.me.payments, [
    { at: at('19:10:00'), result: 'success', outcome: 'confirmed' },
    { at: at('19:05:00'), result: 'fail', outcome: 'payment_failed' },
  ]);
  assert.deepEqual((await s.state('jisu', JAZZ_ID)).me.payments, [
    { at: at('19:10:00'), result: 'success', outcome: 'expired' },
  ]);
});

test('동시 신청: 두 행사에 동시에 들어온 신청은 서로 막지 않고, 재즈 마지막 자리는 한 명만 가져간다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);

  const [jisuJazz, minhoJazz, jisuConf, minhoConf] = await Promise.all([
    s.apply('jisu', JAZZ_ID),
    s.apply('minho', JAZZ_ID),
    s.apply('jisu', CONFERENCE_ID),
    s.apply('minho', CONFERENCE_ID),
  ]);

  assert.deepEqual([jisuJazz.outcome, minhoJazz.outcome].sort(), ['held', 'sold_out']);
  assert.equal(jisuConf.outcome, 'held');
  assert.equal(minhoConf.outcome, 'held');
  assert.deepEqual((await s.state('jisu', JAZZ_ID)).seats, { confirmed: 4, held: 1, remaining: 0 });
  assert.deepEqual((await s.state('jisu', CONFERENCE_ID)).seats, { confirmed: 2, held: 2, remaining: 1 });
});

test('없는 행사 번호와 잘못된 주소는 404로 거절하고, 상세 화면 주소는 화면을 돌려준다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);

  for (const path of ['/api/meetups/99?user=jisu', '/api/meetups/abc?user=jisu']) {
    const res = await s.get(path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { error: 'unknown_meetup' });
  }
  const apply = await fetch(`${s.base}/api/meetups/99/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: s.cookie('jisu') },
    body: JSON.stringify({ user: 'jisu' }),
  });
  assert.equal(apply.status, 404);

  const page = await fetch(`${s.base}/meetups/${CONFERENCE_ID}?user=minho`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /모이는 저녁/);
});

// 1~3일차 구조(행사 1개)의 표와 데이터를 그대로 만든 뒤, 여러 행사 구조로 올린다.
const OLD_SCHEMA = `
  CREATE TABLE users (id text PRIMARY KEY, name text NOT NULL);
  CREATE TABLE meetups (id integer PRIMARY KEY, title text NOT NULL, starts_at text NOT NULL, venue text NOT NULL,
    description text NOT NULL, capacity integer NOT NULL CHECK (capacity > 0));
  CREATE TABLE seats (
    meetup_id integer NOT NULL REFERENCES meetups(id), seat_no integer NOT NULL,
    status text NOT NULL CHECK (status IN ('free', 'held', 'confirmed')), user_id text REFERENCES users(id),
    held_until timestamptz, confirmed_at timestamptz, PRIMARY KEY (meetup_id, seat_no),
    CHECK ((status = 'free') = (user_id IS NULL)), CHECK (status <> 'held' OR held_until IS NOT NULL));
  CREATE UNIQUE INDEX seats_one_per_user ON seats (meetup_id, user_id) WHERE user_id IS NOT NULL;
  CREATE TABLE payment_attempts (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, meetup_id integer NOT NULL REFERENCES meetups(id),
    user_id text NOT NULL REFERENCES users(id), requested_at timestamptz NOT NULL,
    result text NOT NULL CHECK (result IN ('success', 'fail')),
    outcome text NOT NULL CHECK (outcome IN ('confirmed', 'payment_failed', 'already_confirmed', 'expired', 'not_held')),
    seat_no integer);
  CREATE INDEX payment_attempts_by_user ON payment_attempts (meetup_id, user_id, id);

  INSERT INTO users VALUES ('jisu', '지수'), ('minho', '민호'), ('seoyeon', '서연'), ('doyun', '도윤'),
    ('harin', '하린'), ('taeo', '태오');
  INSERT INTO meetups VALUES (1, '금요일 밤 재즈 잼 세션', '12월 18일 (금) 오후 8시', '연남동 ‘느린 오후’ 2층',
    '피아노 트리오의 짧은 공연 뒤, 다 함께 스탠더드 곡으로 즉흥 연주를 나눠요.', 5);
  INSERT INTO seats VALUES
    (1, 1, 'confirmed', 'seoyeon', NULL, '2026-12-02 11:57:58.693+09'),
    (1, 2, 'confirmed', 'doyun',   NULL, '2026-12-02 11:57:58.693+09'),
    (1, 3, 'confirmed', 'harin',   NULL, '2026-12-02 11:57:58.693+09'),
    (1, 4, 'confirmed', 'taeo',    NULL, '2026-12-02 11:57:58.693+09'),
    (1, 5, 'confirmed', 'jisu',    '2026-12-04 16:45:00+09', '2026-12-04 16:40:00.123+09');
  INSERT INTO payment_attempts (meetup_id, user_id, requested_at, result, outcome, seat_no) VALUES
    (1, 'jisu', '2026-12-04 16:39:00.456+09', 'fail', 'payment_failed', 5),
    (1, 'jisu', '2026-12-04 16:40:00.123+09', 'success', 'confirmed', 5);
`;

test('보존: 예전 구조의 재즈 예약·결제 기록은 여러 행사 구조로 바꿔도 그대로 남고, 다시 실행해도 같다', async (t) => {
  const pgt = await createTestSchema({ setup: false });
  t.after(pgt.drop);
  await pgt.db.query(OLD_SCHEMA);

  const seatsSql = `SELECT meetup_id, seat_no, status, user_id, held_until, confirmed_at
                    FROM seats WHERE meetup_id = 1 ORDER BY seat_no`;
  const paymentsSql = `SELECT id, meetup_id, user_id, requested_at, result, outcome, seat_no
                       FROM payment_attempts ORDER BY id`;
  const seatsBefore = (await pgt.db.query(seatsSql)).rows;
  const paymentsBefore = (await pgt.db.query(paymentsSql)).rows;

  for (const run of [1, 2]) {
    await ensureSchema(pgt.db);
    await ensureCatalog(pgt.db, at('19:30:00'));

    assert.deepEqual((await pgt.db.query(seatsSql)).rows, seatsBefore, `${run}번째 실행: 재즈 좌석`);
    assert.deepEqual((await pgt.db.query(paymentsSql)).rows, paymentsBefore, `${run}번째 실행: 결제 기록`);
    const seatCount = await pgt.db.query('SELECT meetup_id, count(*)::int AS n FROM seats GROUP BY 1 ORDER BY 1');
    assert.deepEqual(seatCount.rows, [{ meetup_id: 1, n: 5 }, { meetup_id: 2, n: 5 }], `${run}번째 실행: 좌석 수`);
  }

  // 재즈 행사는 시안 내용으로 한 번 채워지고(정원·좌석은 그대로), 지수의 기존 결제 기록은 재즈 상세에만 보인다.
  const jazz = await getView(pgt.db, JAZZ_ID, 'jisu', at('19:30:00'));
  assert.equal(jazz.meetup.title, '금요일 밤, 재즈 살롱');
  assert.equal(jazz.meetup.category, '재즈 살롱');
  assert.equal(jazz.meetup.fee, 25000);
  assert.equal(jazz.meetup.capacity, 5);
  assert.deepEqual(jazz.me.status, { state: 'confirmed' });
  assert.deepEqual(jazz.seats, { confirmed: 5, held: 0, remaining: 0 });
  assert.deepEqual(
    jazz.me.payments.map((p) => [p.result, p.outcome]),
    [['success', 'confirmed'], ['fail', 'payment_failed']],
  );

  const conf = await getView(pgt.db, CONFERENCE_ID, 'jisu', at('19:30:00'));
  assert.deepEqual(conf.seats, { confirmed: 2, held: 0, remaining: 3 });
  assert.deepEqual(conf.me.payments, []);
});
