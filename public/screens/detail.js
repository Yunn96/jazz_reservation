// 02 행사 상세  /meetups/:id
// 소개·프로그램·일시·장소·호스트·정원·참가비·잔여석. 예약하기 → 서버가 확보하면 03, 경합에서 지면 09.
// 상세를 열어 보는 것만으로는 좌석 수가 바뀌지 않는다.
import { formatClock, formatEventDate, formatTimeRange } from '../format.js';
import {
  $, clockText, fact, feeText, go, h, meetupView, message, postJSON, poster, render, routeForStatus,
  serverNow, setScreen, showMessage, statusTag, syncClock, url, member, errorScreen,
} from '../ui.js';

let meetupId;
let view = null;
let built = false;

export async function detailScreen(id) {
  meetupId = id;
  setScreen('02', '행사 상세');
  await refresh();
  setInterval(refresh, 2000);
  setInterval(tick, 250);
}

async function refresh() {
  const r = await meetupView(meetupId);
  if (r.status === 404) return missing();
  if (!r.ok) {
    if (!built) errorScreen('서버에 연결할 수 없어요');
    else showMessage('서버에 연결할 수 없어요.', 'warn');
    return;
  }
  view = r.body;
  syncClock(view.now);
  if (!built) build(view.meetup);
  update();
}

function missing() {
  render(
    h('a', { class: 'back', href: url.list(), text: '← 모임 목록' }),
    h('section', { class: 'sheet' }, h('h1', { text: '찾는 모임이 없어요' }), h('p', { class: 'sub', text: '목록에서 다른 모임을 골라 주세요.' })),
  );
}

// 행사 정보처럼 바뀌지 않는 부분은 처음 한 번만 그린다.
function build(m) {
  built = true;
  document.title = `${m.title} · 모이는 저녁`;
  render(
    h('a', { class: 'back', href: url.list(), text: '← 모임 목록' }),
    h(
      'div',
      { class: 'detail' },
      h(
        'section',
        {},
        poster(m),
        h('p', { class: 'tag', text: m.category ?? '모임' }),
        h('h1', { text: m.title }),
        h('p', { text: m.description }),
        h('h2', { text: '이날의 프로그램' }),
        m.program.map((item) => h('div', { class: 'row' }, h('strong', { text: item.time }), h('span', { text: item.title }))),
      ),
      h(
        'aside',
        { class: 'panel' },
        h('p', { class: 'tag', id: 'status-tag' }),
        h('h2', { text: '참가 안내' }),
        h(
          'dl',
          { class: 'facts' },
          fact('일정', m.beginsAt ? formatEventDate(m.beginsAt) : m.startsAt, m.beginsAt ? h('br') : '', m.beginsAt ? formatTimeRange(m.beginsAt, m.endsAt) : ''),
          fact('장소', m.venue),
          m.host ? fact('호스트', m.host) : '',
          fact('모집 정원', `${m.capacity}명`),
          fact('1인 참가비', feeText(m)),
          fact('잔여석', h('strong', { id: 'remaining' }), '석'),
        ),
        h('ol', { id: 'seat-dots', class: 'dots', 'aria-label': '좌석' }),
        h(
          'p',
          { class: 'legend' },
          h('span', {}, h('i', { class: 'dot confirmed' }), '확정 ', h('b', { id: 'confirmed' })),
          h('span', {}, h('i', { class: 'dot held' }), '결제 대기 ', h('b', { id: 'held' })),
          h('span', {}, h('i', { class: 'dot free' }), '빈자리 ', h('b', { id: 'free' })),
        ),
        h('div', { id: 'cta', class: 'stack' }),
        message(),
      ),
    ),
    h(
      'div',
      { class: 'detail-foot' },
      h(
        'div',
        { id: 'demo-tools', class: 'demo-tools', hidden: true },
        h('strong', { text: '시연 모드' }),
        h('span', { text: '확보 시간' }),
        h('button', { class: 'filter', type: 'button', 'data-hold': '600', text: '10분', onclick: () => onHoldTime(600) }),
        h('button', { class: 'filter', type: 'button', 'data-hold': '30', text: '30초', onclick: () => onHoldTime(30) }),
      ),
      h('button', { id: 'reset', class: 'link', hidden: true, type: 'button', text: '이 모임만 데모 초기화', onclick: onReset }),
    ),
  );
}

let ctaKey = '';

function update() {
  const { seats, me = null, settings } = view;
  const status = me?.status ?? { state: 'none' };
  $('status-tag').textContent = statusTag(status, seats);
  $('remaining').textContent = seats.remaining;
  $('confirmed').textContent = seats.confirmed;
  $('held').textContent = seats.held;
  $('free').textContent = seats.remaining;
  dots(seats, status.state === 'held' || status.state === 'paying');

  const canManage = settings?.demo && member?.role === 'admin';
  $('demo-tools').hidden = !canManage;
  $('reset').hidden = !canManage;
  for (const b of document.querySelectorAll('[data-hold]')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.hold) === settings?.holdSeconds));
  }

  // 버튼 영역은 상태가 바뀔 때만 다시 그린다 (누르는 중인 버튼이 사라지지 않게)
  const key = `${status.state}|${seats.remaining > 0}|${me?.reservationNo}|${settings?.holdSeconds}`;
  if (key !== ctaKey) {
    ctaKey = key;
    $('cta').replaceChildren(...ctaFor(me, seats, settings));
  }
  tick();
}

