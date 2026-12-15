import { fileURLToPath } from 'node:url';

// 접속 주소는 환경 변수로 바꿀 수 있다. 기본값은 compose.yaml로 띄운 로컬 개발용 PostgreSQL.
// (배포할 때는 DATABASE_URL만 관리형 DB 주소로 바꾸면 된다.)
export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://jazz:jazz@127.0.0.1:5432/jazz';

// 자동 테스트 전용 DB. 개발용 예약 데이터(jazz)를 절대 건드리지 않도록 DB 자체를 나눈다.
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://jazz:jazz@127.0.0.1:5432/jazz_test';

// 시연 모드: `npm run demo`로 켠다. 모의 결제 버튼과 확보 시간 30초 전환은 이 모드에서만 쓸 수 있다.
export const DEMO_SCHEMA = 'jazz_demo';
export const DEMO_MODE = process.env.DEMO_MODE === '1';

// 이관할 SQLite 파일 (1~2일차에 쓰던 장부)
export const SQLITE_PATH = process.env.SQLITE_PATH ?? fileURLToPath(new URL('../data/jazz.db', import.meta.url));
