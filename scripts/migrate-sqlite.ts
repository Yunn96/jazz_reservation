// 사용법: npm run db:migrate
// SQLite 장부(data/jazz.db)의 사용자·모임·좌석·마감 시각을 개발용 PostgreSQL로 옮기고, 양쪽이 같은지 확인한다.
// 여러 번 실행해도 안전하다: 이미 있는 행은 건너뛰고, 이관 뒤 바뀐 예약은 되돌리지 않는다.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DATABASE_URL, SQLITE_PATH } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { migrateSqliteToPostgres } from '../src/migrate-sqlite.ts';

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const where = (url: string) => {
  const u = new URL(url);
  return `${u.hostname}:${u.port || 5432}${u.pathname}`; // 비밀번호는 출력하지 않는다
};

const before = sha256(SQLITE_PATH);
const db = openDb({ connectionString: DATABASE_URL });

try {
  const r = await migrateSqliteToPostgres(db, SQLITE_PATH);
  const after = sha256(SQLITE_PATH);

  console.log(`원본  SQLite     : ${SQLITE_PATH}`);
  console.log(`대상  PostgreSQL : ${where(DATABASE_URL)}`);
  console.log('');
  console.log('표        원본 행  새로 넣음  이미 있어 건너뜀');
  for (const table of ['users', 'meetups', 'seats'] as const) {
    console.log(
      `${table.padEnd(8)}  ${String(r.source[table]).padStart(6)}  ${String(r.inserted[table]).padStart(8)}  ${String(r.skipped[table]).padStart(14)}`,
    );
  }
  console.log('');
  console.log(`SQLite 파일 보존: ${before === after ? '변경 없음' : '변경됨!'} (sha256 ${after.slice(0, 12)}…)`);

  if (r.differences.length === 0) {
    console.log('이관 전후 비교: SQLite와 PostgreSQL의 모든 행·칸이 일치합니다.');
  } else {
    console.log(`이관 전후 비교: 다른 곳 ${r.differences.length}개`);
    for (const d of r.differences) console.log(`  - ${d}`);
    console.log('  (이관 뒤 앱에서 예약이 바뀐 경우라면 정상입니다. PostgreSQL 쪽 값은 덮어쓰지 않았습니다.)');
    process.exitCode = 1;
  }
  if (before !== after) process.exitCode = 1;
} finally {
  await db.end();
}
