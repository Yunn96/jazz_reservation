// 10 내 예약  /me   (화면설계서에는 없고, 홈페이지 시안의 ‘내 예약’ 메뉴를 옮긴 화면)
// 행사별로 내 상태를 모아 보여 준다: 결제 대기 → 03, 결제 확인 중 → 05, 예약 확정 → 06
import { formatClock, formatEventDate } from '../format.js';
import { errorScreen, feeText, meetupList, h, primaryLink, render, setScreen, sheet, stack, syncClock, url } from '../ui.js';

let lastKey = '';

export async function mineScreen() {
  setScreen('10', '내 예약');
  await refresh();
  setInterval(refresh, 3000);
}

async function refresh() {
  const r = await meetupList();
  if (!r.ok) return lastKey ? undefined : errorScreen('서버에 연결할 수 없어요');
  syncClock(r.body.now);
  const mine = r.body.meetups.filter((m) => m.myStatus.state !== 'none');
  const key = JSON.stringify(mine.map((m) => [m.id, m.myStatus, m.myReservationNo]));
  if (key === lastKey) return;
  lastKey = key;

  render(
    sheet({
      eyeline: `${r.body.me.name}님`,
      title: '내 예약',
      sub: mine.length ? '모임마다 지금 상태와 다음에 할 일을 보여 드려요.' : '',
      children: mine.length
        ? [h('div', { class: 'tickets' }, mine.map(row))]
        : [h('p', { class: 'note', text: '접수한 예약이 아직 없어요.' }), stack(primaryLink('모임 둘러보기', url.list()))],
    }),
  );
}

function row(m) {
  const s = m.myStatus;
  const when = `${m.beginsAt ? formatEventDate(m.beginsAt) : ''} · ${m.venue}`;
  const [tag, detail, link] =
    s.state === 'held'
      ? ['결제 대기', `${formatClock(s.heldUntil)}까지 결제 · ${feeText(m)}`, ['결제 계속하기', url.checkout(m.id)]]
      : s.state === 'paying'
        ? ['결제 확인 중', '결제사 승인 결과를 확인하고 있어요', ['결과 확인', s.orderId ? url.order(s.orderId) : url.detail(m.id)]]
        : ['예약 확정', `예약번호 ${m.myReservationNo ?? '-'}`, ['예약 보기', url.reservation(m.id)]];
  return h(
    'div',
    { class: 'ticket-row', 'data-meetup': m.id },
    h('div', {}, h('p', { class: 'tag', text: tag }), h('h3', { text: m.title }), h('p', { class: 'meta', text: `${when} · ${detail}` })),
    h('a', { class: 'ghost', href: link[1], text: link[0] }),
  );
}
