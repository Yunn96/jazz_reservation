// 03 좌석 확보 · 결제 대기  /meetups/:id/checkout
// 유효한 내 확보가 있을 때만 머문다. 새로고침해도 처음 확보의 마감 시각을 그대로 보여 준다.
// 결제하기 → 서버가 주문을 만들고(금액은 DB 참가비) → 04 결제사 테스트 결제창.
//   결제 확인 중이면 05, 확정이면 06, 확보가 끝났으면 08로 넘어간다.
import { formatClock, money } from '../format.js';
import {
  $, clockBox, clockText, fact, facts, feeText, go, h, meetupView, message, note, postJSON, query, render,
  replace, routeForStatus, scheduleText, serverNow, setScreen, sheet, showMessage, stack, syncClock, url, errorScreen,
} from '../ui.js';

const TOSS_SDK = 'https://js.tosspayments.com/v2/standard';

let meetupId;
let view = null;
let built = false;

export async function checkoutScreen(id) {
  meetupId = id;
  setScreen('03', '좌석 확보 · 결제 대기');
  await refresh();
  setInterval(refresh, 2000);
  setInterval(tick, 250);
}

async function refresh() {
  const r = await meetupView(meetupId);
  if (r.status === 404) return replace(url.list());
  if (!r.ok) {
    if (!built) errorScreen('서버에 연결할 수 없어요', { text: '모임 상세', href: url.detail(meetupId) });
    return;
  }
  view = r.body;
  syncClock(view.now);
  const s = view.me.status;
  if (s.state !== 'held') {
    // 이 화면은 결제 대기 중일 때만. 확인 중 → 05, 확정 → 06, 확보 없음·마감 지남 → 08
    return replace(routeForStatus(meetupId, s) ?? url.expired(meetupId));
  }
  if (!built) build();
  update();
}

function build() {
  built = true;
  const { meetup: m, me, settings } = view;
  const fee = feeText(m);

  const payArea = [];
  if (settings.toss.ready) {
    payArea.push(h('button', { class: 'action', type: 'button', id: 'pay-toss', text: `${fee} 결제하기`, onclick: onTossPay }));
    payArea.push(note('토스페이먼츠 테스트 결제창이 열려요. 테스트 환경이라 실제 돈은 나가지 않아요.'));
  } else {
    payArea.push(h('button', { class: 'action locked', type: 'button', id: 'pay-toss', disabled: true, text: `${fee} 결제하기` }));
    payArea.push(note(`결제창을 열 수 없어요: ${settings.toss.reason}`, 'pay-off-reason'));
  }

  render(
    sheet({
      back: { text: '모임 상세', href: url.detail(meetupId) },
      eyeline: '좌석 확보 완료',
      title: `${me.name}님의 자리 1석을 확보했어요`,
      sub: `${m.title} · 1명`,
      children: [
        clockBox('남은 시간', 'countdown'),
        facts(
          fact('행사', m.title),
          fact('일시', scheduleText(m)),
          fact('장소', m.venue),
          fact('결제 마감', h('strong', { id: 'deadline' })),
          fact('참가비', fee),
        ),
        message(),
        stack(...payArea),
        // 시연 모드에서만: 모의 결제 (결제사 없이 성공·실패를 골라 본다)
        settings.demo
          ? h(
              'div',
              { class: 'mock-box', id: 'mock-actions' },
              h('strong', { text: '시연 모드 · 모의 결제' }),
              h(
                'div',
                { class: 'actions' },
                h('button', { class: 'ghost', type: 'button', id: 'pay-success', text: '모의 결제 성공', onclick: () => onMockPay('success') }),
                h('button', { class: 'ghost', type: 'button', id: 'pay-fail', text: '모의 결제 실패', onclick: () => onMockPay('fail') }),
              ),
            )
          : '',
        h('div', { id: 'records', class: 'payments', hidden: true }, h('h3', { text: '이 모임의 결제 기록' }), h('ol', { id: 'record-list' })),
      ],
    }),
  );
  showReturnNotice();
}

// 결제창에서 취소·실패로 돌아온 경우 (/payments/fail → 이 화면)
function showReturnNotice() {
  const notice = query.get('notice');
  if (notice === 'canceled') {
    showMessage('결제창을 닫았어요. 결제사 승인 전이라 돈은 청구되지 않았어요. 마감 전까지 다시 결제할 수 있어요.', 'info');
  } else if (notice === 'failed') {
    const detail = [query.get('message'), query.get('code') ? `(${query.get('code')})` : ''].filter(Boolean).join(' ');
    showMessage(`결제창에서 결제를 마치지 못했어요. ${detail} 돈은 청구되지 않았어요.`, 'warn');
  }
}

