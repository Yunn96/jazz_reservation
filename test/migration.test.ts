import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateSqliteToPostgres } from '../src/migrate-sqlite.ts';
import { applyForSeat, getView } from '../src/reservation.ts';
import { JAZZ_ID } from '../src/catalog.ts';
import { createTestSchema } from './helpers.ts';

// 1~2일차 SQLite 장부와 같은 구조·같은 모양의 데이터를 임시 파일로 만든다.
// 지수가 12/2 12:01:13.095에 5번 자리를 확보했고(마감 12:11:13.095) 아직 아무도 가져가지 않은 상태.
const CONFIRMED_AT = 1796180278693;
const JISU_HELD_UNTIL = 1796181073095;

function makeSqliteFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'jazz-migrate-'));
  const path = join(dir, 'jazz.db');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE meetups (id INTEGER PRIMARY KEY, title TEXT NOT NULL, starts_at TEXT NOT NULL,
      venue TEXT NOT NULL, description TEXT NOT NULL, capacity INTEGER NOT NULL);
    CREATE TABLE seats (meetup_id INTEGER NOT NULL, seat_no INTEGER NOT NULL, status TEXT NOT NULL,
      user_id TEXT, held_until INTEGER, confirmed_at INTEGER, PRIMARY KEY (meetup_id, seat_no));
  `);
  const users = [['jisu', '지수'], ['minho', '민호'], ['seoyeon', '서연'], ['doyun', '도윤'], ['harin', '하린'], ['taeo', '태오']];
  for (const [id, name] of users) db.prepare('INSERT INTO users VALUES (?, ?)').run(id!, name!);
  db.prepare('INSERT INTO meetups VALUES (1, ?, ?, ?, ?, 5)').run(
    '금요일 밤 재즈 잼 세션',
    '12월 18일 (금) 오후 8시',
    '연남동 ‘느린 오후’ 2층',
    '피아노 트리오의 짧은 공연 뒤, 다 함께 스탠더드 곡으로 즉흥 연주를 나눠요.',
  );
  ['seoyeon', 'doyun', 'harin', 'taeo'].forEach((u, i) =>
    db.prepare(`INSERT INTO seats VALUES (1, ?, 'confirmed', ?, NULL, ?)`).run(i + 1, u, CONFIRMED_AT),
  );
  db.prepare(`INSERT INTO seats VALUES (1, 5, 'held', 'jisu', ?, NULL)`).run(JISU_HELD_UNTIL);
  db.close();
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('이관: SQLite의 사용자·모임·좌석·마감 시각이 PostgreSQL에 그대로 옮겨진다', async (t) => {
  const sqlite = makeSqliteFixture();
  const pgt = await createTestSchema();
  t.after(async () => {
    await pgt.drop();
    sqlite.cleanup();
  });

  const report = await migrateSqliteToPostgres(pgt.db, sqlite.path);

  assert.deepEqual(report.inserted, { users: 6, meetups: 1, seats: 5 });
  assert.deepEqual(report.differences, []);

  // 마감 시각이 밀리초까지 같아서, 마감 1ms 전에는 지수의 확보가 유효하고 정각에는 만료된다.
  const before = await getView(pgt.db, JAZZ_ID, 'jisu', JISU_HELD_UNTIL - 1);
  assert.deepEqual(before.me.status, { state: 'held', heldUntil: JISU_HELD_UNTIL });
  assert.deepEqual(before.seats, { confirmed: 4, held: 1, remaining: 0 });

  const onTime = await getView(pgt.db, JAZZ_ID, 'jisu', JISU_HELD_UNTIL);
  assert.deepEqual(onTime.me.status, { state: 'none' });
  assert.deepEqual(onTime.seats, { confirmed: 4, held: 0, remaining: 1 });
});

test('이관을 다시 실행해도 중복되지 않고, 이관 뒤 바뀐 예약을 되돌리지 않는다', async (t) => {
  const sqlite = makeSqliteFixture();
  const pgt = await createTestSchema();
  t.after(async () => {
    await pgt.drop();
    sqlite.cleanup();
  });

  await migrateSqliteToPostgres(pgt.db, sqlite.path);

  // 두 번째 실행: 새로 넣는 행이 없고, 여전히 일치한다.
  const second = await migrateSqliteToPostgres(pgt.db, sqlite.path);
  assert.deepEqual(second.inserted, { users: 0, meetups: 0, seats: 0 });
  assert.deepEqual(second.skipped, { users: 6, meetups: 1, seats: 5 });
  assert.deepEqual(second.differences, []);

  const counts = await pgt.db.query(
    'SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM meetups)::int AS meetups, (SELECT count(*) FROM seats)::int AS seats',
  );
  assert.deepEqual(counts.rows[0], { users: 6, meetups: 1, seats: 5 });

  // 이관 뒤 앱에서 민호가 만료된 5번 자리를 가져간다.
  const minhoAt = JISU_HELD_UNTIL + 60_000;
  assert.equal(await applyForSeat(pgt.db, JAZZ_ID, 'minho', minhoAt), 'held');

  // 세 번째 실행: 민호의 예약을 SQLite 값(지수)으로 되돌리지 않고, 차이로만 알려 준다.
  const third = await migrateSqliteToPostgres(pgt.db, sqlite.path);
  assert.deepEqual(third.inserted, { users: 0, meetups: 0, seats: 0 });
  assert.ok(third.differences.some((d) => d.startsWith('seats[1-5].user_id')));

  const view = await getView(pgt.db, JAZZ_ID, 'minho', minhoAt);
  assert.deepEqual(view.me.status, { state: 'held', heldUntil: minhoAt + 10 * 60_000 });
});
