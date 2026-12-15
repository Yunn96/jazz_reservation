// 여러 화면이 같이 쓰는 도구: DOM 만들기, 주소 만들기, 서버 시각, API 호출, 화면 틀.
// 서버에서 받은 글자는 모두 textContent로 넣는다(HTML로 해석하지 않음).
import { formatClock, formatEventDate, formatTimeRange, money } from './format.js';

export const $ = (id) => document.getElementById(id);
export const query = new URLSearchParams(location.search);
export let member = null;
export let demo = false;

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false || child === '') continue;
    el.append(typeof child === 'string' || typeof child === 'number' ? String(child) : child);
  }
  return el;
}

// ── 주소 (화면설계서 번호) ─────────────────────────────────────
const withQuery = (path, params) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `${path}?${s}` : path;
};
export const url = {
  list: () => '/',
  detail: id => `/meetups/${id}`,
  checkout: (id, extra = {}) => withQuery(`/meetups/${id}/checkout`, extra),
  order: orderId => `/orders/${encodeURIComponent(orderId)}`,
  reservation: id => `/meetups/${id}/reservation`,
  expired: id => `/meetups/${id}/expired`,
  soldOut: (id, extra = {}) => withQuery(`/meetups/${id}/sold-out`, extra),
  mine: () => '/me',
  login: (next = '/') => withQuery('/login', { next }),
  register: (next = '/') => withQuery('/register', { next }),
};

// 다른 화면으로 가기. replace는 뒤로 가기에 지금 화면을 남기지 않는다(자동으로 넘어갈 때 사용).
export const go = (href) => location.assign(href);
export const replace = (href) => location.replace(href);

// 서버가 확인한 세션만 머리글에 표시한다. 다른 탭의 로그인·로그아웃도 반영한다.
const changes = typeof BroadcastChannel === 'function' ? new BroadcastChannel('jazz-auth') : null;
if (changes) changes.onmessage = () => location.reload();
export const notifyAuthChange = () => changes?.postMessage('changed');

export function showSession(session) {
  member = session.user;
  demo = session.demo;
  $('whoami').hidden = false;
  $('demo-badge').hidden = !demo;
  $('nav-mine').hidden = !member;
  $('who-name').hidden = !member;
  $('logout').hidden = !member;
  $('login').hidden = !!member;
  $('login').href = url.login(location.pathname);
  if (!member) return;
  $('who-name').textContent = `${member.name}님${demo && member.role === 'admin' ? ' · 관리자' : ''}`;
  $('logout').onclick = async () => {
    $('logout').disabled = true;
    const result = await postJSON('/api/auth/logout');
    $('logout').disabled = false;
    if (!result.ok) return alert('로그아웃하지 못했어요. 연결 상태를 확인하고 다시 시도해 주세요.');
    notifyAuthChange();
    replace('/');
  };
}

// ── 서버 시각 ────────────────────────────────────────────────
// 마감·남은 시간은 언제나 서버 시각 기준으로 센다. 브라우저 시계가 틀려도 같은 값이 보이게 한다.
let clockOffset = 0;
export const syncClock = (serverNowMs) => {
  clockOffset = serverNowMs - Date.now();
};
export const serverNow = () => Date.now() + clockOffset;
export function startClock() {
  const tick = () => {
    const el = $('server-time');
    if (el) el.textContent = formatClock(serverNow());
  };
  tick();
  setInterval(tick, 250);
}

// ── API ──────────────────────────────────────────────────────
async function request(path, options) {
  try {
    const res = await fetch(path, { cache: 'no-store', ...options });
    const body = await res.json().catch(() => null);
    if (res.status === 401 && body?.error === 'login_required') location.reload();
    return { status: res.status, ok: res.ok, body };
  } catch {
    return { status: 0, ok: false, body: null };
  }
}
export const getJSON = path => request(path);
export const postJSON = (path, data = {}) => request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
});
export const meetupList = () => getJSON(member ? '/api/meetups' : '/api/public/meetups');
export const meetupView = id => getJSON(member ? `/api/meetups/${id}` : `/api/public/meetups/${id}`);

