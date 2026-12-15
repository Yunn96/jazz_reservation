// 08 기한 종료  /meetups/:id/expired
// 결제를 시작하지 못하고(또는 결제창에서 돌아오지 않고) 확보 기한이 끝났을 때. 03에서 마감이 지나면 이 화면으로 온다.
import { errorScreen, meetupView, replace, routeForStatus, setScreen, syncClock, url } from '../ui.js';
import { renderEnded } from './ended.js';

export async function expiredScreen(meetupId) {
  setScreen('08', '기한 종료');
  let lastKey = '';
  const draw = async () => {
    const r = await meetupView(meetupId);
    if (r.status === 404) return replace(url.list());
    if (!r.ok) return errorScreen('서버에 연결할 수 없어요', { text: '모임 상세', href: url.detail(meetupId) });
    const view = r.body;
    syncClock(view.now);
    // 아직 내 자리가 살아 있으면(다른 창에서 다시 신청 등) 맞는 화면으로
    const elsewhere = routeForStatus(meetupId, view.me.status);
    if (elsewhere) return replace(elsewhere);
    const key = `${view.seats.remaining}|${view.me.expiredHoldUntil}`; // 바뀐 게 없으면 다시 그리지 않는다
    if (key === lastKey) return;
    lastKey = key;
    renderEnded({
      view,
      reason: view.me.expiredHoldUntil
        ? '마감까지 결제를 마치지 못해 임시 확보가 끝났어요.'
        : '확보한 자리가 없거나, 확보 기한이 끝나 다른 분이 자리를 가져갔어요.',
      charged: '없음',
    });
  };
  await draw();
  setInterval(draw, 3000); // 현재 잔여석을 따라 버튼이 02·09 중 맞는 곳을 가리키게
}