const PAYMENT_RESULT = { success: '모의 결제 성공', fail: '모의 결제 실패' };
const PAYMENT_OUTCOME = {
  confirmed: '예약 확정',
  payment_failed: '확보 유지',
  already_confirmed: '이미 확정, 변화 없음',
  expired: '마감 지남, 확정 안 됨',
  not_held: '확보한 자리 없음',
  in_progress: '승인 확인 중이라 무시',
};
const ORDER_STATUS = {
  confirming: '승인 결과 확인 중',
  paid: '승인 · 예약 확정',
  rejected: '승인 안 됨',
  expired: '마감 지나 승인 요청 안 함',
};

function update() {
  const { me } = view;
  $('deadline').textContent = formatClock(me.status.heldUntil);
  const rows = [
    ...me.payments.map((p) => ({ at: p.at, text: `${PAYMENT_RESULT[p.result]} → ${PAYMENT_OUTCOME[p.outcome]}` })),
    ...me.orders.map((o) => ({
      at: o.at,
      text: `카드 ${money(o.amount)} → ${ORDER_STATUS[o.status] ?? o.status}${o.failureMessage && o.status !== 'paid' ? ` (${o.failureMessage})` : ''}`,
    })),
  ].sort((a, b) => b.at - a.at);
  $('records').hidden = rows.length === 0;
  $('record-list').replaceChildren(...rows.slice(0, 6).map((r) => h('li', {}, h('time', { text: formatClock(r.at) }), h('span', { text: r.text }))));
  tick();
}

function tick() {
  if (view?.me.status.state !== 'held') return;
  const left = view.me.status.heldUntil - serverNow();
  $('countdown').textContent = clockText(left);
  if (left <= 0) refresh(); // 마감이 지나면 서버에 다시 묻고 08로 넘어간다
}

// ── 04 결제사 테스트 결제창 열기 ──────────────────────────────
function loadTossSdk() {
  if (window.TossPayments) return Promise.resolve(window.TossPayments);
  return new Promise((resolve, reject) => {
    const script = h('script', { src: TOSS_SDK });
    script.onload = () => resolve(window.TossPayments);
    script.onerror = () => reject(new Error('결제창 스크립트를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.'));
    document.head.append(script);
  });
}

async function onTossPay(event) {
  const button = event.currentTarget;
  button.disabled = true;
  // 금액은 보내지 않는다. 서버가 이 행사·이 사람·DB 참가비로 주문을 만들어 돌려준다.
  const r = await postJSON(`/api/meetups/${meetupId}/orders`);
  if (!r.ok || !r.body) {
    button.disabled = false;
    return showMessage(r.status === 503 ? '결제 설정이 없어 결제창을 열 수 없어요.' : '주문을 만들지 못했어요. 잠시 후 다시 시도해 주세요.', 'warn');
  }
  const res = r.body;
  if (res.outcome !== 'order_created') {
    if (res.outcome === 'already_confirmed') return replace(url.reservation(meetupId));
    if (res.outcome === 'expired' || res.outcome === 'not_held') return replace(url.expired(meetupId));
    return refresh(); // in_progress: 다른 결제를 확인하는 중 → 05로
  }
  try {
    showMessage('토스페이먼츠 테스트 결제창을 여는 중이에요…', 'info');
    const TossPayments = await loadTossSdk();
    const payment = TossPayments(res.clientKey).payment({ customerKey: TossPayments.ANONYMOUS });
    // 인증이 끝나면 successUrl로, 취소·실패하면 failUrl로 이동한다. 승인은 successUrl에서 서버가 한다.
    await payment.requestPayment({
      method: 'CARD',
      amount: { currency: 'KRW', value: res.order.amount },
      orderId: res.order.orderId,
      orderName: res.order.orderName,
      customerName: res.view.me.name,
      successUrl: `${location.origin}/payments/success`,
      failUrl: `${location.origin}/payments/fail?meetup=${meetupId}`,
    });
  } catch (err) {
    // 결제사 SDK 오류는 code·message를 함께 준다 (예: 키가 틀리면 결제창을 열지 못함)
    showMessage(`결제창을 열지 못했어요. ${err?.message ?? ''}${err?.code ? ` (${err.code})` : ''}`, 'warn');
  } finally {
    button.disabled = false;
  }
}

// ── 시연 모드: 모의 결제 ──────────────────────────────────────
async function onMockPay(result) {
  const buttons = [$('pay-success'), $('pay-fail')];
  buttons.forEach((b) => (b.disabled = true));
  const r = await postJSON(`/api/meetups/${meetupId}/pay`, { result });
  buttons.forEach((b) => (b.disabled = false));
  if (!r.ok) return showMessage('결제를 처리하지 못했어요. 잠시 후 다시 시도해 주세요.', 'warn');
  switch (r.body.outcome) {
    case 'confirmed':
    case 'already_confirmed':
      return go(url.reservation(meetupId)); // 06
    case 'payment_failed':
      showMessage('모의 결제가 실패했어요. 자리와 마감 시각은 그대로예요. 마감 전까지 다시 결제할 수 있어요.', 'warn');
      return refresh();
    case 'expired':
    case 'not_held':
      return replace(url.expired(meetupId)); // 08
    default:
      return refresh(); // in_progress → 05
  }
}