// ── 화면 틀 ──────────────────────────────────────────────────
// 화면 번호는 <body data-screen>에 남긴다. (화면설계서와 맞춰 보거나 점검할 때 사용)
export function setScreen(code, title) {
  document.body.dataset.screen = code;
  document.title = `${title} · 모이는 저녁`;
}
export function render(...nodes) {
  $('screen').replaceChildren(...nodes);
}

// 03·05~10 화면의 공통 틀: 돌아가기 → 작은 제목 → 큰 제목 → 설명 → 내용
export function sheet({ back, eyeline, title, sub, children = [] }) {
  return h(
    'section',
    { class: 'sheet' },
    back ? h('a', { class: 'back', href: back.href, text: `← ${back.text}` }) : '',
    h('span', { class: 'eyeline', text: eyeline }),
    h('h1', { id: 'sheet-title', text: title }),
    sub ? h('p', { class: 'sub', id: 'sheet-sub', text: sub }) : '',
    ...children,
  );
}

export const fact = (label, ...value) => h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', {}, ...value));
export const facts = (...rows) => h('dl', { class: 'facts' }, ...rows);
export const clockBox = (label, id) => h('div', { class: 'clock' }, h('span', { text: label }), h('b', { id, text: '--:--' }));
export const ticket = (label, value) => h('div', { class: 'ticket' }, h('span', { text: label }), h('b', { id: 'ticket-no', text: value }));
export const callout = (text) => h('p', { class: 'callout', text });
export const note = (text, id) => h('p', { class: 'note', id, text });
export const stack = (...buttons) => h('div', { class: 'stack' }, ...buttons);
export const primary = (text, onclick, id) => h('button', { class: 'action', type: 'button', id, text, onclick });
export const primaryLink = (text, href, id) => h('a', { class: 'action', href, id, text });
export const secondLink = (text, href, id) => h('a', { class: 'ghost', href, id, text });

// 알림 한 줄. tone: ok / warn / info
export function message(id = 'message') {
  return h('p', { class: 'message', id, role: 'status', hidden: true });
}
export function showMessage(text, tone = 'info', id = 'message') {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.dataset.tone = tone;
  el.hidden = !text;
}

export function errorScreen(text, back = { text: '모임 목록', href: url.list() }) {
  setScreen('--', '연결 오류');
  render(sheet({ back, eyeline: '모이는 저녁', title: text, sub: '잠시 후 이 화면을 새로고침해 주세요.' }));
}

// ── 행사 표시 ────────────────────────────────────────────────
export function lines(text, separator) {
  return text.split(separator).flatMap((line, i) => (i === 0 ? [line] : [h('br'), line]));
}
export function poster(m, extra = '') {
  return h('div', { class: `poster ${m.theme ?? 'jazz'} ${extra}`.trim(), 'aria-hidden': 'true' }, h('b', {}, lines(m.posterText ?? m.title, '\n')));
}
export const scheduleText = (m) => (m.beginsAt ? `${formatEventDate(m.beginsAt)} ${formatTimeRange(m.beginsAt, m.endsAt)}` : m.startsAt ?? '');
export const feeText = (m) => (m.fee === null || m.fee === undefined ? '-' : money(m.fee));

// 카드·상세에 붙는 상태 꼬리표: "결제 대기 · 잔여 0석"
export function statusTag(myStatus, seats) {
  const mine = { held: '결제 대기', paying: '결제 확인 중', confirmed: '예약 확정' }[myStatus.state];
  const left = seats.remaining > 0 ? `잔여 ${seats.remaining}석` : '잔여 0석 · 매진';
  return mine ? `${mine} · ${left}` : left;
}

// 남은 시간 → "09:59" (화면설계서의 큰 시계 모양)
export function clockText(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// 내 상태에 맞는 화면으로 보내기. 지금 화면이 맞으면 false.
//   held → 03, paying → 05(주문), confirmed → 06
export function routeForStatus(meetupId, status) {
  if (status.state === 'held') return url.checkout(meetupId);
  if (status.state === 'paying' && status.orderId) return url.order(status.orderId);
  if (status.state === 'confirmed') return url.reservation(meetupId);
  return null;
}
