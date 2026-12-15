import { DatabaseSync } from 'node:sqlite';
import { type Db, type Queryable, ensureSchema, inTransaction } from './db.ts';

// SQLite 장부(1~2일차)를 PostgreSQL로 옮긴다.
// - SQLite 파일은 읽기 전용으로만 연다. (원본 보존)
// - 이미 있는 행은 건드리지 않는다(ON CONFLICT DO NOTHING). 그래서 여러 번 실행해도
//   중복되지 않고, 이관 뒤 앱에서 바뀐 예약을 SQLite 값으로 되돌리지도 않는다.
// - 옮긴 뒤 양쪽을 다시 읽어 한 칸씩 비교한다. 시각은 둘 다 밀리초 숫자로 맞춰 비교한다.

type User = { id: string; name: string };
type Meetup = { id: number; title: string; starts_at: string; venue: string; description: string; capacity: number };
type Seat = {
  meetup_id: number;
  seat_no: number;
  status: string;
  user_id: string | null;
  held_until: number | null; // 밀리초
  confirmed_at: number | null; // 밀리초
};
export type Snapshot = { users: User[]; meetups: Meetup[]; seats: Seat[] };

export type MigrationReport = {
  source: { users: number; meetups: number; seats: number };
  inserted: { users: number; meetups: number; seats: number };
  skipped: { users: number; meetups: number; seats: number }; // 이미 있어서 건너뛴 행
  differences: string[]; // 비어 있으면 SQLite와 PostgreSQL이 완전히 같다
};

export function readSqlite(path: string): Snapshot {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const plain = <T>(rows: unknown[]) => rows.map((r) => ({ ...(r as object) }) as T);
    return {
      users: plain<User>(db.prepare('SELECT id, name FROM users ORDER BY id').all()),
      meetups: plain<Meetup>(
        db.prepare('SELECT id, title, starts_at, venue, description, capacity FROM meetups ORDER BY id').all(),
      ),
      seats: plain<Seat>(
        db
          .prepare(
            `SELECT meetup_id, seat_no, status, user_id, held_until, confirmed_at
             FROM seats ORDER BY meetup_id, seat_no`,
          )
          .all(),
      ),
    };
  } finally {
    db.close();
  }
}

export async function readPostgres(db: Queryable): Promise<Snapshot> {
  const users = await db.query<User>('SELECT id, name FROM users ORDER BY id');
  const meetups = await db.query<Meetup>(
    'SELECT id, title, starts_at, venue, description, capacity FROM meetups ORDER BY id',
  );
  const seats = await db.query<Omit<Seat, 'held_until' | 'confirmed_at'> & { held_until: Date | null; confirmed_at: Date | null }>(
    `SELECT meetup_id, seat_no, status, user_id, held_until, confirmed_at
     FROM seats ORDER BY meetup_id, seat_no`,
  );
  return {
    users: users.rows,
    meetups: meetups.rows,
    seats: seats.rows.map((s) => ({
      ...s,
      held_until: s.held_until?.getTime() ?? null,
      confirmed_at: s.confirmed_at?.getTime() ?? null,
    })),
  };
}

const toDate = (ms: number | null) => (ms === null ? null : new Date(ms));

export async function migrateSqliteToPostgres(db: Db, sqlitePath: string): Promise<MigrationReport> {
  const source = readSqlite(sqlitePath);
  await ensureSchema(db);

  const inserted = await inTransaction(db, async (tx) => {
    // 이관을 동시에 두 번 돌려도 한 줄로 서게 한다.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('jazz_reservation.migrate'))`);
    const count = { users: 0, meetups: 0, seats: 0 };

    for (const u of source.users) {
      const r = await tx.query('INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [u.id, u.name]);
      count.users += r.rowCount ?? 0;
    }
    for (const m of source.meetups) {
      const r = await tx.query(
        `INSERT INTO meetups (id, title, starts_at, venue, description, capacity)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
        [m.id, m.title, m.starts_at, m.venue, m.description, m.capacity],
      );
      count.meetups += r.rowCount ?? 0;
    }
    for (const s of source.seats) {
      const r = await tx.query(
        `INSERT INTO seats (meetup_id, seat_no, status, user_id, held_until, confirmed_at)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
        [s.meetup_id, s.seat_no, s.status, s.user_id, toDate(s.held_until), toDate(s.confirmed_at)],
      );
      count.seats += r.rowCount ?? 0;
    }
    return count;
  });

  const target = await readPostgres(db);
  const sourceCount = { users: source.users.length, meetups: source.meetups.length, seats: source.seats.length };
  // 비교 범위: SQLite에 있던 행은 모두 같은 값으로 있어야 하고, SQLite에 있던 행사에는 좌석이 더 생기면 안 된다.
  // SQLite 이후에 추가된 행사(예: 컨퍼런스)와 그 좌석·사용자는 비교 대상이 아니다.
  const sourceMeetupIds = new Set(source.meetups.map((m) => m.id));

  return {
    source: sourceCount,
    inserted,
    skipped: {
      users: sourceCount.users - inserted.users,
      meetups: sourceCount.meetups - inserted.meetups,
      seats: sourceCount.seats - inserted.seats,
    },
    differences: [
      ...diffRows('users', source.users, target.users, (r) => r.id, () => false),
      ...diffRows('meetups', source.meetups, target.meetups, (r) => String(r.id), () => false),
      ...diffRows('seats', source.seats, target.seats, (r) => `${r.meetup_id}-${r.seat_no}`, (r) =>
        sourceMeetupIds.has(r.meetup_id),
      ),
    ],
  };
}

function diffRows<T extends object>(
  table: string,
  source: T[],
  target: T[],
  key: (row: T) => string,
  extraMatters: (row: T) => boolean, // PostgreSQL에만 있는 행을 '차이'로 볼지
): string[] {
  const out: string[] = [];
  const targetByKey = new Map(target.map((r) => [key(r), r]));
  const sourceKeys = new Set(source.map(key));

  for (const row of source) {
    const other = targetByKey.get(key(row));
    if (!other) {
      out.push(`${table}[${key(row)}]: PostgreSQL에 없음`);
      continue;
    }
    for (const [col, value] of Object.entries(row)) {
      const otherValue = (other as Record<string, unknown>)[col];
      if (value !== otherValue) {
        out.push(`${table}[${key(row)}].${col}: SQLite=${JSON.stringify(value)} / PostgreSQL=${JSON.stringify(otherValue)}`);
      }
    }
  }
  for (const row of target) {
    if (!sourceKeys.has(key(row)) && extraMatters(row)) {
      out.push(`${table}[${key(row)}]: SQLite에는 없고 PostgreSQL에만 있음`);
    }
  }
  return out;
}
