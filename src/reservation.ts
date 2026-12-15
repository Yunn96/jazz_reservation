import { randomInt } from 'node:crypto';
import type { ProgramItem } from './catalog.ts';
import { type Db, type Queryable, type Tx, inSnapshot, inTransaction } from './db.ts';

export const HOLD_MINUTES = 10;
export const HOLD_MS = HOLD_MINUTES * 60 * 1000;

// 모든 규칙(R1~R9)은 "선택한 행사(meetupId) 안에서" 적용된다.
// 다른 행사의 좌석·확보·결제 기록은 읽지도 바꾸지도 않는다.

// 규칙 R1: 확보는 마감 시각 "전"까지만 유효하다.
// now >= held_until 이 되는 순간(예: 19:10:00 정각) 그 자리는 빈자리와 같다.
// 화면 계산과 신청 처리가 같은 조건을 쓰도록 한 곳에 둔다. (nowParam에는 현재 시각 매개변수 번호, 예: '$2')
const availableAt = (nowParam: string) =>
  `(status = 'free' OR (status = 'held' AND held_until <= ${nowParam}))`;

export type MyStatus =
  | { state: 'none' }
  | { state: 'held'; heldUntil: number }
  // 마감 전에 결제사 승인 처리를 시작함. 결과를 확인할 때까지 마감이 지나도 내 자리다. (P2)
  | { state: 'paying'; heldUntil: number; orderId: string | null }
  | { state: 'confirmed' };

export type ApplyOutcome = 'held' | 'already_held' | 'already_confirmed' | 'sold_out';

export type PaymentResult = 'success' | 'fail'; // 모의 결제에서 누른 버튼
export type PayOutcome =
  | 'confirmed' // 유효한 확보 + 결제 성공 → 예약 확정 (C1)
  | 'payment_failed' // 유효한 확보 + 결제 실패 → 확보와 마감 시각 그대로 (D1, R5)
  | 'already_confirmed' // 이미 확정됨 → 아무것도 바꾸지 않음 (R6)
  | 'expired' // 내 확보가 마감 시각을 지남 → 확정하지 않음 (A4, R4, R9)
  | 'not_held' // 확보한 자리가 없음 (마감 뒤 다른 사람이 가져간 경우 포함)
  | 'in_progress'; // 결제사 승인 결과를 확인하는 중인 자리 → 모의 결제로 바꾸지 않음

export type PaymentRecord = { at: number; result: PaymentResult; outcome: PayOutcome };

// 결제사 주문 기록 (상세 화면의 결제 기록에 함께 보여준다)
export type OrderRecord = {
  orderId: string;
  at: number; // 승인 처리를 시작한 시각, 없으면 주문을 만든 시각
  amount: number;
  status: 'created' | 'confirming' | 'paid' | 'rejected' | 'expired';
  failureCode: string | null;
  failureMessage: string | null;
};

export type SeatCounts = { confirmed: number; held: number; remaining: number };

// 목록 카드에 필요한 행사 정보
export type MeetupSummary = {
  id: number;
  category: string | null;
  title: string;
  posterText: string | null;
  theme: string | null;
  beginsAt: number | null;
  endsAt: number | null;
  venue: string;
  fee: number | null; // 1인 참가비(원)
  capacity: number;
};

// 상세 화면에 필요한 행사 정보
export type MeetupInfo = MeetupSummary & {
  startsAt: string; // 예전 표시용 일정 문구
  host: string | null;
  description: string;
  program: ProgramItem[];
};

export type View = {
  now: number;
  meetup: MeetupInfo;
  seats: SeatCounts;
  me: {
    id: string;
    name: string;
    status: MyStatus;
    reservationNo: string | null; // 확정된 예약의 예약번호 (처음부터 확정된 데모 참가자는 없음)
    expiredHoldUntil: number | null; // 결제하지 못하고 끝난 내 확보의 원래 마감 시각 (08 기한 종료 화면)
    payments: PaymentRecord[]; // 모의 결제 기록
    orders: OrderRecord[]; // 결제사 주문 기록
  };
};

export type ListView = {
  now: number;
  me: { id: string; name: string };
  meetups: (MeetupSummary & { seats: SeatCounts; myStatus: MyStatus; myReservationNo: string | null })[];
};

type SeatRow = {
  status: 'free' | 'held' | 'paying' | 'confirmed';
  held_until: Date | null;
  reservation_no?: string | null;
  paying_order?: string | null;
};

