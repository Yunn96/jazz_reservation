// 01 모임 목록  /
// 행사명·일정·장소·참가비·행사별 잔여석. 카드를 누르면 02 상세로, 잔여석이 0이면 09로 간다.
import { formatEventDate } from '../format.js';
import { feeText, meetupList, h, poster, render, scheduleText, setScreen, statusTag, syncClock, url, errorScreen } from '../ui.js';

const KINDS = ['전체', '재즈 살롱', '컨퍼런스'];
let list = null;
let listKey = '';
let filter = '전체';

export async function listScreen() {
  setScreen('01', '모임 목록');
  await refresh();
  setInterval(refresh, 2000); // 다른 사람의 신청이 내 목록에도 반영되도록
}

async function refresh() {
  const r = await meetupList();
  if (!r.ok) {
    if (!list) errorScreen('서버에 연결할 수 없어요');
    return;
  }
  syncClock(r.body.now);
  const key = JSON.stringify(r.body.meetups); // 바뀐 게 없으면 다시 그리지 않는다
  if (key === listKey) return;
  list = r.body;
  listKey = key;
  draw();
}

// 카드가 가는 곳: 잔여석이 없고 내 자리도 없으면 09, 그 밖에는 02
const cardHref = (m) => (m.seats.remaining === 0 && m.myStatus.state === 'none' ? url.soldOut(m.id) : url.detail(m.id));

function draw() {
  const meetups = list.meetups;
  const featured = meetups.find((m) => m.category === '재즈 살롱') ?? meetups[0];
  const chosen = meetups.filter((m) => filter === '전체' || m.category === filter);

  render(
    featured ? hero(featured) : '',
    h(
      'div',
      { class: 'listhead' },
      h('h2', { text: '다가오는 모임' }),
      h(
        'div',
        { class: 'filters', 'aria-label': '모임 종류' },
        KINDS.map((kind) =>
          h('button', {
            class: 'filter',
            type: 'button',
            'aria-pressed': String(filter === kind),
            text: kind,
            onclick: () => {
              filter = kind;
              draw();
            },
          }),
        ),
      ),
    ),
    h('div', { class: 'cards' }, chosen.map(card)),
  );
}

function hero(m) {
  const month = m.beginsAt ? `${new Date(m.beginsAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'long' })}의 ` : '';
  return h(
    'section',
    { class: 'hero' },
    h(
      'div',
      { class: 'heroText' },
      h('p', { class: 'eyebrow', text: `${month}${m.category ?? ''}` }),
      h('h1', {}, m.title.split(', ').flatMap((part, i) => (i === 0 ? [part] : [',', h('br'), part]))),
      h('p', { text: `${scheduleText(m)} · ${m.venue} · ${statusTag(m.myStatus, m.seats)}` }),
      h('a', { class: 'action', href: cardHref(m), text: '모임 자세히 보기 →' }),
    ),
    poster(m),
  );
}

function card(m) {
  const soldOut = m.seats.remaining === 0 && m.myStatus.state === 'none';
  return h(
    'a',
    { class: 'card', href: cardHref(m), 'data-meetup': m.id },
    poster(m),
    h('p', { class: `tag${soldOut ? ' soldout' : ''}`, text: `${m.category ?? '모임'} · ${statusTag(m.myStatus, m.seats)}` }),
    h('h3', { text: m.title }),
    h('p', { class: 'meta', text: `${m.beginsAt ? formatEventDate(m.beginsAt) : ''} · ${m.venue}` }),
    h('p', { text: feeText(m) }),
  );
}
