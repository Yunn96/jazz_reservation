import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { TEST_DATABASE_URL } from '../src/config.ts';
import { JAZZ_ID } from '../src/catalog.ts';
import { ensureCatalog, resetDemo } from '../src/db.ts';
import { at, createTestSchema, startTestServer, testSessions } from './helpers.ts';

test('B1: 서버 1개에 두 사람의 신청이 겹쳐 들어와도 한 명만 확보한다', async (t) => {
  const s = await startTestServer(at('19:00:00'));
  t.after(s.close);

  // 두 요청을 기다리지 않고 동시에 보낸다.
  // PostgreSQL 버전에서는 서버 1개 안에서도 두 신청이 서로 다른 DB 연결로 동시에 진행된다.
  const results = await Promise.all([s.apply('jisu'), s.apply('minho')]);

  assert.deepEqual(results.map((r) => r.outcome).sort(), ['held', 'sold_out']);
  assert.deepEqual((await s.state('jisu')).seats, { confirmed: 4, held: 1, remaining: 0 });
});

// ── 서버 2개 버전 ──────────────────────────────────────────────
// 서로 다른 프로세스 두 개가 각자 독립된 DB 연결로 같은 마지막 자리를 동시에 노린다.
// 배포 뒤 서버를 여러 대 띄웠을 때와 같은 모습이다. DB의 행 잠금(FOR UPDATE SKIP LOCKED)과
// "비어 있을 때만 바꾸는" UPDATE가 한 명만 성공하게 막아 주는지 확인한다.

const SERVER_ENTRY = fileURLToPath(new URL('../src/server.ts', import.meta.url));

async function startServerProcess(schema: string) {
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', 'tsx', SERVER_ENTRY],
    {
      env: { ...process.env, PORT: '0', DEMO_MODE: '0', DATABASE_URL: TEST_DATABASE_URL, DB_SCHEMA: schema },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );

  const base = await new Promise<string>((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const m = out.match(/http:\/\/localhost:(\d+)/);
      if (m) resolve(`http://127.0.0.1:${m[1]}`);
    });
    child.once('exit', (code) => reject(new Error(`서버 프로세스가 시작 중에 종료됨 (code ${code})`)));
  });

  return {
    base,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill();
      await once(child, 'exit');
    },
  };
}

async function post(base: string, path: string, cookie: string) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });
  return res.json();
}

test('B1: 서버 2개가 독립된 연결로 같은 마지막 자리를 동시에 신청해도 매번 한 명만 확보한다', async (t) => {
  const pgt = await createTestSchema();
  await ensureCatalog(pgt.db, Date.now());
  const cookie = await testSessions(pgt.db, Date.now(), false);
  const jazz = `/api/meetups/${JAZZ_ID}`;

  const [serverA, serverB] = await Promise.all([startServerProcess(pgt.schema), startServerProcess(pgt.schema)]);
  t.after(async () => {
    await Promise.all([serverA.stop(), serverB.stop()]);
    await pgt.drop();
  });

  const ROUNDS = 20;
  const wins = { jisu: 0, minho: 0 };

  for (let round = 1; round <= ROUNDS; round++) {
    // 테스트 전용 스키마에서만 초기화한다. 일반 서버의 초기화 API는 닫혀 있다.
    await resetDemo(pgt.db, JAZZ_ID, Date.now());

    // 지수는 서버 A로, 민호는 서버 B로 재즈의 마지막 자리에 동시에 신청한다.
    const [jisu, minho] = await Promise.all([
      post(serverA.base, `${jazz}/apply`, cookie('jisu')),
      post(serverB.base, `${jazz}/apply`, cookie('minho')),
    ]);

    assert.deepEqual([jisu.outcome, minho.outcome].sort(), ['held', 'sold_out'], `${round}번째 시도`);
    if (jisu.outcome === 'held') wins.jisu++;
    else wins.minho++;

    const view = await fetch(`${serverB.base}${jazz}`, { headers: { cookie: cookie('jisu') } }).then((r) => r.json());
    assert.deepEqual(view.seats, { confirmed: 4, held: 1, remaining: 0 }, `${round}번째 시도`);
  }

  t.diagnostic(`${ROUNDS}번 모두 정확히 한 명만 확보 (지수 ${wins.jisu}번, 민호 ${wins.minho}번)`);
});
