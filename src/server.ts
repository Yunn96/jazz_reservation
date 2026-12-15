import type { AddressInfo } from 'node:net';
import { DATABASE_URL, DEMO_MODE, DEMO_SCHEMA } from './config.ts';
import { assertSchema, ensureCatalog, ensureSchema, openDb } from './db.ts';
import { tossGateway, tossSettingsFrom } from './payments.ts';
import { createApp } from './app.ts';

const PORT = Number(process.env.PORT ?? 3000);
// 127.0.0.1 = "이 컴퓨터 자신". 같은 와이파이의 다른 기기에서는 접속할 수 없다.
const HOST = '127.0.0.1';

// 시연 계정·주문·좌석은 별도 스키마에 둔다. 일반 모드의 DB_SCHEMA는 테스트 전용이다.
if (DEMO_MODE && process.env.NODE_ENV === 'production') throw new Error('배포 환경에서는 시연 모드를 사용할 수 없어요.');
if (!DEMO_MODE && process.env.DB_SCHEMA === DEMO_SCHEMA) throw new Error('시연 전용 스키마입니다.');
const db = openDb({ connectionString: DATABASE_URL, schema: DEMO_MODE ? DEMO_SCHEMA : process.env.DB_SCHEMA || undefined });

try {
  if (DEMO_MODE) {
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${DEMO_SCHEMA}`);
    await assertSchema(db, DEMO_SCHEMA);
  }
  await ensureSchema(db);
  // 없는 행사·사용자만 넣는다. 이미 있는 좌석·예약·결제 기록은 그대로 둔다.
  await ensureCatalog(db, Date.now());
} catch (err) {
  console.error('PostgreSQL에 연결하지 못했어요. `npm run db:up`으로 DB를 먼저 띄웠는지 확인해 주세요.');
  console.error(err);
  process.exit(1);
}

// 토스페이먼츠 테스트 키는 프로젝트 맨 위 .env에서 읽는다 (npm start가 --env-file-if-exists=.env로 넘겨줌).
const tossSettings = tossSettingsFrom(process.env);
const toss = tossSettings.ready
  ? {
      clientKey: tossSettings.clientKey,
      gateway: tossGateway({
        secretKey: tossSettings.secretKey,
        // 점검용: 테스트 환경에서 결제사 에러를 재현할 때만 (예: TOSS_TEST_CODE=REJECT_CARD_PAYMENT)
        testCode: process.env.TOSS_TEST_CODE || undefined,
      }),
    }
  : null;

const app = createApp({
  db,
  clock: () => Date.now(),
  demo: DEMO_MODE,
  toss,
  tossOffReason: tossSettings.ready ? undefined : tossSettings.reason,
});

const server = app.listen(PORT, HOST, () => {
  // PORT=0이면 운영체제가 빈 포트를 골라 주므로, 실제로 열린 포트를 출력한다. (B1 테스트가 이 줄을 읽는다)
  const { port } = server.address() as AddressInfo;
  console.log('재즈 모임 예약 서버가 실행 중입니다. (PostgreSQL)');
  console.log(`  모임 목록: http://localhost:${port}/`);
  console.log(`  회원가입: http://localhost:${port}/register`);
  console.log(`  결제: ${toss ? '토스페이먼츠 테스트 결제창 사용' : `결제창 꺼짐 — ${tossSettings.ready ? '' : tossSettings.reason}`}`);
  if (process.env.TOSS_TEST_CODE) console.log(`  점검용 결제사 에러 재현: ${process.env.TOSS_TEST_CODE}`);
  console.log(`  시연 모드: ${DEMO_MODE ? '켜짐 (모의 결제 버튼, 확보 시간 30초 전환)' : '꺼짐'}`);
});
