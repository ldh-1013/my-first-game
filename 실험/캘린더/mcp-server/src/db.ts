import {
  isDeletedMarker,
  isValidEvent,
  type CalendarEvent,
  type DeletedMarker,
  type EventChange,
} from './event';

/**
 * D1(SQLite) 읽기·쓰기를 한곳에 모은 파일.
 *
 * ── 테이블 한 줄 = 일정 하나 (schema.sql 참고) ──
 *   id, date, time, title : 날짜 범위 검색·정렬에 쓰려고 따로 뺀 칸
 *   data                  : 일정 전체를 JSON 그대로 (앱에 돌려줄 때는 이걸 쓴다)
 *   updated_at            : 이 일정이 마지막으로 바뀐 시각 — '누가 더 나중에 고쳤나' 판정용
 *   deleted               : 1이면 지워진 흔적(툼스톤)
 *   seq                   : 서버에 기록된 순서 번호. 1, 2, 3 … 계속 커진다.
 *
 * ── seq가 왜 필요할까 ──
 * 앱은 "지난번에 seq 120까지 받았어"라고 기억해 두었다가, 다음 동기화 때
 * "121번부터 바뀐 것만 줘" 하고 묻는다. 시각(updated_at)으로 물으면 PC와 서버의 시계가
 * 조금만 어긋나도 빠지는 일정이 생기지만, 서버가 직접 매기는 번호는 어긋날 일이 없다.
 */

/** 한 번에 DB에 보낼 문장 수. D1 무료 요금제의 요청당 제한 안쪽으로 넉넉히 잡았다. */
const BATCH_SIZE = 50;

/** 다음 seq 번호 = 지금까지 가장 큰 번호 + 1. INSERT 문 안에서 바로 계산한다. */
const NEXT_SEQ = '(SELECT COALESCE(MAX(seq), 0) + 1 FROM events)';

/**
 * 살아 있는 일정을 넣거나 덮어쓴다.
 *
 * ON CONFLICT … DO UPDATE … WHERE 가 핵심이다:
 * 같은 id가 이미 있으면, 들어온 쪽의 updated_at이 '더 나중'일 때만 덮어쓴다.
 * 그래서 오래된 수정이 늦게 도착해도 최신 내용을 망가뜨리지 않는다(Last-Write-Wins).
 * ISO 시각 문자열('2026-12-11T09:00:00.000Z')은 글자 순서 = 시간 순서라 > 비교로 충분하다.
 */
const UPSERT_EVENT_SQL = `
INSERT INTO events (id, date, time, title, data, updated_at, deleted, seq)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ${NEXT_SEQ})
ON CONFLICT(id) DO UPDATE SET
  date = excluded.date,
  time = excluded.time,
  title = excluded.title,
  data = excluded.data,
  updated_at = excluded.updated_at,
  deleted = 0,
  seq = excluded.seq
WHERE excluded.updated_at > events.updated_at`;

/** 지운 흔적을 남긴다. 규칙은 위와 같다 — 지운 시각이 더 나중일 때만 덮어쓴다. */
const UPSERT_TOMBSTONE_SQL = `
INSERT INTO events (id, date, time, title, data, updated_at, deleted, seq)
VALUES (?1, '', NULL, '', ?2, ?3, 1, ${NEXT_SEQ})
ON CONFLICT(id) DO UPDATE SET
  date = '',
  time = NULL,
  title = '',
  data = excluded.data,
  updated_at = excluded.updated_at,
  deleted = 1,
  seq = excluded.seq
WHERE excluded.updated_at > events.updated_at`;

/** 시각 문자열을 항상 같은 모양(toISOString)으로 맞춘다. 읽을 수 없는 값이면 null. */
function normalizeTime(value: string): string | null {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/**
 * 변경 목록(새 일정·수정·삭제 흔적)을 DB에 반영한다.
 * 형식이 틀린 항목은 조용히 건너뛰고, 실제로 반영을 시도한 개수를 돌려준다.
 */
export async function applyChanges(db: D1Database, changes: unknown[]): Promise<number> {
  const statements: D1PreparedStatement[] = [];

  for (const change of changes) {
    if (isDeletedMarker(change)) {
      const updatedAt = normalizeTime(change.updatedAt);
      if (!updatedAt) continue;
      const marker: DeletedMarker = { id: change.id, deleted: true, updatedAt };
      statements.push(
        db.prepare(UPSERT_TOMBSTONE_SQL).bind(marker.id, JSON.stringify(marker), updatedAt),
      );
    } else if (isValidEvent(change)) {
      const updatedAt = normalizeTime(change.updatedAt);
      if (!updatedAt) continue;
      const event: CalendarEvent = { ...change, updatedAt };
      statements.push(
        db
          .prepare(UPSERT_EVENT_SQL)
          .bind(
            event.id,
            event.date,
            event.time ?? null,
            event.title,
            JSON.stringify(event),
            updatedAt,
          ),
      );
    }
  }

  // batch는 여러 문장을 한 번의 왕복으로, 순서대로 실행한다
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await db.batch(statements.slice(i, i + BATCH_SIZE));
  }
  return statements.length;
}