function toMyStatus(seat: SeatRow | undefined, now: number): MyStatus {
  if (!seat) return { state: 'none' };
  if (seat.status === 'confirmed') return { state: 'confirmed' };
  if (seat.status === 'paying') {
    return { state: 'paying', heldUntil: seat.held_until!.getTime(), orderId: seat.paying_order ?? null };
  }
  if (seat.status === 'held' && seat.held_until !== null && now < seat.held_until.getTime()) {
    return { state: 'held', heldUntil: seat.held_until.getTime() };
  }
  return { state: 'none' }; // 만료된 확보는 아무것도 없는 상태와 같다.
}

async function mySeat(q: Queryable, meetupId: number, userId: string): Promise<SeatRow | undefined> {
  const { rows } = await q.query<SeatRow>(
    `SELECT s.status, s.held_until, s.reservation_no, o.order_id AS paying_order
     FROM seats s
     LEFT JOIN orders o ON o.meetup_id = s.meetup_id AND o.user_id = s.user_id AND o.status = 'confirming'
     WHERE s.meetup_id = $1 AND s.user_id = $2`,
    [meetupId, userId],
  );
  return rows[0];
}

async function myStatus(q: Queryable, meetupId: number, userId: string, now: number): Promise<MyStatus> {
  return toMyStatus(await mySeat(q, meetupId, userId), now);
}

// 예약번호: "M{행사 번호}-" + 헷갈리는 글자(0·O·1·I)를 뺀 6자. 예: M1-7K3Q9P
const RESERVATION_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export function newReservationNo(meetupId: number): string {
  let code = '';
  for (let i = 0; i < 6; i++) code += RESERVATION_ALPHABET[randomInt(RESERVATION_ALPHABET.length)];
  return `M${meetupId}-${code}`;
}

// 같은 사람이 "같은 행사"에 보내는 신청·결제를 한 줄로 세운다. (서버가 여러 대여도 DB가 세운다)
// 다른 사람의 요청이나 같은 사람의 다른 행사 요청은 기다리지 않는다. 트랜잭션이 끝나면 자동으로 풀린다.
export async function lockMyTurn(tx: Tx, meetupId: number, userId: string) {
  await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [meetupId, userId]);
}

const SUMMARY_COLUMNS = `
  m.id, m.category, m.title, m.poster_text AS "posterText", m.theme,
  m.begins_at AS "beginsAt", m.ends_at AS "endsAt", m.venue, m.fee_krw AS fee, m.capacity`;

type SummaryRow = Omit<MeetupSummary, 'beginsAt' | 'endsAt'> & { beginsAt: Date | null; endsAt: Date | null };

const toSummary = ({ beginsAt, endsAt, ...rest }: SummaryRow): MeetupSummary => ({
  ...rest,
  beginsAt: beginsAt?.getTime() ?? null,
  endsAt: endsAt?.getTime() ?? null,
});

async function seatCounts(q: Queryable, meetupId: number, now: number): Promise<SeatCounts> {
  const { rows } = await q.query<SeatCounts>(
    `SELECT
       count(*) FILTER (WHERE status = 'confirmed')::int                 AS confirmed,
       count(*) FILTER (WHERE (status = 'held' AND held_until > $2) OR status = 'paying')::int AS held,
       count(*) FILTER (WHERE ${availableAt('$2')})::int                 AS remaining
     FROM seats WHERE meetup_id = $1`,
    [meetupId, new Date(now)],
  );
  return rows[0]!;
}

async function userName(q: Queryable, userId: string) {
  const { rows } = await q.query<{ id: string; name: string }>('SELECT id, name FROM users WHERE id = $1', [userId]);
  return rows[0]!;
}

