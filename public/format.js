// 화면에 보이는 시각은 모두 한국 시간(모임 장소 기준)으로 표시한다.
const timeFormat = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function timeParts(ms) {
  const p = Object.fromEntries(timeFormat.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { hh: p.hour, mm: p.minute, ss: p.second };
}

// 19:10:00 → "19:10", 19:10:30 → "19:10:30" (초가 0이 아니면 초까지 보여준다)
export function formatDeadline(ms) {
  const { hh, mm, ss } = timeParts(ms);
  return ss === '00' ? `${hh}:${mm}` : `${hh}:${mm}:${ss}`;
}

export function deadlineText(ms) {
  return `${formatDeadline(ms)}까지 결제해 주세요`;
}

export function formatClock(ms) {
  const { hh, mm, ss } = timeParts(ms);
  return `${hh}:${mm}:${ss}`;
}

const dateFormat = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
});

// 행사 날짜 → "12.18 (금)"
export function formatEventDate(ms) {
  const p = Object.fromEntries(dateFormat.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.month}.${p.day} (${p.weekday})`;
}

// 행사 시간 → "19:30–21:00"
export function formatTimeRange(startMs, endMs) {
  const hm = (ms) => {
    const { hh, mm } = timeParts(ms);
    return `${hh}:${mm}`;
  };
  return `${hm(startMs)}–${hm(endMs)}`;
}

// 25000 → "25,000원"
export function money(krw) {
  return `${krw.toLocaleString('ko-KR')}원`;
}

// 남은 시간(밀리초) → "9:05"
export function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
