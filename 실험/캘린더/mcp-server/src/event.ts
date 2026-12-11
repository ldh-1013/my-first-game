/**
 * 일정(CalendarEvent)의 모양과 검사 함수 — 서버 쪽 사본.
 *
 * 앱의 src/types/event.ts, src/utils/storage.ts의 isValidEvent와 같은 규칙이다.
 * 앱 코드를 그대로 import하지 않고 따로 둔 이유: 앱의 storage.ts는 localStorage·날씨 같은
 * 브라우저 전용 코드까지 함께 끌고 와서, Workers에서 번들하면 필요 없는 코드가 섞인다.
 * 대신 앱의 일정 필드가 바뀌면 이 파일도 같이 고쳐야 한다는 점을 기억해 두자.
 */

export type EventCategory = 'work' | 'personal' | 'important' | 'idea' | 'custom';

export const CATEGORIES: EventCategory[] = ['work', 'personal', 'important', 'idea', 'custom'];

export const CATEGORY_LABELS: Record<EventCategory, string> = {
  work: '업무',
  personal: '개인',
  important: '중요',
  idea: '아이디어',
  custom: '직접 지정',
};

export interface CalendarEvent {
  id: string;
  date: string; // 'YYYY-MM-DD'
  time?: string; // 'HH:MM', 없으면 하루 종일 일정
  title: string;
  memo?: string;
  category: EventCategory;
  color?: string;
  projectTag?: string;
  isSealed?: boolean;
  sealedUntil?: string;
  completed?: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * 지워진 일정의 흔적(툼스톤).
 *
 * 일정을 지울 때 DB에서 행을 그냥 없애 버리면, 아직 그 일정을 들고 있는 다른 기기(앱)는
 * "서버에 없으니 새로 올려야겠다"고 착각해 되살려 버린다. 그래서 '언제 지워졌는지'를
 * 남겨 두고, 동기화할 때 이 흔적을 받은 쪽도 자기 사본을 지우게 한다.
 */
export interface DeletedMarker {
  id: string;
  deleted: true;
  updatedAt: string; // 지운 시각
}

/** 동기화로 오가는 변경 한 건: 살아 있는 일정이거나, 지워진 흔적이거나 */
export type EventChange = CalendarEvent | DeletedMarker;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 'YYYY-MM-DD' 모양이면서 실제로 있는 날짜인지 (2월 30일 같은 건 거른다) */
export function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export function isTimeKey(value: unknown): value is string {
  return typeof value === 'string' && TIME_RE.test(value);
}

/** 앱의 isValidEvent와 같은 검사. 앱이 보낸 데이터도 믿지 않고 한 번 더 확인한다. */
export function isValidEvent(value: unknown): value is CalendarEvent {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    e.id.length > 0 &&
    e.id.length <= 100 &&
    isDateKey(e.date) &&
    (e.time === undefined || isTimeKey(e.time)) &&
    typeof e.title === 'string' &&
    e.title.length <= 500 &&
    (e.memo === undefined || (typeof e.memo === 'string' && e.memo.length <= 10_000)) &&
    CATEGORIES.includes(e.category as EventCategory) &&
    (e.color === undefined || typeof e.color === 'string') &&
    (e.projectTag === undefined || typeof e.projectTag === 'string') &&
    (e.isSealed === undefined || typeof e.isSealed === 'boolean') &&
    (e.sealedUntil === undefined || isDateKey(e.sealedUntil)) &&
    (e.completed === undefined || typeof e.completed === 'boolean') &&
    typeof e.createdAt === 'string' &&
    typeof e.updatedAt === 'string'
  );
}

export function isDeletedMarker(value: unknown): value is DeletedMarker {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  return (
    typeof d.id === 'string' &&
    d.id.length > 0 &&
    d.id.length <= 100 &&
    d.deleted === true &&
    typeof d.updatedAt === 'string'
  );
}

/** 앱의 isLocked와 같다: 봉인된 타임캡슐이 아직 열릴 날이 안 됐는지 */
export function isLocked(event: CalendarEvent, todayKey: string): boolean {
  return Boolean(event.isSealed && event.sealedUntil && todayKey < event.sealedUntil);
}

/**
 * 오늘 날짜('YYYY-MM-DD')를 사용자의 시간대 기준으로 구한다.
 * Workers는 UTC로 돌아서 그냥 new Date()를 쓰면 한국 시간 새벽 0~9시에 하루가 어긋난다.
 * 'en-CA' 로케일은 날짜를 YYYY-MM-DD 모양으로 찍어 줘서 따로 조립할 필요가 없다.
 */
export function todayKeyIn(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}
