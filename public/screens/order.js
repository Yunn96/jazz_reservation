// 결제사 주문의 결과 화면  /orders/:orderId
//   05 승인 결과 확인 중   승인 처리를 시작했고 결과를 아직 모름. 자리는 계속 보호. 재결제 버튼 없음.
//   06 예약 확정          → /meetups/:id/reservation 으로 넘긴다 (같은 주문을 다시 열어도 같은 예약번호)
//   07 거절 · 재시도       최종 거절이 확인됐고 원래 확보 기한이 남음 → 남은 시간 안에서 03으로
//   08 기한 종료          마감 뒤 도착해 승인하지 않았거나, 마감 뒤 거절이 확인됨
// 화면은 주문 결과를 읽기만 한다(GET). 결제사 조회는 처음 한 번과 ‘결과 다시 확인’을 누를 때만.
import { formatClock, money } from '../format.js';
import {
  $, callout, clockBox, clockText, errorScreen, fact, facts, getJSON, h, message, note, postJSON, primary,
  primaryLink, render, replace, secondLink, serverNow, setScreen, sheet, showMessage, stack, syncClock, url,
} from '../ui.js';
import { renderEnded } from './ended.js';

let orderId;
let current = null; // 마지막으로 받은 결과
let shownKey = '';
let autoChecked = false;

export async function orderScreen(id) {
  orderId = id;
  setScreen('05', '결제 결과');
  await load();
  setInterval(() => {
    // 확인 중·재시도 화면에서만 다시 읽는다 (다른 창에서 결과가 바뀐 것을 반영)
    if (current?.outcome === 'pending' || current?.outcome === 'rejected') load();
  }, 3000);
  setInterval(tick, 250);
}

async function load() {
  const r = await getJSON(`/api/orders/${encodeURIComponent(orderId)}`);
  if (r.status === 404) return unknownOrder();
  if (!r.ok) return current ? showMessage('서버에 연결할 수 없어요.', 'warn') : errorScreen('서버에 연결할 수 없어요');
  show(r.body);
}

function show(data) {
  current = data;
  const { order, view } = data;
  syncClock(view.now);
  const held = view.me.status.state === 'held';

  switch (data.outcome) {
    case 'paid':
      return replace(url.reservation(order.meetupId)); // 06
    case 'not_started':
      // 결제창에서 돌아오지 않은 주문: 아직 결제 대기 중이면 03, 아니면 08
      if (held) return replace(url.checkout(order.meetupId));
      return draw('08', () =>
        renderEnded({ view, orderId, reason: '결제창에서 결제를 마치지 않았고 확보 기한이 끝났어요.', charged: '없음 (승인 요청 전)' }),
      );
    case 'pending':
      return draw('05', () => renderPending(data));
    case 'rejected':
      if (held) return draw('07', () => renderRetry(data));
      return draw('08', () =>
        renderEnded({
          view,
          orderId,
          reason:
            data.failure?.code === 'AMOUNT_MISMATCH' || data.failure?.code === 'ALREADY_CONFIRMED' || data.failure?.code === 'PAYMENT_IN_PROGRESS'
              ? `${data.failure.message} 확보 기한도 끝났어요.`
              : '결제 거절이 확인됐고 원래 확보 기한도 끝났어요.',
          charged: '없음 (승인되지 않음)',
        }),
      );
    case 'expired':
      return draw('08', () =>
        renderEnded({ view, orderId, reason: '마감 시각이 지난 뒤에 승인 요청이 도착해, 결제사에 승인을 요청하지 않았어요.', charged: '없음 (승인 요청 안 함)' }),
      );
  }
}

// 같은 화면·같은 내용이면 다시 그리지 않는다 (누르는 중인 버튼이 사라지지 않게)
function draw(code, paint) {
  const key = `${code}|${current.view.me.status.state}|${current.failure?.code ?? ''}`;
  if (key === shownKey) return;
  shownKey = key;
  paint();
}