// 목록: 모든 행사와 행사별 잔여석, 그리고 이 사용자의 행사별 상태
export function listMeetups(db: Db, userId: string, now: number): Promise<ListView>;
export function listMeetups(db: Db, userId: null, now: number): Promise<Omit<ListView, 'me'> & { me: null }>;
export function listMeetups(db: Db, userId: string | null, now: number) {
  return inSnapshot(db, async (tx) => {
    const meetups = await tx.query<SummaryRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM meetups m ORDER BY m.begins_at NULLS LAST, m.id`,
    );
    const result: ListView['meetups'] = [];
    for (const row of meetups.rows) {
      const seat = userId === null ? undefined : await mySeat(tx, row.id, userId);
      result.push({
        ...toSummary(row),
        seats: await seatCounts(tx, row.id, now),
        myStatus: toMyStatus(seat, now),
        // 내 예약 화면(10)과 목록 카드에서 확정 예약을 바로 보여 주기 위해
        myReservationNo: seat?.status === 'confirmed' ? (seat.reservation_no ?? null) : null,
      });
    }
    return { now, me: userId === null ? null : await userName(tx, userId), meetups: result };
  });
}

// 상세: 선택한 행사 하나의 정보·잔여석·내 상태·이 행사의 결제 기록
export function getView(db: Db, meetupId: number, userId: string, now: number): Promise<View>;
export function getView(db: Db, meetupId: number, userId: null, now: number): Promise<Omit<View, 'me'> & { me: null }>;
export function getView(db: Db, meetupId: number, userId: string | null, now: number) {
  // 여러 번 읽는 동안 다른 사람의 신청이 끼어들어도 화면 숫자가 서로 어긋나지 않게 한 순간의 장부를 읽는다.
  return inSnapshot(db, async (tx) => {
    const meetup = await tx.query<SummaryRow & { startsAt: string; host: string | null; description: string; program: ProgramItem[] | null }>(
      `SELECT ${SUMMARY_COLUMNS}, m.starts_at AS "startsAt", m.host, m.description, m.program
       FROM meetups m WHERE m.id = $1`,
      [meetupId],
    );
    const { startsAt, host, description, program, ...summary } = meetup.rows[0]!;

    const event = {
      now,
      meetup: { ...toSummary(summary), startsAt, host, description, program: program ?? [] },
      seats: await seatCounts(tx, meetupId, now),
    };
    // 비회원은 행사와 잔여석만 확인한다. 개인별 좌석과 결제 기록은 조회하지 않는다.
    if (userId === null) return { ...event, me: null };

    // 이 행사에서의 최근 결제 시도 5개 (최신이 위). 다른 행사의 결제 기록은 보이지 않는다.
    const payments = await tx.query<{ at: Date; result: PaymentResult; outcome: PayOutcome }>(
      `SELECT requested_at AS at, result, outcome FROM payment_attempts
       WHERE meetup_id = $1 AND user_id = $2
       ORDER BY id DESC LIMIT 5`,
      [meetupId, userId],
    );

    // 이 행사의 결제사 주문 중 승인 처리까지 간 것(또는 마감으로 막힌 것) 최근 5개
    const orders = await tx.query<{
      order_id: string;
      at: Date;
      amount_krw: number;
      status: OrderRecord['status'];
      failure_code: string | null;
      failure_message: string | null;
    }>(
      `SELECT order_id, coalesce(confirm_started_at, created_at) AS at, amount_krw, status, failure_code, failure_message
       FROM orders
       WHERE meetup_id = $1 AND user_id = $2 AND status <> 'created'
       ORDER BY coalesce(confirm_started_at, created_at) DESC, created_at DESC LIMIT 5`,
      [meetupId, userId],
    );

    const seat = await mySeat(tx, meetupId, userId);
    return {
      ...event,
      me: {
        ...(await userName(tx, userId)),
        status: toMyStatus(seat, now),
        reservationNo: seat?.status === 'confirmed' ? (seat.reservation_no ?? null) : null,
        expiredHoldUntil:
          seat?.status === 'held' && seat.held_until !== null && seat.held_until.getTime() <= now
            ? seat.held_until.getTime()
            : null,
        payments: payments.rows.map((p) => ({ at: p.at.getTime(), result: p.result, outcome: p.outcome })),
        orders: orders.rows.map((o) => ({
          orderId: o.order_id,
          at: o.at.getTime(),
          amount: o.amount_krw,
          status: o.status,
          failureCode: o.failure_code,
          failureMessage: o.failure_message,
        })),
      },
    };
  });
}

// 신청: 선택한 행사에 빈자리가 있으면 10분(holdMs) 동안 임시 확보한다.
// holdMs는 시연 모드에서만 30초로 바뀐다. (app.ts) 평소에는 언제나 10분.
export function applyForSeat(
  db: Db,
  meetupId: number,
  userId: string,
  now: number,
  holdMs: number = HOLD_MS,
): Promise<ApplyOutcome> {
  const nowAt = new Date(now);

  return inTransaction(db, async (tx) => {
    // ① 같은 사람의 같은 행사 신청은 한 줄로 세운다. 지수의 두 번째 신청은 첫 번째가 끝날 때까지 기다린다.
    await lockMyTurn(tx, meetupId, userId);

    const current = await myStatus(tx, meetupId, userId, now);
    if (current.state === 'confirmed') return 'already_confirmed';
    // 규칙 R2: 이미 유효하게 확보 중이면(결제 확인 중 포함) 아무것도 바꾸지 않는다. (마감 시각 연장 없음)
    if (current.state === 'held' || current.state === 'paying') return 'already_held';

    // ② 규칙 R8: 이 행사에서 내 만료된 확보가 남아 있으면 먼저 빈자리로 돌린다. ("행사마다 한 사람 한 자리" 유지)
    await tx.query(
      `UPDATE seats SET status = 'free', user_id = NULL, held_until = NULL
       WHERE meetup_id = $1 AND user_id = $2 AND status = 'held' AND held_until <= $3`,
      [meetupId, userId, nowAt],
    );

    // ③ 이 행사의 빈자리 하나를 "잠그면서" 고른다. 다른 신청이 이미 잠근 자리는 기다리지 않고 건너뛴다.
    //    마지막 한 자리를 두 사람이 동시에 노리면, 늦은 쪽은 남은 자리가 없다는 답을 받는다. (B1)
    const picked = await tx.query<{ seat_no: number }>(
      `SELECT seat_no FROM seats
       WHERE meetup_id = $1 AND ${availableAt('$2')}
       ORDER BY seat_no
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [meetupId, nowAt],
    );
    const seatNo = picked.rows[0]?.seat_no;
    if (seatNo === undefined) return 'sold_out';

    // ④ 잠근 자리가 아직 비어 있을 때만 내 것으로 바꾼다. 바뀐 행이 1개면 성공.
    const { rowCount } = await tx.query(
      `UPDATE seats
       SET status = 'held', user_id = $1, held_until = $2
       WHERE meetup_id = $3 AND seat_no = $4 AND ${availableAt('$5')}`,
      [userId, new Date(now + holdMs), meetupId, seatNo, nowAt],
    );
    return rowCount === 1 ? 'held' : 'sold_out';
  });
}