export interface ChangesPage {
  changes: EventChange[];
  /** 이번에 돌려준 것 중 가장 큰 seq. 다음 동기화 때 이 값을 since로 보내면 된다 */
  cursor: number;
  /** 아직 더 받을 게 남았는지 (한 번에 limit개까지만 돌려준다) */
  hasMore: boolean;
}

/** since 번호 이후에 바뀐 모든 것(삭제 흔적 포함)을 seq 순서대로 돌려준다. */
export async function changesSince(db: D1Database, since: number, limit = 500): Promise<ChangesPage> {
  // limit보다 하나 더 읽어 보면 '더 남았는지'를 따로 세지 않고도 알 수 있다
  const { results } = await db
    .prepare('SELECT data, seq FROM events WHERE seq > ?1 ORDER BY seq LIMIT ?2')
    .bind(since, limit + 1)
    .all<{ data: string; seq: number }>();

  const hasMore = results.length > limit;
  const rows = hasMore ? results.slice(0, limit) : results;
  return {
    changes: rows.map((row) => JSON.parse(row.data) as EventChange),
    cursor: rows.length > 0 ? rows[rows.length - 1].seq : since,
    hasMore,
  };
}

/** 지워지지 않은 일정 하나 */
export async function getEvent(db: D1Database, id: string): Promise<CalendarEvent | null> {
  const row = await db
    .prepare('SELECT data FROM events WHERE id = ?1 AND deleted = 0')
    .bind(id)
    .first<{ data: string }>();
  return row ? (JSON.parse(row.data) as CalendarEvent) : null;
}

/**
 * from ~ to(둘 다 포함) 사이의 일정. 날짜순, 같은 날에는 하루 종일 일정이 먼저 오고
 * 그다음 시간순이다(시간이 없으면 ''로 보고 정렬하므로 맨 앞에 온다).
 */
export async function listEvents(
  db: D1Database,
  from: string,
  to: string,
  limit = 500,
): Promise<CalendarEvent[]> {
  const { results } = await db
    .prepare(
      `SELECT data FROM events
       WHERE deleted = 0 AND date >= ?1 AND date <= ?2
       ORDER BY date, COALESCE(time, ''), title
       LIMIT ?3`,
    )
    .bind(from, to, limit)
    .all<{ data: string }>();
  return results.map((row) => JSON.parse(row.data) as CalendarEvent);
}

/** LIKE 검색에서 %, _ 는 '아무 글자'라는 특수 문자라, 사용자가 친 글자 그대로 찾도록 막아 둔다 */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 제목·메모·프로젝트 태그에 query가 들어간 일정. 날짜 범위는 선택이다. */
export async function searchEvents(
  db: D1Database,
  query: string,
  options: { from?: string; to?: string; limit: number },
): Promise<CalendarEvent[]> {
  const pattern = `%${escapeLike(query)}%`;
  const { results } = await db
    .prepare(
      `SELECT data FROM events
       WHERE deleted = 0
         AND (title LIKE ?1 ESCAPE '\\'
              OR json_extract(data, '$.memo') LIKE ?1 ESCAPE '\\'
              OR json_extract(data, '$.projectTag') LIKE ?1 ESCAPE '\\')
         AND (?2 IS NULL OR date >= ?2)
         AND (?3 IS NULL OR date <= ?3)
       ORDER BY date DESC, COALESCE(time, '')
       LIMIT ?4`,
    )
    .bind(pattern, options.from ?? null, options.to ?? null, options.limit)
    .all<{ data: string }>();
  return results.map((row) => JSON.parse(row.data) as CalendarEvent);
}