// ── 05 승인 결과 확인 중 ──────────────────────────────────────
function renderPending(data) {
  setScreen('05', '승인 결과 확인 중');
  const { order, view } = data;
  const name = view.me.name;
  const deadline = view.me.status.heldUntil;
  render(
    sheet({
      back: { text: '모임 상세', href: url.detail(order.meetupId) },
      eyeline: '결제 승인 요청 접수',
      title: '결제 결과를 확인하고 있어요',
      sub: '결제사에서 최종 결과를 확인하는 중이에요. 답변이 늦어지면 기존 주문을 다시 확인할 수 있어요.',
      children: [
        callout(
          `결과를 확인할 때까지 ${name}님의 자리를 보관해요.${deadline ? ` 결제 마감(${formatClock(deadline)})이 지나도 다른 분에게 넘어가지 않아요.` : ''}`,
        ),
        facts(
          fact('조회할 주문', h('code', { text: order.orderId })),
          fact('행사', view.meetup.title),
          fact('신청자 · 좌석', `${name} · 1석`),
          fact('결제 요청 금액', money(order.amount)),
        ),
        message(),
        stack(primary('결과 다시 확인', onRecheck, 'recheck')),
        note('결과를 확인하는 동안에는 다시 결제할 수 없어요. 같은 결제가 두 번 승인되지 않게 하기 위해서예요.'),
      ],
    }),
  );
  // 이 화면에 들어오면 한 번은 자동으로 결제사에 결과를 물어본다 (응답 유실 복구)
  if (!autoChecked) {
    autoChecked = true;
    onRecheck();
  }
}

async function onRecheck() {
  const button = $('recheck');
  if (button) button.disabled = true;
  showMessage('결제사에 이 주문의 결과를 묻고 있어요…', 'info');
  const r = await postJSON(`/api/payments/${encodeURIComponent(orderId)}/check`);
  if (button) button.disabled = false;
  if (!r.ok || !r.body) return showMessage('결과를 확인하지 못했어요. 잠시 후 다시 확인해 주세요.', 'warn');
  if (r.body.outcome === 'pending') {
    showMessage('아직 결제사의 최종 결과를 받지 못했어요. 자리는 그대로 보관돼요.', 'info');
  }
  show(r.body);
}

// ── 07 마감 전 최종 거절 · 재시도 ─────────────────────────────
function renderRetry(data) {
  setScreen('07', '결제 거절 · 재시도');
  const { order, view, failure } = data;
  const name = view.me.name;
  const deadline = view.me.status.heldUntil;
  render(
    sheet({
      back: { text: '모임 상세', href: url.detail(order.meetupId) },
      eyeline: '결제 실패',
      title: '결제가 승인되지 않았어요',
      sub: `${formatClock(deadline)}까지 ${name}님의 자리가 남아 있어요.`,
      children: [
        clockBox('다시 시도할 수 있는 시간', 'retry-countdown'),
        facts(
          fact('행사', view.meetup.title),
          fact('결제 금액', money(order.amount)),
          failure ? fact('거절 사유', `${failure.message} (${failure.code})`) : '',
          fact('원래 마감', formatClock(deadline)),
          fact('결제 청구', '없음 (승인되지 않음)'),
        ),
        stack(
          primaryLink('결제 다시 시도', url.checkout(order.meetupId), 'retry'),
          secondLink('모임 상세', url.detail(order.meetupId)),
        ),
      ],
    }),
  );
  tick();
}

function tick() {
  const el = $('retry-countdown');
  if (!el || current?.view.me.status.state !== 'held') return;
  const left = current.view.me.status.heldUntil - serverNow();
  el.textContent = clockText(left);
  if (left <= 0) load(); // 재시도 기한이 끝나면 08로
}

function unknownOrder() {
  setScreen('--', '주문 없음');
  render(
    sheet({
      back: { text: '모임 목록', href: url.list() },
      eyeline: '결제 결과',
      title: '주문을 찾을 수 없어요',
      sub: '주문 주소와 로그인한 계정을 확인해 주세요.',
      children: [stack(primaryLink('모임 목록', url.list()))],
    }),
  );
}
