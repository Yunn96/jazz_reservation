import pg from 'pg';
import { CATALOG, type EventDef, findEvent } from './catalog.ts';

// 연결 묶음(pool). 요청이 올 때마다 쉬고 있는 연결 하나를 빌려 쓰고 돌려준다.
export type Db = pg.Pool;
// 트랜잭션 하나 = 빌린 연결 하나. BEGIN부터 COMMIT까지 반드시 같은 연결로 보낸다.
export type Tx = pg.PoolClient;
// 단순 조회는 pool이든 트랜잭션 연결이든 상관없다.
export type Queryable = Db | Tx;

export const USERS = [
  { id: 'jisu', name: '지수' },
  { id: 'minho', name: '민호' },
  { id: 'seoyeon', name: '서연' },
  { id: 'doyun', name: '도윤' },
  { id: 'harin', name: '하린' },
  { id: 'taeo', name: '태오' },
];

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

// schema를 주면 그 스키마 안의 표만 보고 쓴다. (테스트가 개발용 표와 섞이지 않게 할 때 사용)
export function openDb({ connectionString, schema }: { connectionString: string; schema?: string }): Db {
  if (schema !== undefined && !SCHEMA_NAME.test(schema)) throw new Error(`잘못된 스키마 이름: ${schema}`);
  return new pg.Pool({
    connectionString,
    options: schema ? `-c search_path=${schema}` : undefined,
  });
}

// URL에 들어간 연결 옵션이 search_path를 덮어써도 다른 스키마에서 시연 도구를 실행하지 않는다.
export async function assertSchema(db: Db, expected: string) {
  const result = await db.query('SELECT current_schema() AS active');
  if (result.rows[0]?.active !== expected) throw new Error('시연 전용 스키마에 연결되지 않아 중단했어요.');
}

