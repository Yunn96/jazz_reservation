import { randomBytes } from 'node:crypto';
import { type Db, type Queryable, type Tx, inTransaction } from './db.ts';
import type { GatewayAnswer, PaymentGateway } from './payments.ts';
import { lockMyTurn, newReservationNo, whyNotPayable } from './reservation.ts';

// 결제사 테스트 결제창으로 결제하는 흐름 (E2)
//
//   ① 주문 만들기   createOrder   서버가 행사·신청자·좌석·참가비를 DB에서 정해 저장 → 결제창으로
//   ② 승인 요청     confirmOrder  결제창에서 돌아오면: 주문·금액 대조 → 마감 판정(P1) → 좌석 paying(P2)
//                                 → [트랜잭션 밖에서] 결제사 승인 요청 → 결과 반영(한 번만)
//   ③ 다시 확인     checkOrder    결과를 모르는 주문(응답 유실 등)을 주문번호로 결제사에 조회해 반영
//
// DB 잠금은 짧은 트랜잭션 안에서만 쥐고, 결제사 응답을 기다리는 동안에는 쥐지 않는다.
// 대신 좌석을 'paying'으로 바꿔 두어, 기다리는 사이 마감이 지나도 다른 사람이 가져가지 못하게 한다.

export type OrderStatus = 'created' | 'confirming' | 'paid' | 'rejected' | 'expired';

type OrderRow = {
  order_id: string;
  meetup_id: number;
  user_id: string;
  seat_no: number;
  amount_krw: number;
  order_name: string;
  status: OrderStatus;
  payment_key: string | null;
  failure_code: string | null;
  failure_message: string | null;
};

export type OrderInfo = {
  orderId: string;
  meetupId: number;
  userId: string;
  amount: number;
  orderName: string;
  status: OrderStatus;
};

export type CreateOrderResult =
  | { outcome: 'order_created'; order: OrderInfo }
  | { outcome: 'already_confirmed' | 'in_progress' | 'expired' | 'not_held' };

export type ConfirmOutcome =
  | 'paid' // 결제사 승인 확인 → 좌석 확정, 예약번호 발급
  | 'pending' // 승인 처리를 시작했지만 결과를 아직 모름 → 좌석은 계속 보호
  | 'rejected' // 최종 거절 또는 금액 불일치 등 → 확정하지 않음
  | 'expired' // 승인 요청이 마감 시각(정각 포함) 이후 도착 → 결제사에 승인 요청하지 않음
  | 'not_started' // 결제창에서 아직 돌아오지 않은 주문
  | 'unknown_order';

export type ConfirmResult = {
  outcome: ConfirmOutcome;
  order?: OrderInfo;
  reservationNo?: string | null;
  failure?: { code: string; message: string } | null;
};

const toInfo = (o: OrderRow): OrderInfo => ({
  orderId: o.order_id,
  meetupId: o.meetup_id,
  userId: o.user_id,
  amount: o.amount_krw,
  orderName: o.order_name,
  status: o.status,
});

// 주문번호: 결제사 규칙(6~64자, 영문·숫자·-·_·=)에 맞고 추측하기 어려운 값. 예: m1-3f9c0a...
function newOrderId(meetupId: number): string {
  return `m${meetupId}-${randomBytes(10).toString('hex')}`;
}

// 승인 요청의 멱등 키. 같은 주문은 몇 번을 다시 보내도 같은 키 → 결제사가 두 번 승인하지 않는다.
const idempotencyKeyFor = (orderId: string) => `confirm-${orderId}`;