// 모의 결제: 결과(성공/실패)는 화면에서 고른다. 마감 판정은 서버가 요청을 받은 시각(now)으로 한다. (R9)
export function payForSeat(
  db: Db,
  meetupId: number,
  userId: string,
  result: PaymentResult,
  now: number,
): Promise<PayOutcome> {
  const nowAt = new Date(now);

  return inTransaction(db, async (tx) => {
    // ① 같은 사람의 같은 행사 신청·결제는 한 줄로 세운다. (결제 버튼을 빠르게 두 번 눌러도 확정은 한 번)
    await lockMyTurn(tx, meetupId, userId);

    // ② 이 행사에서 마감 전의 "유효한" 내 확보만 잠근다. 잠근 뒤에는 마감이 막 지나도 다른 사람이 이 자리를
    //    가져가지 못하므로, 마감 전에 도착한 결제가 끝까지 처리된다. (만료된 자리는 잠그지 않는다)
    const valid = await tx.query<{ seat_no: number }>(
      `SELECT seat_no FROM seats
       WHERE meetup_id = $1 AND user_id = $2 AND status = 'held' AND held_until > $3
       FOR UPDATE`,
      [meetupId, userId, nowAt],
    );
    const seatNo = valid.rows[0]?.seat_no ?? null;

    let outcome: PayOutcome;
    if (seatNo === null) {
      outcome = await whyNotPayable(tx, meetupId, userId);
    } else if (result === 'fail') {
      outcome = 'payment_failed'; // 규칙 R5: 확보와 마감 시각은 그대로, 마감 전이면 다시 시도 가능
    } else {
      // ③ "아직 내 유효한 확보일 때만" 확정으로 바꾸고 예약번호를 붙인다. 바뀐 행이 1개면 성공.
      const { rowCount } = await tx.query(
        `UPDATE seats SET status = 'confirmed', confirmed_at = $1, reservation_no = $5
         WHERE meetup_id = $2 AND seat_no = $3 AND user_id = $4 AND status = 'held' AND held_until > $1`,
        [nowAt, meetupId, seatNo, userId, newReservationNo(meetupId)],
      );
      outcome = rowCount === 1 ? 'confirmed' : await whyNotPayable(tx, meetupId, userId);
    }

    // ④ 결과와 상관없이 시도 자체를 이 행사의 기록으로 남긴다. 금액은 그 순간의 참가비.
    await tx.query(
      `INSERT INTO payment_attempts (meetup_id, user_id, requested_at, result, outcome, seat_no, amount_krw)
       VALUES ($1, $2, $3, $4, $5, $6, (SELECT fee_krw FROM meetups WHERE id = $1))`,
      [meetupId, userId, nowAt, result, outcome, seatNo],
    );
    return outcome;
  });
}

export async function whyNotPayable(tx: Queryable, meetupId: number, userId: string): Promise<PayOutcome> {
  const { rows } = await tx.query<{ status: SeatRow['status'] }>(
    'SELECT status FROM seats WHERE meetup_id = $1 AND user_id = $2',
    [meetupId, userId],
  );
  const status = rows[0]?.status;
  if (status === 'confirmed') return 'already_confirmed'; // 규칙 R6
  if (status === 'paying') return 'in_progress'; // 결제사 결과 확인 중 (P2)
  if (status === 'held') return 'expired'; // 규칙 R4·R9: 마감이 지난 확보로는 확정하지 않는다
  return 'not_held';
}