// 표 만들기와 표 고치기. 몇 번을 실행해도 결과가 같다(멱등).
// 새 DB든 예전 구조의 DB든 같은 순서로 실행해 같은 구조가 된다.
export async function ensureSchema(db: Db) {
  await inTransaction(db, async (tx) => {
    // 서버 두 개가 동시에 시작해도 표 만들기가 겹치지 않게 한 줄로 세운다.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('jazz_reservation.schema'))`);
    await tx.query(`
      CREATE TABLE IF NOT EXISTS users (
        id   text PRIMARY KEY,
        name text NOT NULL
      );

      -- 기존 시연용 사용자와 가입 계정은 분리한다. 세션은 가입한 계정에만 연결된다.
      CREATE TABLE IF NOT EXISTS accounts (
        user_id       text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        login_id      text UNIQUE NOT NULL,
        password_salt text NOT NULL,
        password_hash text NOT NULL,
        role          text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin'))
      );
      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash text PRIMARY KEY,
        user_id    text NOT NULL REFERENCES accounts(user_id) ON DELETE CASCADE,
        expires_at timestamptz NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_by_expiry ON auth_sessions (expires_at);
      CREATE INDEX IF NOT EXISTS auth_sessions_by_user ON auth_sessions (user_id);

      CREATE TABLE IF NOT EXISTS meetups (
        id          integer PRIMARY KEY,
        title       text    NOT NULL,
        starts_at   text    NOT NULL,  -- 1~3일차 표시용 일정 문구. 지금 화면은 begins_at/ends_at을 쓴다.
        venue       text    NOT NULL,
        description text    NOT NULL,
        capacity    integer NOT NULL CHECK (capacity > 0)
      );

      -- 정원만큼 자리를 행으로 미리 만들어 둔다. 자리 1개 = 행 1개.
      -- status: free(빈자리) / held(임시 확보, 결제 대기) / confirmed(예약 확정)
      CREATE TABLE IF NOT EXISTS seats (
        meetup_id    integer     NOT NULL REFERENCES meetups(id),
        seat_no      integer     NOT NULL,
        status       text        NOT NULL CHECK (status IN ('free', 'held', 'confirmed')),
        user_id      text        REFERENCES users(id),
        held_until   timestamptz,  -- 결제 마감 시각
        confirmed_at timestamptz,
        PRIMARY KEY (meetup_id, seat_no),
        CHECK ((status = 'free') = (user_id IS NULL)),       -- 빈자리에만 주인이 없다
        CHECK (status <> 'held' OR held_until IS NOT NULL)   -- 결제 대기에는 마감 시각이 있다
      );

      -- 한 모임에서 한 사람은 최대 한 자리만 가진다.
      CREATE UNIQUE INDEX IF NOT EXISTS seats_one_per_user
        ON seats (meetup_id, user_id) WHERE user_id IS NOT NULL;

      -- 결제 시도 기록. seats가 '지금 상태'라면 이 표는 '있었던 일'이다. 지우거나 고치지 않고 쌓기만 한다.
      CREATE TABLE IF NOT EXISTS payment_attempts (
        id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        meetup_id    integer     NOT NULL REFERENCES meetups(id),
        user_id      text        NOT NULL REFERENCES users(id),
        requested_at timestamptz NOT NULL,  -- 서버가 결제 요청을 받은 시각 (R9)
        result       text        NOT NULL CHECK (result IN ('success', 'fail')),  -- 모의 결제에서 누른 결과
        outcome      text        NOT NULL CHECK (outcome IN
                       ('confirmed', 'payment_failed', 'already_confirmed', 'expired', 'not_held')),
        seat_no      integer
      );
      CREATE INDEX IF NOT EXISTS payment_attempts_by_user ON payment_attempts (meetup_id, user_id, id);

      -- ── 2026-12-04 E1: 여러 행사 ─────────────────────────────
      -- 목록·상세 화면에 필요한 행사 정보. 예전 행(1번 재즈)은 ensureCatalog가 한 번 채운다.
      ALTER TABLE meetups
        ADD COLUMN IF NOT EXISTS category    text,         -- 재즈 살롱 / 컨퍼런스
        ADD COLUMN IF NOT EXISTS poster_text text,
        ADD COLUMN IF NOT EXISTS theme       text,
        ADD COLUMN IF NOT EXISTS host        text,
        ADD COLUMN IF NOT EXISTS begins_at   timestamptz,
        ADD COLUMN IF NOT EXISTS ends_at     timestamptz,
        ADD COLUMN IF NOT EXISTS fee_krw     integer CHECK (fee_krw >= 0),  -- 1인 참가비(원)
        ADD COLUMN IF NOT EXISTS program     jsonb;        -- [{time, title}, …] 화면에 그대로 보여주는 순서표

      -- 결제를 시도한 순간의 참가비. 나중에 참가비가 바뀌어도 기록은 그때 금액으로 남는다.
      ALTER TABLE payment_attempts ADD COLUMN IF NOT EXISTS amount_krw integer;

      -- ── 2026-12-07 E2: 결제사 테스트 결제창 → 예약번호 ─────────────
      -- paying(결제 확인 중): 마감 전에 승인 처리를 시작한 좌석. 결제사의 최종 결과를 확인할 때까지
      -- 마감 시각이 지나도 아무에게도 넘어가지 않는다. (P2) 원래 마감 시각(held_until)은 그대로 들고 있다.
      ALTER TABLE seats DROP CONSTRAINT IF EXISTS seats_status_check;
      ALTER TABLE seats ADD CONSTRAINT seats_status_check
        CHECK (status IN ('free', 'held', 'paying', 'confirmed'));
      ALTER TABLE seats DROP CONSTRAINT IF EXISTS seats_paying_has_deadline;
      ALTER TABLE seats ADD CONSTRAINT seats_paying_has_deadline
        CHECK (status <> 'paying' OR held_until IS NOT NULL);

      -- 예약번호: 확정되는 순간 한 번만 붙는다. 같은 번호는 두 번 나올 수 없고, 확정된 자리에만 있다.
      ALTER TABLE seats ADD COLUMN IF NOT EXISTS reservation_no text;
      CREATE UNIQUE INDEX IF NOT EXISTS seats_reservation_no ON seats (reservation_no) WHERE reservation_no IS NOT NULL;
      ALTER TABLE seats DROP CONSTRAINT IF EXISTS seats_reservation_only_confirmed;
      ALTER TABLE seats ADD CONSTRAINT seats_reservation_only_confirmed
        CHECK (reservation_no IS NULL OR status = 'confirmed');

      -- 모의 결제 기록: 결제 확인 중인 좌석에 모의 결제를 누른 경우(in_progress)를 추가
      ALTER TABLE payment_attempts DROP CONSTRAINT IF EXISTS payment_attempts_outcome_check;
      ALTER TABLE payment_attempts ADD CONSTRAINT payment_attempts_outcome_check
        CHECK (outcome IN ('confirmed', 'payment_failed', 'already_confirmed', 'expired', 'not_held', 'in_progress'));

      -- 결제사 주문. 행사·신청자·좌석·금액은 서버가 DB에서 정해 저장한다(브라우저가 보낸 금액은 쓰지 않는다).
      --   created     주문만 만듦 (결제창으로 보냄)
      --   confirming  마감 전에 승인 처리를 시작함. 결과를 모르면 이 상태로 남고 좌석은 paying으로 보호된다
      --   paid        결제사 승인 확인 → 좌석 확정·예약번호 발급 (한 번만)
      --   rejected    최종 거절, 금액 불일치, 이미 다른 주문이 처리한 좌석 등
      --   expired     승인 요청이 마감 시각(정각 포함) 이후에 도착 → 결제사에 승인 요청하지 않음
      CREATE TABLE IF NOT EXISTS orders (
        order_id           text        PRIMARY KEY,
        meetup_id          integer     NOT NULL REFERENCES meetups(id),
        user_id            text        NOT NULL REFERENCES users(id),
        seat_no            integer     NOT NULL,
        amount_krw         integer     NOT NULL CHECK (amount_krw > 0),
        order_name         text        NOT NULL,
        status             text        NOT NULL CHECK (status IN ('created', 'confirming', 'paid', 'rejected', 'expired')),
        created_at         timestamptz NOT NULL,
        payment_key        text,
        confirm_started_at timestamptz,  -- 서버가 승인 요청을 받은 시각 (P1 판정 기준)
        finished_at        timestamptz,
        approved_at        timestamptz,  -- 결제사가 알려준 승인 시각
        failure_code       text,
        failure_message    text
      );
      CREATE INDEX IF NOT EXISTS orders_by_user ON orders (meetup_id, user_id, created_at);
      -- 한 사람·한 행사에서 승인 처리 중인 주문과 승인된 주문은 각각 최대 하나 (DB가 이중 결제를 거절)
      CREATE UNIQUE INDEX IF NOT EXISTS orders_one_confirming ON orders (meetup_id, user_id) WHERE status = 'confirming';
      CREATE UNIQUE INDEX IF NOT EXISTS orders_one_paid ON orders (meetup_id, user_id) WHERE status = 'paid';
    `);
  });
}

