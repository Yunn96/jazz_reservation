// 행사 목록의 "처음 내용". 서버가 시작할 때 DB에 없는 행사만 넣고(ensureCatalog),
// 화면은 언제나 DB에서 읽는다. 내용은 홈페이지 시안(moim-salon.html)의 예시를 따른다.

export const JAZZ_ID = 1; // 1~3일차부터 있던 재즈 행사. 기존 예약·결제 기록이 이 번호에 붙어 있다.
export const CONFERENCE_ID = 2;

export type ProgramItem = { time: string; title: string };

export type EventDef = {
  id: number;
  category: '재즈 살롱' | '컨퍼런스';
  title: string;
  posterText: string; // 포스터에 크게 쓰는 영문 문구 (줄바꿈은 \n)
  theme: 'jazz' | 'conf'; // 포스터 색·무늬
  beginsAt: string;
  endsAt: string;
  scheduleLabel: string; // 예전 표시용 칸(starts_at)에 넣는 문구
  venue: string;
  host: string;
  feeKrw: number;
  capacity: number;
  description: string;
  program: ProgramItem[];
  initialConfirmed: string[]; // 데모 시작 상태에서 이미 예약이 확정된 사람
};

export const CATALOG: EventDef[] = [
  {
    id: JAZZ_ID,
    category: '재즈 살롱',
    title: '금요일 밤, 재즈 살롱',
    posterText: 'Friday Night\nJazz Salon',
    theme: 'jazz',
    beginsAt: '2026-12-18T19:30:00+09:00',
    endsAt: '2026-12-18T21:00:00+09:00',
    scheduleLabel: '12.18 (금) 19:30–21:00',
    venue: '대전 · 소제동 살롱',
    host: '모이는 저녁 음악팀',
    feeKrw: 25000,
    capacity: 5,
    description:
      '어두운 조명 아래 피아노 트리오와 첫 곡을 듣습니다. 같은 선율을 세 가지 리듬으로 바꿔 들은 뒤, 둥근 테이블에 둘러앉아 오늘 기억에 남은 한 곡을 나눕니다. 재즈가 처음이어도 편하게 오세요.',
    program: [
      { time: '19:30', title: '호스트 인사와 첫 곡 감상' },
      { time: '19:45', title: '피아노 트리오 연주와 곡 해설' },
      { time: '20:35', title: '참가자들의 감상과 신청곡 이야기' },
    ],
    initialConfirmed: ['seoyeon', 'doyun', 'harin', 'taeo'], // 확정 4 / 잔여 1
  },
  {
    id: CONFERENCE_ID,
    category: '컨퍼런스',
    title: '작은 팀의 AI 제품 컨퍼런스',
    posterText: 'Small Teams\nBig Ideas',
    theme: 'conf',
    beginsAt: '2026-12-19T14:00:00+09:00',
    endsAt: '2026-12-19T16:00:00+09:00',
    scheduleLabel: '12.19 (토) 14:00–16:00',
    venue: '대전 · 유성 커뮤니티홀',
    host: '모이는 저녁 테크팀',
    feeKrw: 35000,
    capacity: 5,
    description:
      '작은 팀은 고객의 첫 질문에서 무엇을 골라 제품으로 만들까요? 개발자 두 명이 첫 출시 사례를 보여주고, 참가자와 함께 실패한 실험과 다음 선택을 이야기합니다.',
    program: [
      { time: '14:00', title: '두 팀의 제품 출시 이야기' },
      { time: '14:45', title: '제품 데모와 청중 질문' },
      { time: '15:25', title: '주제별 소그룹 대화' },
    ],
    initialConfirmed: ['harin', 'taeo'], // 확정 2 / 잔여 3
  },
];

export function findEvent(id: number): EventDef | undefined {
  return CATALOG.find((e) => e.id === id);
}
