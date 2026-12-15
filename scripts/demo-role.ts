// 로컬 시연 전용. 웹에서 관리자로 가입하거나 본인의 권한을 변경할 수 없다.
import { DATABASE_URL, DEMO_SCHEMA } from '../src/config.ts';
import { assertSchema, inTransaction, openDb } from '../src/db.ts';

const [loginId, role] = process.argv.slice(2);
if (process.env.NODE_ENV === 'production' || !loginId || !['admin', 'member'].includes(role)) {
  throw new Error('시연 환경에서 npm run demo:role -- 가입아이디 admin 또는 member 로 실행해 주세요.');
}
const db = openDb({ connectionString: DATABASE_URL, schema: DEMO_SCHEMA });
try {
  await assertSchema(db, DEMO_SCHEMA);
  await inTransaction(db, async tx => {
    const result = await tx.query<{ user_id: string }>(
      'UPDATE accounts SET role = $1 WHERE login_id = $2 RETURNING user_id', [role, loginId.toLowerCase()],
    );
    const account = result.rows[0];
    if (!account) throw new Error('시연 모드에 가입된 아이디인지 확인해 주세요.');
    await tx.query('DELETE FROM auth_sessions WHERE user_id = $1', [account.user_id]);
  });
  console.log(`시연 계정 ${loginId}의 권한이 ${role}로 바뀌었습니다. 다시 로그인해 주세요.`);
} finally {
  await db.end();
}