// ── ① 주문 만들기 ───────────────────────────────────────────────
export function createOrder(db: Db, meetupId: number, userId: string, now: number): Promise<CreateOrderResult> {
  const nowAt = new Date(now);
  return inTransaction(db, async (tx) => {
    await lockMyTurn(tx, meetupId, userId);

    // 마감 전의 유효한 내 확보가 있어야 주문을 만든다. 금액은 브라우저가 아니라 DB의 참가비.
    const { rows } = await tx.query<{ seat_no: number; fee_krw: number | null; title: string }>(
      `SELECT s.seat_no, m.fee_krw, m.title
       FROM seats s JOIN meetups m ON m.id = s.meetup_id
       WHERE s.meetup_id = $1 AND s.user_id = $2 AND s.status = 'held' AND s.held_until > $3`,
      [meetupId, userId, nowAt],
    );
    const held = rows[0];
    if (!held) {
      const why = await whyNotPayable(tx, meetupId, userId);
      return { outcome: why === 'already_confirmed' || why === 'in_progress' || why === 'expired' ? why : 'not_held' };
    }
    if (!held.fee_krw || held.fee_krw <= 0) throw new Error(`참가비가 정해지지 않은 행사: ${meetupId}`);

    const order: OrderInfo = {
      orderId: newOrderId(meetupId),
      meetupId,
      userId,
      amount: held.fee_krw,
      orderName: `${held.title} 참가비`.slice(0, 100),
      status: 'created',
    };
    await tx.query(
      `INSERT INTO orders (order_id, meetup_id, user_id, seat_no, amount_krw, order_name, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'created', $7)`,
      [order.orderId, meetupId, userId, held.seat_no, order.amount, order.orderName, nowAt],
    );
    return { outcome: 'order_created', order };
  });
}

// 세션의 사용자와 주문번호가 모두 일치할 때만 잠금과 변경을 허용한다. 잠그는 순서는 언제나 같은 사람 줄 → 주문 → 좌석.
async function withOrder<T>(db: Db, orderId: string, userId: string, fn: (tx: Tx, order: OrderRow) => Promise<T>): Promise<T | null> {
  const peek = await db.query<{ meetup_id: number; user_id: string }>(
    'SELECT meetup_id, user_id FROM orders WHERE order_id = $1 AND user_id = $2',
    [orderId, userId],
  );
  const owner = peek.rows[0];
  if (!owner) return null;
  return inTransaction(db, async (tx) => {
    await lockMyTurn(tx, owner.meetup_id, owner.user_id);
    const { rows } = await tx.query<OrderRow>('SELECT * FROM orders WHERE order_id = $1 AND user_id = $2 FOR UPDATE', [orderId, userId]);
    return rows[0] ? fn(tx, rows[0]) : null;
  });
}

async function closeOrder(
  tx: Tx,
  order: OrderRow,
  status: 'rejected' | 'expired',
  at: Date,
  info: { paymentKey: string; code: string; message: string },
) {
  await tx.query(
    `UPDATE orders SET status = $2, finished_at = $3, payment_key = coalesce(payment_key, $4),
                       failure_code = $5, failure_message = $6
     WHERE order_id = $1 AND user_id = $7 AND status = 'created'`,
    [order.order_id, status, at, info.paymentKey, info.code, info.message, order.user_id],
  );
}