// BEGIN → fn → COMMIT 을 pool에서 빌린 "한 연결"로 처리하고, 끝나면 연결을 돌려준다.
export async function inTransaction<T>(
  db: Db,
  fn: (tx: Tx) => Promise<T>,
  begin = 'BEGIN',
): Promise<T> {
  const tx = await db.connect();
  let broken: Error | undefined;
  try {
    await tx.query(begin);
    const result = await fn(tx);
    await tx.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await tx.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = rollbackErr as Error; // 되돌리기도 실패한 연결은 다시 쓰지 않고 버린다.
    }
    throw err;
  } finally {
    tx.release(broken);
  }
}

// 여러 번 읽어도 같은 순간의 장부를 보도록, 읽기 전용 스냅샷 트랜잭션으로 묶는다.
export function inSnapshot<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return inTransaction(db, fn, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
}

// 행사 목록을 DB에 맞춘다. 몇 번을 실행해도 결과가 같다.
// - 없는 사용자·행사만 넣는다. 이미 있는 좌석·예약·결제 기록은 건드리지 않는다.
// - 여러 행사 구조 이전에 만든 행사(category가 빈 행)는 시안 내용으로 한 번 채운다. 정원과 좌석은 그대로.
// - 좌석이 하나도 없는 행사에만 처음 좌석(확정 + 빈자리)을 만든다.
export async function ensureCatalog(db: Db, now: number) {
  await inTransaction(db, async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('jazz_reservation.catalog'))`);

    for (const u of USERS) {
      await tx.query('INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [u.id, u.name]);
    }

    for (const e of CATALOG) {
      const info = [
        e.id, e.title, e.scheduleLabel, e.venue, e.description, e.category, e.posterText, e.theme,
        e.host, new Date(e.beginsAt), new Date(e.endsAt), e.feeKrw, JSON.stringify(e.program),
      ];
      const inserted = await tx.query(
        `INSERT INTO meetups (id, title, starts_at, venue, description, category, poster_text, theme,
                              host, begins_at, ends_at, fee_krw, program, capacity)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO NOTHING`,
        [...info, e.capacity],
      );
      if (inserted.rowCount === 0) {
        await tx.query(
          `UPDATE meetups
           SET title = $2, starts_at = $3, venue = $4, description = $5, category = $6, poster_text = $7,
               theme = $8, host = $9, begins_at = $10, ends_at = $11, fee_krw = $12, program = $13
           WHERE id = $1 AND category IS NULL`,
          info,
        );
      }

      const seats = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM seats WHERE meetup_id = $1', [e.id]);
      if (seats.rows[0]!.n === 0) await createInitialSeats(tx, e, now);
    }
  });
}

async function createInitialSeats(tx: Tx, e: EventDef, now: number) {
  for (const [i, userId] of e.initialConfirmed.entries()) {
    await tx.query(
      `INSERT INTO seats (meetup_id, seat_no, status, user_id, confirmed_at) VALUES ($1, $2, 'confirmed', $3, $4)`,
      [e.id, i + 1, userId, new Date(now)],
    );
  }
  for (let seatNo = e.initialConfirmed.length + 1; seatNo <= e.capacity; seatNo++) {
    await tx.query(`INSERT INTO seats (meetup_id, seat_no, status) VALUES ($1, $2, 'free')`, [e.id, seatNo]);
  }
}

// 데모 초기화: 선택한 행사 하나의 좌석·결제 기록·주문만 처음 상태로 되돌린다. 다른 행사는 그대로.
export async function resetDemo(db: Db, meetupId: number, now: number) {
  const e = findEvent(meetupId);
  if (!e) throw new Error(`데모 초기 상태가 정의되지 않은 행사: ${meetupId}`);
  await inTransaction(db, async (tx) => {
    await tx.query('DELETE FROM orders WHERE meetup_id = $1', [meetupId]);
    await tx.query('DELETE FROM payment_attempts WHERE meetup_id = $1', [meetupId]);
    await tx.query('DELETE FROM seats WHERE meetup_id = $1', [meetupId]);
    await tx.query('UPDATE meetups SET capacity = $2 WHERE id = $1', [meetupId, e.capacity]);
    await createInitialSeats(tx, e, now);
  });
}

export async function meetupExists(db: Queryable, meetupId: number): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM meetups WHERE id = $1', [meetupId]);
  return rowCount === 1;
}
