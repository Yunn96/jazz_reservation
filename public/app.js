// 화면 고르기 (화면설계서 번호 → 화면 파일)
//   01 /                          screens/list.js         모임 목록
//   02 /meetups/:id               screens/detail.js       행사 상세
//   03 /meetups/:id/checkout      screens/checkout.js     좌석 확보 · 결제 대기 (04 결제사 테스트 결제창을 여는 곳)
//      /payments/success · fail   screens/payment-return.js  결제창에서 돌아오는 주소
//   05·07·08 /orders/:orderId     screens/order.js        승인 확인 중 · 거절 후 재시도 · 기한 종료
//   06 /meetups/:id/reservation   screens/reservation.js  예약 확정
//   08 /meetups/:id/expired       screens/expired.js      결제 없이 확보 기한이 끝남
//   09 /meetups/:id/sold-out      screens/sold-out.js     잔여석 없음
//   10 /me                        screens/mine.js         내 예약
// 행사 내용과 예약 상태는 모두 서버 API에서 받는다. 이 파일들에는 행사 데이터가 없다.
import { authScreen } from './screens/auth.js';
import { errorScreen, getJSON, member, query, showSession, startClock } from './ui.js';
import { listScreen } from './screens/list.js';
import { detailScreen } from './screens/detail.js';
import { checkoutScreen } from './screens/checkout.js';
import { paymentFailScreen, paymentSuccessScreen } from './screens/payment-return.js';
import { orderScreen } from './screens/order.js';
import { reservationScreen } from './screens/reservation.js';
import { expiredScreen } from './screens/expired.js';
import { soldOutScreen } from './screens/sold-out.js';
import { mineScreen } from './screens/mine.js';

// 세 번째 값이 true인 화면만 비회원에게 공개한다.
const ROUTES = [
  [/^\/$/, () => listScreen(), true],
  [/^\/meetups\/(\d+)\/?$/, (m) => detailScreen(Number(m[1])), true],
  [/^\/meetups\/(\d+)\/sold-out\/?$/, (m) => soldOutScreen(Number(m[1])), true],
  [/^\/meetups\/(\d+)\/checkout\/?$/, (m) => checkoutScreen(Number(m[1]))],
  [/^\/meetups\/(\d+)\/reservation\/?$/, (m) => reservationScreen(Number(m[1]))],
  [/^\/meetups\/(\d+)\/expired\/?$/, (m) => expiredScreen(Number(m[1]))],
  [/^\/me\/?$/, () => mineScreen()],
  [/^\/orders\/([a-zA-Z0-9_=-]+)\/?$/, (m) => orderScreen(m[1])],
  [/^\/payments\/success\/?$/, () => paymentSuccessScreen()],
  [/^\/payments\/fail\/?$/, () => paymentFailScreen()],
];

async function start() {
  startClock();
  // 이전 시연 링크를 열어도 현재 로그인 계정은 바뀌지 않는다.
  if (query.has('user')) {
    query.delete('user');
    history.replaceState(null, '', location.pathname + (query.size ? `?${query}` : ''));
  }
  const session = await getJSON('/api/auth/session');
  if (!session.ok || !session.body) return errorScreen('로그인 상태를 확인하지 못했어요');
  showSession(session.body);
  const path = location.pathname;
  if (/^\/(login|register)\/?$/.test(path)) {
    if (member) return location.replace('/');
    return authScreen({ register: path.startsWith('/register') });
  }
  const route = ROUTES.find(([pattern]) => pattern.test(path));
  if (!route) return location.replace('/');
  const [pattern, screen, isPublic] = route;
  // 결제에서 돌아오는 도중 세션이 끝나도 다른 주소로 결제 정보를 복사하지 않는다.
  if (!member && !isPublic) return authScreen({ resume: true });
  await screen(path.match(pattern));
}
window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
start();
