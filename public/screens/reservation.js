// 06 예약 확정  /meetups/:id/reservation
// 예약번호는 이미 확정된 좌석에서 읽기만 한다. 이 화면을 다시 열어도 승인 건수와 확정 좌석 수는 늘지 않는다.
import { money } from '../format.js';
import {
  errorScreen, fact, facts, feeText, h, meetupView, note, primaryLink, render, replace, routeForStatus, scheduleText,
  secondLink, setScreen, sheet, stack, syncClock, ticket, url,
} from '../ui.js';

export async function reservationScreen(meetupId) {
  setScreen('06', '예약 확정');
  const r = await meetupView(meetupId);
  if (r.status === 404) return replace(url.list());
  if (!r.ok) return errorScreen('서버에 연결할 수 없어요', { text: '모임 상세', href: url.detail(meetupId) });
  const view = r.body;
  syncClock(view.now);
  const { meetup: m, me } = view;
  if (me.status.state !== 'confirmed') return replace(routeForStatus(meetupId, me.status) ?? url.detail(meetupId));

  // 결제 방법: 결제사 승인 주문이 있으면 그 금액과 주문번호, 시연 모드 모의 결제로 확정됐으면 그렇게 적는다.
  const paidOrder = me.orders.find((o) => o.status === 'paid');
  const mockPaid = me.payments.find((p) => p.outcome === 'confirmed');
  const method = paidOrder ? '카드 · 토스페이먼츠 테스트' : mockPaid ? '모의 결제 (시연 모드)' : '-';

  render(
    sheet({
      eyeline: '예약 완료',
      title: '예약이 확정됐어요',
      sub: `${m.title} · ${me.name} 1명`,
      children: [
        ticket('예약번호', me.reservationNo ?? '-'),
        facts(
          fact('행사', m.title),
          fact('일시', scheduleText(m)),
          fact('장소', m.venue),
          fact('인원', '1명'),
          fact(paidOrder ? '승인 금액' : '결제 금액', paidOrder ? money(paidOrder.amount) : feeText(m)),
          fact('결제 방법', method),
          paidOrder ? fact('주문번호', h('code', { text: paidOrder.orderId })) : '',
        ),
        note('이 화면을 다시 열거나 새로고침해도 같은 예약번호가 보여요.'),
        stack(primaryLink('모임 목록으로', url.list(), 'to-list'), secondLink('내 예약', url.mine(), 'to-mine')),
      ],
    }),
  );
}
