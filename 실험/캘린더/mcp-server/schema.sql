-- 일정 테이블. 처음 한 번만 실행하면 된다:
--   npx wrangler d1 execute my-calendar --remote --file=schema.sql
-- 열 설명은 src/db.ts 맨 위 주석에 있다.
CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,
  date       TEXT NOT NULL,           -- 'YYYY-MM-DD' (지운 흔적이면 '')
  time       TEXT,                    -- 'HH:MM' 또는 NULL(하루 종일)
  title      TEXT NOT NULL,
  data       TEXT NOT NULL,           -- 일정 전체 JSON
  updated_at TEXT NOT NULL,           -- 마지막 수정 시각(ISO). 더 나중 것이 이긴다
  deleted    INTEGER NOT NULL DEFAULT 0,
  seq        INTEGER NOT NULL         -- 서버 기록 순서. 동기화 커서로 쓴다
);

-- 날짜 범위로 찾을 때(list_events) 빠르게
CREATE INDEX IF NOT EXISTS idx_events_date ON events (deleted, date);
-- '몇 번 이후 바뀐 것'을 찾을 때와 다음 번호(MAX)를 구할 때 빠르게
CREATE INDEX IF NOT EXISTS idx_events_seq ON events (seq);
