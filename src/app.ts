import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import { fileURLToPath } from 'node:url';
import { createAuth, requireAdmin } from './auth.ts';
import { type Db, meetupExists, resetDemo } from './db.ts';
import { type ConfirmResult, checkOrder, confirmOrder, createOrder, readResult } from './orders.ts';
import type { PaymentGateway } from './payments.ts';
import { HOLD_MS, applyForSeat, getView, listMeetups, payForSeat } from './reservation.ts';

// 현재 시각을 돌려주는 함수. 실제 서버는 Date.now를 쓰고,
// 테스트는 원하는 시각(19:00, 19:09:59 …)을 돌려주는 가짜 시계를 넣는다.
export type Clock = () => number;

export type AppOptions = {
  db: Db;
  clock: Clock;
  // 시연 모드: 모의 결제 성공·실패 버튼과 확보 시간 30초 전환을 쓸 수 있다. 평소(방문자)에는 꺼져 있다.
  demo?: boolean;
  // 결제사 테스트 결제창. 키가 없으면 null이고 결제하기 버튼 대신 안내가 보인다.
  toss?: { clientKey: string; gateway: PaymentGateway } | null;
  tossOffReason?: string;
};

// 시연 모드에서 고를 수 있는 확보 시간 (초)
const DEMO_HOLD_CHOICES = [30, HOLD_MS / 1000];

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const PAGE = fileURLToPath(new URL('../public/index.html', import.meta.url));