// ── ② 승인 요청 (결제창의 성공 주소에서 호출) ─────────────────────────
export async function confirmOrder(
  db: Db,
  gateway: PaymentGateway,
  userId: string,
  input: { orderId: string; paymentKey: string; amount: number },
  clock: () => number,
  receivedAt: number,
): Promise<ConfirmResult> {
  const nowAt = new Date(receivedAt); // P1: 세션 조회를 기다리기 전 서버에 도착한 시각

  const next = await withOrder(db, input.orderId, userId, async (tx, order) => {
    // 이미 결과가 난 주문(새로고침·중복 요청): 결제사에 다시 묻지 않고 저장된 결과를 돌려준다.
    if (order.status === 'paid' || order.status === 'rejected' || order.status === 'expired') return 'done' as const;
    // 승인 처리를 시작했는데 결과를 모르는 주문(응답 유실·동시 요청): 결제사에 조회한다.
    if (order.status === 'confirming') return 'recheck' as const;

    // 주문과 금액 대조: 결제창에서 돌아온 금액이 서버가 저장한 금액과 다르면 승인 요청하지 않는다.
    if (input.amount !== order.amount_krw) {
      await closeOrder(tx, order, 'rejected', nowAt, {
        paymentKey: input.paymentKey,
        code: 'AMOUNT_MISMATCH',
        message: `주문 금액 ${order.amount_krw}원과 결제 금액 ${input.amount}원이 달라 승인하지 않았어요.`,
      });
      return 'done' as const;
    }

    // P2: 마감 전의 "유효한" 내 확보만 결제 확인 중(paying)으로 바꾼다. 이 순간부터 결과가 나올 때까지 보호.
    const { rowCount } = await tx.query(
      `UPDATE seats SET status = 'paying'
       WHERE meetup_id = $1 AND seat_no = $2 AND user_id = $3 AND status = 'held' AND held_until > $4`,
      [order.meetup_id, order.seat_no, order.user_id, nowAt],
    );
    if (rowCount !== 1) {
      const why = await whyNotPayable(tx, order.meetup_id, order.user_id);
      if (why === 'already_confirmed' || why === 'in_progress') {
        await closeOrder(tx, order, 'rejected', nowAt, {
          paymentKey: input.paymentKey,
          code: why === 'already_confirmed' ? 'ALREADY_CONFIRMED' : 'PAYMENT_IN_PROGRESS',
          message:
            why === 'already_confirmed'
              ? '이미 확정된 예약이라 이 결제는 승인하지 않았어요.'
              : '다른 결제의 승인 결과를 확인하는 중이라 이 결제는 승인하지 않았어요.',
        });
      } else {
        // 마감 정각 이후 도착(R9·P1). 결제사에 승인 요청을 보내지 않으므로 돈이 나가지 않는다.
        await closeOrder(tx, order, 'expired', nowAt, {
          paymentKey: input.paymentKey,
          code: 'DEADLINE_PASSED',
          message: '결제 마감 시각이 지난 뒤에 승인 요청이 도착해 승인하지 않았어요.',
        });
      }
      return 'done' as const;
    }

    await tx.query(
      `UPDATE orders SET status = 'confirming', payment_key = $2, confirm_started_at = $3
       WHERE order_id = $1 AND user_id = $4 AND status = 'created'`,
      [order.order_id, input.paymentKey, nowAt, userId],
    );
    return 'call' as const;
  });

  if (next === null) return { outcome: 'unknown_order' };
  if (next === 'done') return readResult(db, input.orderId, userId);

  // 트랜잭션 밖: 결제사에 묻는다. (DB 잠금을 쥔 채로 기다리지 않는다)
  const order = await readOrder(db, input.orderId, userId);
  if (!order) return { outcome: 'unknown_order' };
  const answer = next === 'call' ? await approveOrLookup(gateway, order) : await recheck(gateway, order);
  return finishOrder(db, input.orderId, userId, answer, clock());
}

// ── ③ 결과를 모르는 주문 다시 확인 ("결과 다시 확인" 버튼, 상세 화면 진입 때) ─────────
export async function checkOrder(db: Db, gateway: PaymentGateway, orderId: string, userId: string, clock: () => number): Promise<ConfirmResult> {
  const order = await readOrder(db, orderId, userId);
  if (!order) return { outcome: 'unknown_order' };
  if (order.status !== 'confirming') return readResult(db, orderId, userId);
  return finishOrder(db, orderId, userId, await recheck(gateway, order), clock());
}

const confirmRequest = (o: OrderRow) => ({
  paymentKey: o.payment_key!,
  orderId: o.order_id,
  amount: o.amount_krw,
  idempotencyKey: idempotencyKeyFor(o.order_id),
});

// 첫 승인 요청. 응답을 잃어버렸거나(연결 끊김·시간 초과) "이미 처리된 결제"라는 답이면
// 주문번호로 결제사의 기존 주문을 조회해 실제 결과(승인/거절)를 확인한다.
async function approveOrLookup(gateway: PaymentGateway, order: OrderRow): Promise<GatewayAnswer> {
  const answer = await gateway.confirm(confirmRequest(order));
  if (answer.kind !== 'unknown' && answer.kind !== 'already_processed') return answer;
  const looked = await gateway.lookup(order.order_id);
  if (looked.kind === 'approved' || looked.kind === 'rejected') return looked;
  return { kind: 'unknown', reason: answer.kind === 'unknown' ? answer.reason : 'already_processed' };
}

// 다시 확인: 먼저 주문번호로 조회한다. 결제사에 승인 기록이 없으면(첫 요청이 닿지 않았을 수 있음)
// 같은 멱등 키로 승인을 다시 요청한다. 같은 키라서 결제사가 두 번 승인하지 않는다.
async function recheck(gateway: PaymentGateway, order: OrderRow): Promise<GatewayAnswer> {
  const looked = await gateway.lookup(order.order_id);
  if (looked.kind !== 'not_approved') return looked;
  const again = await gateway.confirm(confirmRequest(order));
  if (again.kind === 'already_processed') return gateway.lookup(order.order_id);
  return again;
}

