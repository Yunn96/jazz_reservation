// 08 기한 종료 화면 그리기 (두 곳에서 씀)
//   /orders/:orderId           마감이 지나 승인하지 않은 주문, 또는 마감 뒤 최종 거절이 확인된 주문
//   /meetups/:id/expired       결제를 시작하지 못하고 확보 기한이 끝남
// 현재 잔여석을 보고 남아 있으면 02, 없으면 09로 보낸다. 새 신청이 성공하면 새 10분을 받는다.
import { formatClock } from '../format.js';
import { fact, facts, h, primaryLink, render, secondLink, setScreen, sheet, stack, url } from '../ui.js';

export function renderEnded({ view, orderId = null, reason, charged }) {
  setScreen('08', '기한 종료');
  const { meetup: m, me, seats } = view;
  const deadline = me.expiredHoldUntil;
  const next = seats.remaining > 0 ? url.detail(m.id) : url.soldOut(m.id);
  render(
    sheet({
      back: { text: '모임 상세', href: url.detail(m.id) },
      eyeline: '좌석 확보 종료',
      title: '결제 기한이 지났어요',
      sub: reason,
      children: [
        facts(
          orderId ? fact('종료된 주문', h('code', { text: orderId })) : '',
          fact('행사', m.title),
          deadline ? fact('원래 마감', formatClock(deadline)) : '',
          fact('예약 확정', '없음'),
          fact('결제 청구', charged),
          fact('현재 잔여석', h('strong', { id: 'ended-remaining', text: `${seats.remaining}석` })),
        ),
        stack(
          primaryLink('현재 잔여석 확인', next, 'check-remaining'),
          secondLink('모임 목록', url.list()),
        ),
      ],
    }),
  );
}
