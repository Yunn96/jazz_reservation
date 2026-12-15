import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { DATABASE_URL, TEST_DATABASE_URL } from '../src/config.ts';
import { JAZZ_ID } from '../src/catalog.ts';
import { type Db, ensureCatalog, ensureSchema, openDb } from '../src/db.ts';
import { type AppOptions, createApp } from '../src/app.ts';

// 시나리오 날짜의 한국 시각 → 밀리초. 예: at('19:00:00')
export function at(hms: string): number {
  return new Date(`2026-12-18T${hms}+09:00`).getTime();
}

// 실제 10분을 기다리지 않도록, 테스트가 시각을 직접 정하는 가짜 시계.
export function fakeClock(start: number) {
  let current = start;
  return {
    now: () => current,
    set: (t: number) => {
      current = t;
    },
  };
}

// ── 테스트 격리 ───────────────────────────────────────────────
// 1) 테스트는 개발용 DB(jazz)가 아니라 테스트 전용 DB(jazz_test)에만 접속한다.
// 2) 그 안에서도 테스트마다 새 스키마(t_무작위)를 만들어 쓰고 끝나면 지운다.
//    테스트 파일들이 동시에 돌아도 서로의 자리를 건드리지 않는다.
function assertTestDatabase() {
  const name = (url: string) => {
    const u = new URL(url);
    return `${u.hostname}:${u.port || 5432}${u.pathname}`;
  };
  if (!new URL(TEST_DATABASE_URL).pathname.endsWith('_test') || name(TEST_DATABASE_URL) === name(DATABASE_URL)) {
    throw new Error(`테스트는 이름이 _test로 끝나는 별도 DB에서만 실행합니다: ${name(TEST_DATABASE_URL)}`);
  }
}

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: TEST_DATABASE_URL });
  try {
    await c.connect();
  } catch (err) {
    throw new Error('테스트용 PostgreSQL(jazz_test)에 연결하지 못했어요. `npm run db:up`을 먼저 실행해 주세요.', {
      cause: err,
    });
  }
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

// setup: false면 빈 스키마만 만든다. (예전 구조의 표를 직접 만들어 보는 테스트용)
export async function createTestSchema({ setup = true }: { setup?: boolean } = {}) {
  assertTestDatabase();
  const schema = `t_${randomBytes(6).toString('hex')}`;
  await admin((c) => c.query(`CREATE SCHEMA ${schema}`));
  const db = openDb({ connectionString: TEST_DATABASE_URL, schema });
  if (setup) await ensureSchema(db);

  return {
    schema,
    db,
    drop: async () => {
      await db.end();
      await admin((c) => c.query(`DROP SCHEMA ${schema} CASCADE`));
    },
  };
}

// 예약 테스트 전용 계정 두 개에 세션을 미리 발급한다. 실제 가입·로그인은 auth.test.ts에서 검증한다.
export async function testSessions(db: Db, now: number, demo: boolean) {
  const cookies = new Map<string, string>();
  for (const user of ['jisu', 'minho']) {
    await db.query(
      `INSERT INTO accounts (user_id, login_id, password_salt, password_hash, role)
       VALUES ($1, $1, $2, $3, $4)`,
      [user, randomBytes(16).toString('hex'), randomBytes(64).toString('hex'), demo && user === 'jisu' ? 'admin' : 'member'],
    );
    const token = randomBytes(32).toString('hex');
    await db.query('INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
      [user, createHash('sha256').update(token).digest('hex'), new Date(now + 12 * 3600_000)]);
    cookies.set(user, `${demo ? 'jazz_demo_session' : 'jazz_session'}=${token}`);
  }
  return (user: string) => cookies.get(user) ?? '';
}

// 테스트마다 새 스키마와 실제 HTTP 서버를 띄운다.
// 시작 상태: 재즈(1번) 확정 4 / 잔여 1, 컨퍼런스(2번) 확정 2 / 잔여 3.
// state·apply·pay는 행사 번호를 주지 않으면 재즈(1번)에 보낸다. (1~3일차 시나리오가 재즈 기준이라서)
// demo: 모의 결제는 테스트와 시연에서만 쓰므로 기본은 시연 모드. 방문자 모드를 확인할 때만 false.
// toss: 결제사 테스트용 가짜 서버에 연결한 결제 모듈 (test/fake-toss.ts)
export async function startTestServer(
  startAt: number,
  { demo = true, toss = null }: { demo?: boolean; toss?: AppOptions['toss'] } = {},
) {
  const t = await createTestSchema();
  await ensureCatalog(t.db, startAt);
  const cookie = await testSessions(t.db, startAt, demo);
  const clock = fakeClock(startAt);
  const app = createApp({ db: t.db, clock: clock.now, demo, toss });

  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (error?: Error) => error ? reject(error) : resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string, user = 'jisu') => fetch(base + path, { headers: { cookie: cookie(user) } });
  const postRaw = (path: string, body: unknown, user: string) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookie(user) },
      body: JSON.stringify(body),
    });
  const post = (path: string, body: unknown, user: string) => postRaw(path, body, user).then((r) => r.json());
  const postWithStatus = async (path: string, body: unknown, user = 'jisu') => {
    const r = await postRaw(path, body, user);
    return { status: r.status, body: await r.json() };
  };

  return {
    clock,
    db: t.db,
    base,
    get,
    cookie,
    list: (user: string) => get('/api/meetups', user).then((r) => r.json()),
    state: (user: string, meetupId: number = JAZZ_ID) =>
      get(`/api/meetups/${meetupId}`, user).then((r) => r.json()),
    apply: (user: string, meetupId: number = JAZZ_ID) => post(`/api/meetups/${meetupId}/apply`, {}, user),
    pay: (user: string, result: 'success' | 'fail' | string, meetupId: number = JAZZ_ID) =>
      post(`/api/meetups/${meetupId}/pay`, { result }, user),
    postWithStatus,
    createOrder: (user: string, body: Record<string, unknown> = {}, meetupId: number = JAZZ_ID) =>
      post(`/api/meetups/${meetupId}/orders`, body, user),
    confirm: (orderId: string, paymentKey: string, amount: number, user = 'jisu') =>
      postWithStatus('/api/payments/confirm', { orderId, paymentKey, amount }, user),
    check: (orderId: string, user = 'jisu') => postWithStatus(`/api/payments/${orderId}/check`, {}, user),
    holdTime: (seconds: number) => postWithStatus('/api/demo/hold-time', { seconds }),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await t.drop();
    },
  };
}