// 결제사 답을 반영한다. 같은 주문의 답이 여러 번 와도(중복 응답) 'confirming'일 때 한 번만 바뀐다.
async function finishOrder(db: Db, orderId: string, userId: string, answer: GatewayAnswer, now: number): Promise<ConfirmResult> {
  const nowAt = new Date(now);
  await withOrder(db, orderId, userId, async (tx, order) => {
    if (order.status !== 'confirming') return; // 다른 요청이 이미 반영함 → 저장된 결과를 그대로 돌려준다

    if (answer.kind === 'approved') {
      if (answer.orderId !== order.order_id || answer.amount !== order.amount_krw) {
        // 결제사가 알려준 주문·금액이 다르면 확정하지 않고 확인 중으로 남긴다. (사람이 확인할 일)
        await tx.query(`UPDATE orders SET failure_code = 'APPROVED_MISMATCH', failure_message = $2 WHERE order_id = $1 AND user_id = $3`, [
          orderId,
          `결제사 승인 내용(주문 ${answer.orderId}, ${answer.amount}원)이 주문과 달라요.`,
          userId,
        ]);
        return;
      }
      const seat = await tx.query(
        `UPDATE seats SET status = 'confirmed', confirmed_at = $1, reservation_no = $2
         WHERE meetup_id = $3 AND seat_no = $4 AND user_id = $5 AND status = 'paying'`,
        [nowAt, newReservationNo(order.meetup_id), order.meetup_id, order.seat_no, order.user_id],
      );
      if (seat.rowCount !== 1) throw new Error(`결제 확인 중인 좌석을 찾지 못했어요: ${orderId}`);
      await tx.query(
        `UPDATE orders SET status = 'paid', finished_at = $2, approved_at = $3, failure_code = NULL, failure_message = NULL
         WHERE order_id = $1 AND user_id = $4 AND status = 'confirming'`,
        [orderId, nowAt, answer.approvedAt === null ? null : new Date(answer.approvedAt), userId],
      );
    } else if (answer.kind === 'rejected') {
      // 최종 거절: 좌석은 원래 마감 시각의 확보로 돌아간다. 마감이 이미 지났다면 그 즉시 빈자리다. (R1·R5)
      await tx.query(
        `UPDATE seats SET status = 'held'
         WHERE meetup_id = $1 AND seat_no = $2 AND user_id = $3 AND status = 'paying'`,
        [order.meetup_id, order.seat_no, order.user_id],
      );
      await tx.query(
        `UPDATE orders SET status = 'rejected', finished_at = $2, failure_code = $3, failure_message = $4
         WHERE order_id = $1 AND user_id = $5 AND status = 'confirming'`,
        [orderId, nowAt, answer.code, answer.message, userId],
      );
    }
    // 그 밖(unknown 등): 결과를 아직 모른다 → 주문은 confirming, 좌석은 paying 그대로 보호한다.
  });
  return readResult(db, orderId, userId);
}

async function readOrder(q: Queryable, orderId: string, userId: string): Promise<OrderRow | undefined> {
  const { rows } = await q.query<OrderRow>('SELECT * FROM orders WHERE order_id = $1 AND user_id = $2', [orderId, userId]);
  return rows[0];
}

const OUTCOME_OF: Record<OrderStatus, ConfirmOutcome> = {
  created: 'not_started',
  confirming: 'pending',
  paid: 'paid',
  rejected: 'rejected',
  expired: 'expired',
};

export async function readResult(q: Queryable, orderId: string, userId: string): Promise<ConfirmResult> {
  const { rows } = await q.query<OrderRow & { reservation_no: string | null }>(
    `SELECT o.*, s.reservation_no
     FROM orders o
     LEFT JOIN seats s ON s.meetup_id = o.meetup_id AND s.user_id = o.user_id AND s.status = 'confirmed'
     WHERE o.order_id = $1 AND o.user_id = $2`,
    [orderId, userId],
  );
  const o = rows[0];
  if (!o) return { outcome: 'unknown_order' };
  return {
    outcome: OUTCOME_OF[o.status],
    order: toInfo(o),
    reservationNo: o.status === 'paid' ? o.reservation_no : null,
    failure: o.failure_code ? { code: o.failure_code, message: o.failure_message ?? '' } : null,
  };
}
