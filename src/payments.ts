// 결제사(토스페이먼츠)와 주고받는 부분만 모은 파일.
// 예약 규칙(좌석·마감·예약번호)은 여기서 다루지 않고, orders.ts가 이 파일의 "답"을 보고 결정한다.
//
// 결제사 답을 다섯 가지로 줄여서 돌려준다.
//   approved          승인 완료(DONE). 금액·주문번호는 결제사가 알려준 값 그대로.
//   rejected          최종 거절. 이 주문은 앞으로도 승인되지 않는다. (카드 거절, 인증 만료 등)
//   already_processed 결제사가 "이미 처리된 결제"라고 답함. 승인됐는지는 주문 조회로 확인해야 한다.
//   not_approved      조회 결과 아직 승인 전(READY·IN_PROGRESS)이거나 결제 기록이 없음.
//   unknown           응답 유실·시간 초과·결제사 일시 오류. 승인됐는지 아직 모른다.

export type GatewayAnswer =
  | { kind: 'approved'; orderId: string; paymentKey: string; amount: number; approvedAt: number | null }
  | { kind: 'rejected'; code: string; message: string }
  | { kind: 'already_processed' }
  | { kind: 'not_approved'; status: string }
  | { kind: 'unknown'; reason: string };

export type ConfirmRequest = { paymentKey: string; orderId: string; amount: number; idempotencyKey: string };

export interface PaymentGateway {
  // 결제 승인 요청 (POST /v1/payments/confirm)
  confirm(req: ConfirmRequest): Promise<GatewayAnswer>;
  // 주문번호로 결제 조회 (GET /v1/payments/orders/{orderId})
  lookup(orderId: string): Promise<GatewayAnswer>;
}

// 결제사 쪽 일시 오류: 결과를 단정할 수 없으므로 '모름(unknown)'으로 다룬다. (토스 문서에서 "다시 시도"를 안내하는 코드)
const RETRYABLE_CODES = new Set([
  'IDEMPOTENT_REQUEST_PROCESSING', // 같은 멱등 키의 첫 요청이 아직 처리 중
  'ALREADY_PROCESSING_REQUEST',
  'FAILED_PAYMENT_INTERNAL_SYSTEM_PROCESSING',
  'FAILED_INTERNAL_SYSTEM_PROCESSING',
  'FAILED_CARD_COMPANY_RESPONSE',
  'PROVIDER_ERROR',
  'COMMON_ERROR',
]);

type HttpResult = { status: number; body: any } | { error: string };

function interpretConfirm(r: HttpResult): GatewayAnswer {
  if ('error' in r) return { kind: 'unknown', reason: r.error };
  if (r.status === 200) return toApproved(r.body) ?? { kind: 'unknown', reason: `unexpected status ${r.body?.status}` };
  const code = String(r.body?.code ?? `HTTP_${r.status}`);
  const message = String(r.body?.message ?? '');
  if (code === 'ALREADY_PROCESSED_PAYMENT') return { kind: 'already_processed' };
  if (r.status >= 500 || r.status === 429 || r.status === 409 || RETRYABLE_CODES.has(code)) {
    return { kind: 'unknown', reason: code };
  }
  return { kind: 'rejected', code, message }; // 그 밖의 4xx는 최종 거절
}

function interpretLookup(r: HttpResult): GatewayAnswer {
  if ('error' in r) return { kind: 'unknown', reason: r.error };
  if (r.status === 404) return { kind: 'not_approved', status: String(r.body?.code ?? 'NOT_FOUND_PAYMENT') };
  if (r.status !== 200) return { kind: 'unknown', reason: String(r.body?.code ?? `HTTP_${r.status}`) };
  const status = String(r.body?.status);
  if (status === 'DONE') return toApproved(r.body) ?? { kind: 'unknown', reason: 'malformed payment' };
  if (['ABORTED', 'EXPIRED', 'CANCELED', 'PARTIAL_CANCELED'].includes(status)) {
    return {
      kind: 'rejected',
      code: String(r.body?.failure?.code ?? status),
      message: String(r.body?.failure?.message ?? `결제 상태: ${status}`),
    };
  }
  return { kind: 'not_approved', status }; // READY, IN_PROGRESS 등: 아직 승인 전
}