// 공개 API와 인증 API만 세션 확인 전에 등록한다. 이후 모든 API는 세션에서 본인을 확인한다.
export function createApp({ db, clock, demo = false, toss = null, tossOffReason }: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set('Referrer-Policy', 'strict-origin');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(express.static(PUBLIC_DIR));
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST') {
      const origin = req.get('origin');
      const protocol = process.env.NODE_ENV === 'production' ? 'https' : req.protocol;
      if ((origin && origin !== `${protocol}://${req.get('host')}`) || req.get('sec-fetch-site') === 'cross-site') {
        res.status(403).json({ error: 'origin_denied' });
        return;
      }
      if (!req.is('application/json')) {
        res.status(415).json({ error: 'json_required' });
        return;
      }
    }
    next();
  }, express.json({ limit: '8kb' }), (_req, res, next) => {
    res.locals.receivedAt = clock();
    next();
  });
  const auth = createAuth(db, clock, demo);
  app.use('/api/auth', auth.router);

  let holdMs = HOLD_MS; // 시연 모드에서만 바뀐다

  // 화면이 알아야 하는 서버 설정. 클라이언트 키는 브라우저용 공개 키라 내려보내도 된다(시크릿 키는 절대 보내지 않음).
  const settings = () => ({
    demo,
    holdSeconds: holdMs / 1000,
    toss: toss ? { ready: true, clientKey: toss.clientKey } : { ready: false, reason: tossOffReason ?? '결제 설정이 없어요' },
  });

  // 화면 주소 (화면설계서 번호). 모두 같은 HTML을 보내고, 화면 코드가 주소를 보고 그릴 화면을 고른다.
  //   01 /                         모임 목록
  //   02 /meetups/:id              행사 상세
  //   03 /meetups/:id/checkout     좌석 확보 · 결제 대기 → 04 결제사 테스트 결제창(외부)
  //      /payments/success · fail  결제창에서 돌아오는 곳 → 승인 요청 후 /orders/:orderId 로
  //   05·07·08 /orders/:orderId    승인 확인 중 · 거절 후 재시도 · 기한 종료 (주문 상태에 따라)
  //   06 /meetups/:id/reservation  예약 확정 (예약번호)
  //   08 /meetups/:id/expired      결제 없이 확보 기한이 끝남
  //   09 /meetups/:id/sold-out     잔여석 없음
  //   10 /me                       내 예약 (시안의 ‘내 예약’ 메뉴)
  const SCREEN_PATHS = [
    '/meetups/:id',
    '/meetups/:id/checkout',
    '/meetups/:id/reservation',
    '/meetups/:id/expired',
    '/meetups/:id/sold-out',
    '/orders/:orderId',
    '/me',
    '/login',
    '/register',
    '/payments/success',
    '/payments/fail',
  ];
  for (const path of SCREEN_PATHS) {
    app.get(path, (_req, res) => res.sendFile(PAGE));
  }

  // 주소의 행사 번호를 확인한다. 숫자가 아니거나 없는 행사면 404를 보내고 null.
  const selectedMeetup = async (req: Request, res: Response): Promise<number | null> => {
    const raw = String(req.params.id);
    const id = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(id) || !(await meetupExists(db, id))) {
      res.status(404).json({ error: 'unknown_meetup' });
      return null;
    }
    return id;
  };

  app.get('/api/public/meetups', async (_req, res) => {
    res.json(await listMeetups(db, null, clock()));
  });
  app.get('/api/public/meetups/:id', async (req, res) => {
    const id = await selectedMeetup(req, res);
    if (id !== null) res.json(await getView(db, id, null, clock()));
  });

  // 일반 모드에서는 관리자에게도 시연 도구를 열지 않는다.
  if (!demo) {
    app.post(['/api/meetups/:id/demo/reset', '/api/demo/hold-time'], (_req, res) => {
      res.status(404).json({ error: 'demo_mode_off' });
    });
    app.post('/api/meetups/:id/pay', (_req, res) => {
      res.status(404).json({ error: 'mock_payments_disabled' });
    });
  }
  app.use('/api', auth.requireMember);

  const viewFor = async (meetupId: number, userId: string, now: number) => ({
    ...(await getView(db, meetupId, userId, now)),
    settings: settings(),
  });

  app.get('/api/meetups', async (req, res) => {
    const userId = res.locals.member.id;
    res.json({ ...(await listMeetups(db, userId, clock())), settings: settings() });
  });

  app.get('/api/meetups/:id', async (req, res) => {
    const meetupId = await selectedMeetup(req, res);
    if (meetupId === null) return;
    const userId = res.locals.member.id;
    res.json(await viewFor(meetupId, userId, clock()));
  });

  app.post('/api/meetups/:id/apply', async (req, res) => {
    const meetupId = await selectedMeetup(req, res);
    if (meetupId === null) return;
    const userId = res.locals.member.id;
    const now = clock();
    const outcome = await applyForSeat(db, meetupId, userId, now, holdMs);
    res.json({ outcome, view: await viewFor(meetupId, userId, now) });
  });

  // ── 결제사 테스트 결제창 ─────────────────────────────────────
  app.post('/api/meetups/:id/orders', async (req, res) => {
    const meetupId = await selectedMeetup(req, res);
    if (meetupId === null) return;
    const userId = res.locals.member.id;
    if (!toss) {
      res.status(503).json({ error: 'payments_not_configured', reason: settings().toss });
      return;
    }
    const now = clock();
    // 요청 본문의 금액·주문명은 읽지 않는다. 서버가 선택한 행사·신청자·참가비로 주문을 저장한다.
    const result = await createOrder(db, meetupId, userId, now);
    res.json({ ...result, clientKey: toss.clientKey, view: await viewFor(meetupId, userId, now) });
  });

  const sendConfirmResult = async (res: Response, result: ConfirmResult) => {
    if (result.outcome === 'unknown_order' || !result.order) {
      res.status(404).json({ outcome: 'unknown_order' });
      return;
    }
    res.json({ ...result, view: await viewFor(result.order.meetupId, res.locals.member.id, clock()) });
  };

  app.post('/api/payments/confirm', async (req, res) => {
    if (!toss) {
      res.status(503).json({ error: 'payments_not_configured' });
      return;
    }
    const { orderId, paymentKey, amount } = req.body ?? {};
    if (typeof orderId !== 'string' || typeof paymentKey !== 'string' || !paymentKey || !Number.isInteger(amount)) {
      res.status(400).json({ error: 'invalid_confirm_request' });
      return;
    }
    await sendConfirmResult(res, await confirmOrder(
      db, toss.gateway, res.locals.member.id, { orderId, paymentKey, amount }, clock, res.locals.receivedAt,
    ));
  });

  // 주문 결과를 DB에서 읽기만 한다. 결제사에는 묻지 않으므로 화면이 몇 번을 불러도 결제사 요청이 늘지 않는다.
  app.get('/api/orders/:orderId', async (req, res) => {
    await sendConfirmResult(res, await readResult(db, String(req.params.orderId), res.locals.member.id));
  });

  app.post('/api/payments/:orderId/check', async (req, res) => {
    if (!toss) {
      res.status(503).json({ error: 'payments_not_configured' });
      return;
    }
    await sendConfirmResult(res, await checkOrder(db, toss.gateway, String(req.params.orderId), res.locals.member.id, clock));
  });

  // ── 시연 모드에서만 ─────────────────────────────────────────
  // 방문자의 결제 성공은 결제사 승인 결과로만 정한다. 모의 결제는 테스트와 시연에서만 쓴다.
  app.post('/api/meetups/:id/pay', async (req, res) => {
    const meetupId = await selectedMeetup(req, res);
    if (meetupId === null) return;
    const userId = res.locals.member.id;
    const result = req.body?.result;
    if (result !== 'success' && result !== 'fail') {
      res.status(400).json({ error: 'invalid_result' });
      return;
    }
    const now = res.locals.receivedAt; // 서버가 요청을 받은 시각으로 마감을 판정한다. (R9)
    const outcome = await payForSeat(db, meetupId, userId, result, now);
    res.json({ outcome, view: await viewFor(meetupId, userId, now) });
  });

  // 확보 시간 바꾸기: 시연 모드에서만, 30초 또는 10분 중 하나. 이미 확보한 자리의 마감은 바뀌지 않는다(R2).
  app.post('/api/demo/hold-time', requireAdmin, (req, res) => {
    const seconds = req.body?.seconds;
    if (!DEMO_HOLD_CHOICES.includes(seconds)) {
      res.status(400).json({ error: 'invalid_hold_time', choices: DEMO_HOLD_CHOICES });
      return;
    }
    holdMs = seconds * 1000;
    res.json({ settings: settings() });
  });

  // 개발·시연용: 이 행사의 좌석·결제 기록·주문만 처음 상태로 되돌린다.
  app.post('/api/meetups/:id/demo/reset', requireAdmin, async (req, res) => {
    const meetupId = await selectedMeetup(req, res);
    if (meetupId === null) return;
    await resetDemo(db, meetupId, clock());
    res.json({ ok: true });
  });

  // Express 기본 오류 페이지는 개발 중 요청 정보가 섞일 수 있어 API 오류는 짧게 돌려준다.
  const apiError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status === 413 ? 413 : error.status === 400 ? 400 : 500;
    if (status === 500) console.error('API 처리 오류', error.code ?? error.name);
    res.status(status).json({ error: status === 500 ? 'internal_error' : 'invalid_request' });
  };
  app.use('/api', apiError);

  return app;
}
