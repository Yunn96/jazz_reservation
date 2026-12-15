import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { type Db, type Tx, inTransaction } from './db.ts';

type Member = { id: string; name: string; role: 'member' | 'admin' };
type Account = Member & { password_hash: string; password_salt: string };

declare global {
  namespace Express {
    interface Locals {
      receivedAt: number;
      member: Member;
    }
  }
}

const SESSION_MS = 12 * 60 * 60 * 1000;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

function passwordHash(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 ** 2 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

// 한 서버에서 짧은 시간에 들어오는 인증 요청과 동시에 실행할 해시 계산 수를 제한한다.
function authLimit(): RequestHandler {
  const clients = new Map<string, { until: number; count: number }>();
  let busy = 0;
  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip ?? 'local';
    for (const [key, info] of clients) if (info.until <= now) clients.delete(key);
    const client = clients.get(ip) ?? { until: now + 60_000, count: 0 };
    if (client.count >= 15 || busy >= 4 || (!clients.has(ip) && clients.size >= 4096)) {
      res.status(429).json({ error: 'try_later' });
      return;
    }
    clients.set(ip, client);
    client.count++;
    busy++;
    res.once('close', () => { busy--; });
    next();
  };
}

export function createAuth(db: Db, clock: () => number, demo: boolean) {
  const router = Router();
  const limit = authLimit();
  const cookieName = demo ? 'jazz_demo_session' : 'jazz_session';
  const cookieOptions = (req: Request) => ({
    httpOnly: true, sameSite: 'lax' as const, path: '/',
    secure: req.secure || process.env.NODE_ENV === 'production' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(req.hostname),
  });

  function sessionHash(req: Request) {
    const pair = req.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith(cookieName + '='));
    const token = pair?.slice(cookieName.length + 1);
    return token && /^[a-f0-9]{64}$/.test(token) ? digest(token) : null;
  }

  async function currentMember(req: Request): Promise<Member | null> {
    const hash = sessionHash(req);
    if (!hash) return null;
    const result = await db.query<Member>(
      `SELECT u.id, u.name, a.role FROM auth_sessions s
       JOIN accounts a ON a.user_id = s.user_id JOIN users u ON u.id = a.user_id
       WHERE s.token_hash = $1 AND s.expires_at > $2`, [hash, new Date(clock())],
    );
    return result.rows[0] ?? null;
  }

  // 가입·로그인할 때마다 새 쿠키를 발급하고, DB에는 쿠키 원문을 남기지 않는다.
  async function issue(tx: Tx, req: Request, userId: string) {
    const token = randomBytes(32).toString('hex');
    const now = clock();
    await tx.query('DELETE FROM auth_sessions WHERE token_hash = $1 OR expires_at <= $2', [sessionHash(req), new Date(now)]);
    await tx.query('INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [digest(token), userId, new Date(now + SESSION_MS)]);
    return token;
  }

  function signedIn(req: Request, res: Response, token: string, user: Member) {
    res.cookie(cookieName, token, { ...cookieOptions(req), maxAge: SESSION_MS });
    res.json({ user: { id: user.id, name: user.name, role: user.role } });
  }

  router.get('/session', async (req, res) => {
    res.json({ demo, user: await currentMember(req) });
  });

  router.post('/register', limit, async (req, res) => {
    const { loginId, password, name } = req.body ?? {};
    if (typeof loginId !== 'string' || !/^[a-zA-Z0-9_]{4,24}$/.test(loginId) ||
        typeof name !== 'string' || !name.trim() || name.trim().length > 24 || /\p{Cc}/u.test(name) ||
        typeof password !== 'string' || [...password].length < 15 || password.length > 128 || !password.trim()) {
      res.status(400).json({ error: 'invalid_registration' });
      return;
    }
    const user: Member = { id: randomUUID(), name: name.trim(), role: 'member' };
    const salt = randomBytes(16).toString('hex');
    const hash = await passwordHash(password, salt);
    try {
      const token = await inTransaction(db, async (tx) => {
        await tx.query('INSERT INTO users (id, name) VALUES ($1, $2)', [user.id, user.name]);
        await tx.query(
          `INSERT INTO accounts (user_id, login_id, password_salt, password_hash)
           VALUES ($1, $2, $3, $4)`, [user.id, loginId.toLowerCase(), salt, hash.toString('hex')],
        );
        return issue(tx, req, user.id);
      });
      signedIn(req, res.status(201), token, user);
    } catch (error) {
      if ((error as { code?: string }).code !== '23505') throw error;
      res.status(409).json({ error: 'login_id_taken' });
    }
  });

  router.post('/login', limit, async (req, res) => {
    const { loginId, password } = req.body ?? {};
    if (typeof loginId !== 'string' || !/^[a-zA-Z0-9_]{4,24}$/.test(loginId) ||
        typeof password !== 'string' || !password || password.length > 128) {
      res.status(401).json({ error: 'invalid_credentials' });
      return;
    }
    const { rows } = await db.query<Account>(
      `SELECT u.id, u.name, a.role, a.password_salt, a.password_hash
       FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.login_id = $1`, [loginId.toLowerCase()],
    );
    const account = rows[0];
    // 없는 아이디도 같은 해시 계산을 거치고 같은 오류로 응답한다.
    const actual = await passwordHash(password, account?.password_salt ?? '0'.repeat(32));
    if (!account || !timingSafeEqual(actual, Buffer.from(account.password_hash, 'hex'))) {
      res.status(401).json({ error: 'invalid_credentials' });
      return;
    }
    const token = await inTransaction(db, tx => issue(tx, req, account.id));
    signedIn(req, res, token, account);
  });

  router.post('/logout', async (req, res) => {
    const hash = sessionHash(req);
    if (hash) await db.query('DELETE FROM auth_sessions WHERE token_hash = $1', [hash]);
    res.clearCookie(cookieName, cookieOptions(req)).json({ ok: true });
  });

  const requireMember: RequestHandler = async (req, res, next) => {
    const user = await currentMember(req);
    if (!user) {
      res.status(401).json({ error: 'login_required' });
      return;
    }
    res.locals.member = user;
    next();
  };

  return { router, requireMember };
}

export const requireAdmin: RequestHandler = (_req, res, next) => {
  if (res.locals.member.role !== 'admin') {
    res.status(403).json({ error: 'admin_required' });
    return;
  }
  next();
};