function toApproved(body: any): GatewayAnswer | null {
  if (body?.status !== 'DONE' || typeof body.orderId !== 'string' || typeof body.totalAmount !== 'number') return null;
  return {
    kind: 'approved',
    orderId: body.orderId,
    paymentKey: String(body.paymentKey),
    amount: body.totalAmount,
    approvedAt: body.approvedAt ? new Date(body.approvedAt).getTime() : null,
  };
}

export const TOSS_API_BASE = 'https://api.tosspayments.com';

export function tossGateway({
  secretKey,
  apiBase = TOSS_API_BASE,
  timeoutMs = 15_000,
  testCode,
}: {
  secretKey: string;
  apiBase?: string;
  timeoutMs?: number;
  testCode?: string; // 테스트 환경에서 결제사 에러를 재현할 때만 (TossPayments-Test-Code 헤더)
}): PaymentGateway {
  // 시크릿 키 뒤에 ':'을 붙여 base64로 바꾼 값을 Basic 인증으로 보낸다. (토스 문서: 콜론을 빠트리지 말 것)
  const authorization = `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`;

  async function call(path: string, init: { method: string; headers?: Record<string, string>; body?: string }): Promise<HttpResult> {
    try {
      const res = await fetch(apiBase + path, {
        method: init.method,
        headers: { Authorization: authorization, 'Content-Type': 'application/json', ...init.headers },
        body: init.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      return { status: res.status, body };
    } catch (err) {
      // 연결이 끊기거나 시간이 초과되면 결제사가 승인을 했는지 알 수 없다.
      return { error: (err as Error).name === 'TimeoutError' ? 'timeout' : 'network_error' };
    }
  }

  return {
    async confirm({ paymentKey, orderId, amount, idempotencyKey }) {
      const headers: Record<string, string> = { 'Idempotency-Key': idempotencyKey };
      if (testCode) headers['TossPayments-Test-Code'] = testCode;
      return interpretConfirm(
        await call('/v1/payments/confirm', {
          method: 'POST',
          headers,
          body: JSON.stringify({ paymentKey, orderId, amount }),
        }),
      );
    },
    async lookup(orderId) {
      return interpretLookup(await call(`/v1/payments/orders/${encodeURIComponent(orderId)}`, { method: 'GET' }));
    },
  };
}

// 환경 변수의 키를 확인한다. 이 프로젝트는 테스트 결제만 하므로 live 키는 받지 않는다.
// 결제창(구버전 SDK)은 'API 개별 연동 키'(test_ck_ / test_sk_)만 쓸 수 있다. 결제위젯 키(test_gck_)는 거절.
export type TossSettings =
  | { ready: true; clientKey: string; secretKey: string }
  | { ready: false; reason: string };

export function tossSettingsFrom(env: { TOSS_CLIENT_KEY?: string; TOSS_SECRET_KEY?: string }): TossSettings {
  const clientKey = env.TOSS_CLIENT_KEY?.trim() ?? '';
  const secretKey = env.TOSS_SECRET_KEY?.trim() ?? '';
  if (!clientKey && !secretKey) return { ready: false, reason: '.env에 TOSS_CLIENT_KEY, TOSS_SECRET_KEY가 없어요' };
  if (!clientKey.startsWith('test_ck_')) {
    return { ready: false, reason: 'TOSS_CLIENT_KEY는 API 개별 연동 테스트 클라이언트 키(test_ck_…)여야 해요' };
  }
  if (!secretKey.startsWith('test_sk_')) {
    return { ready: false, reason: 'TOSS_SECRET_KEY는 API 개별 연동 테스트 시크릿 키(test_sk_…)여야 해요' };
  }
  return { ready: true, clientKey, secretKey };
}