const holdText = (seconds) => (seconds % 60 === 0 ? `${seconds / 60}분` : `${seconds}초`);

// 내 상태에 맞는 버튼. 결제와 결과 확인은 각자의 화면(03·05·06)에서 한다.
function ctaFor(me, seats, settings) {
  if (!me) {
    return [seats.remaining > 0
      ? h('a', { class: 'action', href: url.login(url.detail(meetupId)), text: '로그인하고 예약하기' })
      : h('a', { class: 'ghost', href: url.list(), text: '매진 · 다른 모임 보기' })];
  }
  const s = me.status;
  if (s.state === 'held') {
    return [
      h('a', { class: 'action', id: 'go-checkout', href: url.checkout(meetupId), text: '결제 계속하기' }),
      h('p', { class: 'hint', id: 'cta-hint' }),
    ];
  }
  if (s.state === 'paying') {
    return [
      h('a', { class: 'action', id: 'go-order', href: s.orderId ? url.order(s.orderId) : url.checkout(meetupId), text: '결제 결과 확인' }),
      h('p', { class: 'hint', text: '결제사 승인 결과를 확인하는 중이에요. 결과가 나올 때까지 이 자리는 내 자리로 보관돼요.' }),
    ];
  }
  if (s.state === 'confirmed') {
    return [
      h('p', { class: 'reservation-no', id: 'reservation-no', text: me.reservationNo ? `예약 확정 · ${me.reservationNo}` : '예약 확정' }),
      h('a', { class: 'action', id: 'go-reservation', href: url.reservation(meetupId), text: '예약 확인' }),
    ];
  }
  if (seats.remaining === 0) {
    return [
      h('button', { class: 'action locked', type: 'button', id: 'apply', disabled: true, text: '예약하기 · 잔여 0석' }),
      h('a', { class: 'ghost', href: url.list(), text: '다른 모임 보기' }),
      h('p', { class: 'hint', text: '결제 대기 중인 자리는 마감 시각이 지나야 풀려요.' }),
    ];
  }
  return [
    h('button', { class: 'action', type: 'button', id: 'apply', text: '예약하기', onclick: onApply }),
    h('p', { class: 'hint', text: `예약하기를 누르면 ${holdText(settings.holdSeconds)} 동안 자리를 잡아 두고 결제할 수 있어요.` }),
  ];
}

function dots(seats, iHoldOne) {
  const dot = (kind, label) => h('li', { class: `dot ${kind}`, title: label, 'aria-label': label });
  $('seat-dots').replaceChildren(
    ...Array.from({ length: seats.confirmed }, () => dot('confirmed', '확정')),
    ...Array.from({ length: seats.held }, (_, i) => (iHoldOne && i === 0 ? dot('held mine', '내가 확보한 자리') : dot('held', '결제 대기'))),
    ...Array.from({ length: seats.remaining }, () => dot('free', '빈자리')),
  );
}

function tick() {
  const s = view?.me?.status;
  const hint = $('cta-hint');
  if (s?.state === 'held' && hint) {
    hint.textContent = `${formatClock(s.heldUntil)}까지 결제해 주세요 · 남은 시간 ${clockText(s.heldUntil - serverNow())}`;
    if (s.heldUntil - serverNow() <= 0) refresh();
  }
}

async function onApply(event) {
  const button = event.currentTarget;
  button.disabled = true;
  const r = await postJSON(`/api/meetups/${meetupId}/apply`);
  if (!r.ok) {
    button.disabled = false;
    return showMessage('신청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.', 'warn');
  }
  switch (r.body.outcome) {
    case 'held':
    case 'already_held':
      return go(routeForStatus(meetupId, r.body.view.me.status) ?? url.checkout(meetupId)); // 03 (결제 확인 중이면 05)
    case 'sold_out':
      return go(url.soldOut(meetupId, { reason: 'lost' })); // 09: 마지막 자리 경합에서 짐
    case 'already_confirmed':
      return go(url.reservation(meetupId)); // 06
  }
}

async function onHoldTime(seconds) {
  const r = await postJSON('/api/demo/hold-time', { seconds });
  if (r.ok) showMessage(`다음 확보부터 ${holdText(seconds)} 동안 자리를 잡아 둬요. (이미 잡은 자리의 마감은 그대로)`, 'info');
  await refresh();
}

async function onReset() {
  if (!confirm(`‘${view.meetup.title}’만 처음 상태로 되돌릴까요? 이 모임의 확보와 결제 기록이 지워지고, 다른 모임은 그대로예요.`)) return;
  const r = await postJSON(`/api/meetups/${meetupId}/demo/reset`);
  if (!r.ok) return showMessage('시연 초기화 권한과 연결 상태를 확인해 주세요.', 'warn');
  showMessage('', 'info');
  ctaKey = '';
  await refresh();
}
