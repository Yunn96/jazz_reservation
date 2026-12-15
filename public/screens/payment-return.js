// 결제창에서 돌아오는 주소. 머무는 화면이 아니라 서버에 알리고 바로 다음 화면으로 넘긴다.
//   /payments/success?paymentKey&orderId&amount  → 서버가 승인 요청 → /orders/:orderId (05·06·07·08)
//   /payments/fail?code&message&meetup      → 03 결제 대기로 돌아가 안내 (승인 전이라 돈 청구 없음)
import { money } from '../format.js';
import {
  callout, errorScreen, fact, facts, postJSON, primary, query, render, replace, setScreen, sheet, stack, url,
} from '../ui.js';

export async function paymentSuccessScreen() {
  setScreen('05', '결제 승인 요청');
  const orderId = query.get('orderId') ?? '';
  const paymentKey = query.get('paymentKey') ?? '';
  const amount = Number(query.get('amount'));

  render(
    sheet({
      eyeline: '결제 승인 요청 접수',
      title: '결제 결과를 확인하고 있어요',
      sub: '결제사에 승인을 요청하고 있어요. 이 화면을 닫지 말아 주세요.',
      children: [
        callout('결과를 확인할 때까지 자리를 보관해요.'),
        facts(fact('주문번호', orderId), fact('결제 요청 금액', Number.isFinite(amount) ? money(amount) : '-')),
      ],
    }),
  );

  // 이 주소를 새로고침해 같은 요청이 다시 와도, 서버는 결제사에 다시 승인하지 않고 저장된 결과를 돌려준다.
  const r = await postJSON('/api/payments/confirm', { orderId, paymentKey, amount });
  if (r.ok && r.body?.order) return replace(url.order(orderId));
  if (r.status === 404) return errorScreen('주문을 찾을 수 없어요');
  render(
    sheet({
      eyeline: '결제 승인 요청',
      title: '서버에 연결하지 못했어요',
      sub: '결제사 승인 전이라면 돈은 청구되지 않았어요. 다시 시도하면 같은 주문으로 결과를 확인해요.',
      children: [stack(primary('다시 시도', () => location.reload()))],
    }),
  );
}

export function paymentFailScreen() {
  setScreen('04', '결제창 취소');
  const meetup = query.get('meetup');
  const code = query.get('code');
  if (!/^\d{1,9}$/.test(meetup ?? '')) return replace('/');
  replace(
    url.checkout(meetup, {
      notice: code === 'PAY_PROCESS_CANCELED' ? 'canceled' : 'failed',
      code,
      message: query.get('message'),
    }),
  );
}
