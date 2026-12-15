// 09 잔여석 없음  /meetups/:id/sold-out
// 상세에서 잔여석이 0이었거나, 마지막 자리 경합에서 다른 사람이 먼저 확보했을 때.
// 예약하기는 막혀 있고, 빈자리가 생기면(결제 대기 자리의 마감이 지남 등) 이 화면에서 바로 02로 갈 수 있다.
import {
  $, errorScreen, fact, facts, h, meetupView, note, query, render, replace, routeForStatus, scheduleText, secondLink,
  setScreen, sheet, stack, syncClock, url,
} from '../ui.js';

let built = false;

export async function soldOutScreen(meetupId) {
  setScreen('09', '잔여석 없음');
  const refresh = async () => {
    const r = await meetupView(meetupId);
    if (r.status === 404) return replace(url.list());
    if (!r.ok) {
      if (!built) errorScreen('서버에 연결할 수 없어요');
      return;
    }
    const view = r.body;
    syncClock(view.now);
    const elsewhere = view.me && routeForStatus(meetupId, view.me.status);
    if (elsewhere) return replace(elsewhere);
    if (!built) build(view, meetupId);
    update(view, meetupId);
  };
  await refresh();
  setInterval(refresh, 2000);
}

function build(view, meetupId) {
  built = true;
  const m = view.meetup;
  const lost = query.get('reason') === 'lost';
  render(
    sheet({
      back: { text: '모임 상세', href: url.detail(meetupId) },
      eyeline: m.category ?? '모임',
      title: '지금 신청 가능한 자리가 없어요',
      sub: lost
        ? '방금 다른 참가자가 마지막 자리를 먼저 확보했어요.'
        : '다른 참가자가 남은 좌석을 확보했거나 예약을 확정했어요.',
      children: [
        facts(
          fact('행사', m.title),
          fact('일시', scheduleText(m)),
          fact('장소', m.venue),
          fact('현재 잔여석', h('strong', { id: 'soldout-remaining' })),
        ),
        stack(h('div', { id: 'soldout-action' }), secondLink('다른 모임 보기', url.list(), 'other-meetups')),
        note('결제 대기 중인 자리는 마감 시각이 지나면 풀려요. 빈자리가 생기면 이 화면에서 바로 알려 드려요.'),
      ],
    }),
  );
}

let lastRemaining = null;

function update(view, meetupId) {
  const remaining = view.seats.remaining;
  $('soldout-remaining').textContent = `${remaining}석`;
  if (remaining === lastRemaining) return;
  lastRemaining = remaining;
  $('soldout-action').replaceChildren(
    remaining > 0
      ? h('a', { class: 'action', id: 'soldout-go', href: url.detail(meetupId), text: `빈자리가 생겼어요 · 예약하러 가기 (잔여 ${remaining}석)` })
      : h('button', { class: 'action locked', type: 'button', id: 'soldout-go', disabled: true, text: '예약하기 · 잔여 0석' }),
  );
}
