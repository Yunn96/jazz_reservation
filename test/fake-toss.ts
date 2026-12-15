import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { tossGateway } from '../src/payments.ts';

// 자동 테스트용 가짜 결제사. 실제 토스페이먼츠 API와 같은 주소·인증·멱등 키 규칙으로 답한다.
//   POST /v1/payments/confirm          승인 (Authorization: Basic base64(시크릿키:), Idempotency-Key)
//   GET  /v1/payments/orders/:orderId  주문번호로 결제 조회
// 실제 결제사에는 요청을 보내지 않는다. 다음 승인 요청에 어떻게 답할지를 테스트가 정한다.

export const FAKE_CLIENT_KEY = 'test_ck_automated_tests_only';
const FAKE_SECRET_KEY = 'test_sk_automated_tests_only';

export type ConfirmBehavior =
  | { kind: 'approve' } // 승인
  | { kind: 'reject'; code: string; message: string } // 최종 거절 (결제 상태 ABORTED)
  | { kind: 'lose-response' } // 승인은 했는데 응답이 돌아가는 길에 연결이 끊김
  | { kind: 'server-error' }; // 결제사 일시 오류(500). 승인하지 않음

type Payment = {
  orderId: string;
  paymentKey: string;
  amount: number;
  status: 'IN_PROGRESS' | 'DONE' | 'ABORTED';
  approvedAt: string | null;
  failure: { code: string; message: string } | null;
};

export async function startFakeToss() {
  const payments = new Map<string, Payment>();
  const idempotent = new Map<string, 'processing' | { status: number; body: unknown }>();
  const behaviors: ConfirmBehavior[] = [];
  const log = {
    confirmRequests: [] as { orderId: string; idempotencyKey: string | undefined }[],
    approvals: 0,
    lookups: 0,
  };
  let confirmDelayMs = 0;
  let lookupDown = false;
  let confirmWaiters: (() => void)[] = [];

  const paymentJson = (p: Payment) => ({
    paymentKey: p.paymentKey,
    orderId: p.orderId,
    status: p.status,
    totalAmount: p.amount,
    method: '카드',
    approvedAt: p.approvedAt,
    failure: p.failure,
  });

  const app = express();
  app.use(express.json());

  const expectedAuth = `Basic ${Buffer.from(`${FAKE_SECRET_KEY}:`).toString('base64')}`;
  app.use((req, res, next) => {
    if (req.headers.authorization !== expectedAuth) {
      res.status(401).json({ code: 'UNAUTHORIZED_KEY', message: '인증되지 않은 시크릿 키 혹은 클라이언트 키 입니다.' });
      return;
    }
    next();
  });

  app.post('/v1/payments/confirm', async (req, res) => {
    const key = req.header('Idempotency-Key');
    const { orderId, paymentKey, amount } = req.body ?? {};
    log.confirmRequests.push({ orderId, idempotencyKey: key });
    confirmWaiters.forEach((wake) => wake());
    confirmWaiters = [];

    // 멱등 키: 처리 중이면 409, 끝난 요청이면 처음 응답을 그대로 돌려준다 (실제 결제사 문서와 같은 규칙)
    const seen = key ? idempotent.get(key) : undefined;
    if (seen === 'processing') {
      res.status(409).json({ code: 'IDEMPOTENT_REQUEST_PROCESSING', message: '이전 멱등 요청이 처리중입니다.' });
      return;
    }
    if (seen) {
      res.status(seen.status).json(seen.body);
      return;
    }
    if (key) idempotent.set(key, 'processing');
    if (confirmDelayMs > 0) await sleep(confirmDelayMs);

    const behavior = behaviors.shift() ?? { kind: 'approve' };
    const p = payments.get(orderId);
    let status: number;
    let body: unknown;
    let remember = true;

    if (!p || p.paymentKey !== paymentKey) {
      status = 404;
      body = { code: 'NOT_FOUND_PAYMENT_SESSION', message: '결제 시간이 만료되어 결제 진행 데이터가 존재하지 않습니다.' };
    } else if (p.amount !== amount) {
      status = 400;
      body = { code: 'INVALID_REQUEST', message: '결제 금액이 인증된 금액과 다릅니다.' };
    } else if (p.status === 'DONE') {
      status = 400;
      body = { code: 'ALREADY_PROCESSED_PAYMENT', message: '이미 처리된 결제 입니다.' };
    } else if (behavior.kind === 'server-error') {
      status = 500;
      body = { code: 'FAILED_INTERNAL_SYSTEM_PROCESSING', message: '내부 시스템 처리 작업이 실패했습니다. 잠시 후 다시 시도해주세요.' };
      remember = false; // 처리하지 못한 요청은 같은 키로 다시 보내면 다시 처리한다
    } else if (behavior.kind === 'reject') {
      p.status = 'ABORTED';
      p.failure = { code: behavior.code, message: behavior.message };
      status = 403;
      body = { code: behavior.code, message: behavior.message };
    } else {
      p.status = 'DONE';
      p.approvedAt = new Date().toISOString();
      log.approvals++;
      status = 200;
      body = paymentJson(p);
    }

    if (key) {
      if (remember) idempotent.set(key, { status, body });
      else idempotent.delete(key);
    }
    if (behavior.kind === 'lose-response' && status === 200) {
      res.socket?.destroy(); // 승인은 끝났지만 응답은 가맹점 서버에 닿지 않는다
      return;
    }
    res.status(status).json(body);
  });

  app.get('/v1/payments/orders/:orderId', (req, res) => {
    log.lookups++;
    if (lookupDown) {
      res.socket?.destroy(); // 조회도 연결이 끊긴다
      return;
    }
    const p = payments.get(req.params.orderId);
    if (!p) {
      res.status(404).json({ code: 'NOT_FOUND_PAYMENT', message: '존재하지 않는 결제 정보 입니다.' });
      return;
    }
    res.json(paymentJson(p));
  });

  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (error?: Error) => error ? reject(error) : resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    log,
    // 결제창에서 구매자가 카드 인증을 마친 상태를 만든다 → 성공 주소로 넘어갈 paymentKey
    authorize(orderId: string, amount: number): string {
      const paymentKey = `tpk_${randomBytes(8).toString('hex')}`;
      payments.set(orderId, { orderId, paymentKey, amount, status: 'IN_PROGRESS', approvedAt: null, failure: null });
      return paymentKey;
    },
    // 다음 승인 요청(들)에 어떻게 답할지
    next(...b: ConfirmBehavior[]) {
      behaviors.push(...b);
    },
    setConfirmDelay(ms: number) {
      confirmDelayMs = ms;
    },
    setLookupDown(down: boolean) {
      lookupDown = down;
    },
    // 결제사가 다음 승인 요청을 "받은" 순간 풀리는 약속 (응답 전에 시각을 옮겨 보는 테스트용)
    confirmReceived(): Promise<void> {
      return new Promise((resolve) => confirmWaiters.push(resolve));
    },
    // 앱에 넘길 결제 모듈: 실제 토스용 코드(tossGateway)를 그대로 쓰고 주소만 가짜 서버로
    toss: {
      clientKey: FAKE_CLIENT_KEY,
      gateway: tossGateway({ secretKey: FAKE_SECRET_KEY, apiBase: base, timeoutMs: 3000 }),
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
