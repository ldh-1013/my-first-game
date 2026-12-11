import { create } from 'zustand';
import { useCalendarStore } from '../store/calendarStore';
import { getNow } from '../store/clock';
import type { CalendarEvent } from '../types/event';
import { isValidEvent } from './storage';

/**
 * 서버 동기화 — 앱의 일정을 MCP 서버(Cloudflare Workers)와 주고받는다.
 *
 * 왜 필요한가: 일정은 원래 이 기기의 localStorage에만 있어서 Claude(서버)가 볼 수 없다.
 * 그래서 서버에 사본을 두고, 앱과 서버가 서로 바뀐 것만 주고받는다.
 *
 * ── 기본 원칙 ──
 * 1. localStorage가 여전히 앱의 '진짜 저장소'다. 서버가 꺼져 있거나 인터넷이 끊겨도
 *    앱은 예전처럼 똑같이 동작한다. 동기화를 켜지 않은 사람에게는 이 파일이 아무 일도 안 한다.
 * 2. 바뀐 일정은 먼저 '보낼 목록(outbox)'에 쌓아 두고(localStorage에도 저장), 보내는 데
 *    성공하면 목록에서 뺀다. 그래서 오프라인일 때 고친 일정도 앱을 껐다 켜도 사라지지 않고,
 *    다음에 연결될 때 올라간다.
 * 3. 같은 일정을 양쪽에서 고쳤으면 updatedAt이 '더 나중'인 쪽이 이긴다(Last-Write-Wins).
 *    서버도 같은 규칙으로 판정하므로 결국 양쪽이 같은 결과에 도착한다.
 * 4. 지운 일정은 '지운 흔적(deleted: true)'으로 보낸다. 그래야 서버와 다른 쪽도 따라 지운다.
 *
 * ── 한 번의 동기화(syncNow) ──
 *   앱 → 서버: { since: 마지막으로 받은 번호, changes: 보낼 목록 }
 *   서버 → 앱: { cursor: 새 번호, changes: since 이후 서버에서 바뀐 것 (Claude가 만든 것 포함) }
 *   앱은 받은 변경을 스토어에 반영하고 cursor를 기억해 둔다.
 */

const CONFIG_KEY = 'my-calendar-sync';
const OUTBOX_KEY = 'my-calendar-sync-outbox';

/** 서버 한 번 요청에 담는 최대 변경 수 (서버의 MAX_CHANGES_PER_REQUEST와 맞춘다) */
const CHUNK = 200;

export interface DeletedMarker {
  id: string;
  deleted: true;
  updatedAt: string;
}

export type EventChange = CalendarEvent | DeletedMarker;

export interface SyncConfig {
  /** 서버 주소, 예: https://my-calendar-mcp.이름.workers.dev (끝의 /mcp는 빼고 저장) */
  url: string;
  /** 서버의 CALENDAR_SECRET. 이 기기의 localStorage에만 저장된다 */
  token: string;
  /** 서버에서 마지막으로 받은 seq 번호. 처음에는 0 */
  cursor: number;
}

function isDeletedMarker(value: unknown): value is DeletedMarker {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  return typeof d.id === 'string' && d.deleted === true && typeof d.updatedAt === 'string';
}

/* ───────────────────────── 설정·보낼 목록 저장 ───────────────────────── */

export function loadSyncConfig(): SyncConfig | null {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SyncConfig>;
    if (typeof parsed.url !== 'string' || typeof parsed.token !== 'string') return null;
    return {
      url: parsed.url,
      token: parsed.token,
      cursor: typeof parsed.cursor === 'number' ? parsed.cursor : 0,
    };
  } catch {
    return null;
  }
}

function saveSyncConfig(config: SyncConfig | null): void {
  try {
    if (config) localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
    else localStorage.removeItem(CONFIG_KEY);
  } catch {
    /* 무시 */
  }
}

/** 보낼 목록: { 일정id: 그 일정의 최신 변경 } — 같은 일정을 여러 번 고쳐도 마지막 것 하나만 남는다 */
function loadOutbox(): Record<string, EventChange> {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const result: Record<string, EventChange> = {};
    for (const [id, change] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidEvent(change) || isDeletedMarker(change)) result[id] = change;
    }
    return result;
  } catch {
    return {};
  }
}

function saveOutbox(outbox: Record<string, EventChange>): void {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
  } catch {
    /* 무시 */
  }
}

/** 사용자가 붙여 넣은 주소를 정리한다: 앞뒤 공백, 끝의 '/', 끝의 '/mcp'를 뗀다 */
export function normalizeServerUrl(input: string): string | null {
  let url = input.trim().replace(/\/+$/, '');
  url = url.replace(/\/mcp$/, '');
  try {
    const parsed = new URL(url);
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    // 비밀번호가 오가니 https만 받는다 (내 컴퓨터에서 테스트할 때만 http 허용)
    if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) return null;
    return url;
  } catch {
    return null;
  }
}

/* ───────────────────────── 화면에 보여 줄 상태 ───────────────────────── */

export type SyncPhase = 'off' | 'idle' | 'syncing' | 'error';

interface SyncStatusStore {
  phase: SyncPhase;
  /** 마지막으로 성공한 시각(ms) */
  lastSyncAt: number | null;
  /** 실패했을 때 사용자에게 보여 줄 문장 */
  error: string | null;
  /** 아직 서버에 못 보낸 변경 개수 */
  pending: number;
}

export const useSyncStatus = create<SyncStatusStore>(() => ({
  phase: loadSyncConfig() ? 'idle' : 'off',
  lastSyncAt: null,
  error: null,
  pending: Object.keys(loadOutbox()).length,
}));

/* ───────────────────────── 로컬 변경 → 보낼 목록 ───────────────────────── */

/**
 * 서버에서 받은 변경을 스토어에 넣는 동안 켜 두는 표시.
 * 이게 없으면 "서버에서 받은 걸 반영 → 스토어가 바뀜 → 바뀌었으니 서버로 보냄"이 끝없이 반복된다.
 * zustand의 subscribe는 setState 안에서 바로(동기적으로) 불리므로 이 깃발로 충분히 구분된다.
 */
let applyingRemote = false;

export function isApplyingRemote(): boolean {
  return applyingRemote;
}

/**
 * '지금' 시각을 주되, base보다 최소 1ms는 늦게 만든다.
 *
 * 왜 필요한가: 서버(Claude)가 만든 일정의 시각은 서버 시계로, 내가 고친 시각은 PC 시계로 찍힌다.
 * PC 시계가 몇 초 늦으면, 방금 받은 일정을 바로 지워도 '지운 시각'이 '만든 시각'보다 앞서서
 * 서버가 "더 오래된 변경"으로 보고 무시해 버린다. 내가 본 버전보다 나중이라는 건 확실하므로
 * 그 사실을 시각에 반영해 둔다.
 */
function laterThan(base: string): string {
  const baseMs = Date.parse(base);
  const nowMs = getNow().getTime();
  return new Date(Number.isNaN(baseMs) ? nowMs : Math.max(nowMs, baseMs + 1)).toISOString();
}

/**
 * 스토어의 일정 목록이 prev → next로 바뀌었을 때, 무엇이 달라졌는지 찾아 보낼 목록에 넣는다.
 * calendarStore는 일정을 고칠 때 그 일정만 새 객체로 만들기 때문에,
 * '같은 객체인가(!==)'만 봐도 바뀐 일정을 싸게 찾을 수 있다.
 */
export function recordLocalChanges(prev: CalendarEvent[], next: CalendarEvent[]): void {
  if (!loadSyncConfig()) return; // 동기화를 안 켰으면 아무것도 기록하지 않는다

  const outbox = loadOutbox();
  const prevById = new Map(prev.map((e) => [e.id, e]));
  const nextIds = new Set<string>();
  let changed = false;

  for (const event of next) {
    nextIds.add(event.id);
    const before = prevById.get(event.id);
    if (before !== event) {
      // 새로 생겼거나 고쳐진 일정. 고친 경우엔 고치기 전보다 반드시 '나중' 시각이 되게 한다.
      outbox[event.id] =
        before && event.updatedAt <= before.updatedAt
          ? { ...event, updatedAt: laterThan(before.updatedAt) }
          : event;
      changed = true;
    }
  }
  for (const [id, before] of prevById) {
    if (!nextIds.has(id)) {
      outbox[id] = { id, deleted: true, updatedAt: laterThan(before.updatedAt) }; // 지워진 일정
      changed = true;
    }
  }

  if (changed) {
    saveOutbox(outbox);
    useSyncStatus.setState({ pending: Object.keys(outbox).length });
  }
}

/* ───────────────────────── 서버 변경 → 스토어 ───────────────────────── */

/**
 * 서버에서 온 변경을 스토어에 반영한다. 규칙:
 *  - 아직 서버에 못 보낸 내 변경이 더 최신이면 그대로 둔다 (곧 내 것이 올라가 서버에서 이긴다)
 *  - 지운 흔적: 내 사본이 그보다 오래됐으면 지운다
 *  - 일정: 내게 없거나 내 사본이 더 오래됐으면 서버 것으로 바꾼다
 */
function applyRemoteChanges(changes: unknown[]): void {
  if (changes.length === 0) return;
  const outbox = loadOutbox();
  const { events } = useCalendarStore.getState();
  const byId = new Map(events.map((e) => [e.id, e]));
  let changed = false;

  for (const change of changes) {
    if (!isValidEvent(change) && !isDeletedMarker(change)) continue;
    const pendingMine = outbox[change.id];
    if (pendingMine && pendingMine.updatedAt > change.updatedAt) continue;

    const local = byId.get(change.id);
    if (isDeletedMarker(change)) {
      if (local && local.updatedAt <= change.updatedAt) {
        byId.delete(change.id);
        changed = true;
      }
    } else if (!local || local.updatedAt < change.updatedAt) {
      byId.set(change.id, change);
      changed = true;
    }
  }

  if (!changed) return;
  applyingRemote = true;
  try {
    useCalendarStore.setState({ events: [...byId.values()] });
  } finally {
    applyingRemote = false;
  }
}

/* ───────────────────────── 한 번 주고받기 ───────────────────────── */

class SyncHttpError extends Error {
  constructor(public status: number) {
    super(`HTTP ${status}`);
  }
}

interface SyncResponse {
  changes: unknown[];
  cursor: number;
  hasMore: boolean;
}

async function postSync(config: SyncConfig, changes: EventChange[]): Promise<SyncResponse> {
  const response = await fetch(`${config.url}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
    body: JSON.stringify({ since: config.cursor, changes }),
  });
  if (!response.ok) throw new SyncHttpError(response.status);
  const data = (await response.json()) as Partial<SyncResponse>;
  return {
    changes: Array.isArray(data.changes) ? data.changes : [],
    cursor: typeof data.cursor === 'number' ? data.cursor : config.cursor,
    hasMore: data.hasMore === true,
  };
}

/** 같은 순간에 두 번 돌지 않도록, 진행 중인 동기화가 있으면 그걸 같이 기다린다 */
let inFlight: Promise<void> | null = null;

export function syncNow(): Promise<void> {
  if (!inFlight) {
    inFlight = runSync().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

async function runSync(): Promise<void> {
  let config = loadSyncConfig();
  if (!config) {
    useSyncStatus.setState({ phase: 'off', error: null });
    return;
  }
  useSyncStatus.setState({ phase: 'syncing' });

  try {
    // 보낼 게 남아 있거나 서버가 '더 있어요(hasMore)'라고 하는 동안 반복한다
    for (let round = 0; round < 50; round++) {
      const outbox = loadOutbox();
      const batch = Object.values(outbox).slice(0, CHUNK);
      const result = await postSync(config, batch);

      // 보낸 것만 목록에서 뺀다. 단, 보내는 사이에 또 고쳐졌으면(내용이 달라졌으면) 남겨 둔다.
      const latest = loadOutbox();
      for (const sent of batch) {
        const now = latest[sent.id];
        if (now && JSON.stringify(now) === JSON.stringify(sent)) delete latest[sent.id];
      }
      saveOutbox(latest);

      applyRemoteChanges(result.changes);

      // 연결을 끊는 사이에 응답이 왔을 수도 있으니 설정이 아직 있을 때만 커서를 저장한다
      const stillConfigured = loadSyncConfig();
      if (!stillConfigured) return;
      config = { ...stillConfigured, cursor: result.cursor };
      saveSyncConfig(config);

      const remaining = Object.keys(latest).length;
      useSyncStatus.setState({ pending: remaining });
      if (remaining === 0 && !result.hasMore) break;
    }
    useSyncStatus.setState({ phase: 'idle', lastSyncAt: Date.now(), error: null });
  } catch (error) {
    const message =
      error instanceof SyncHttpError
        ? error.status === 401
          ? '비밀번호가 서버와 달라요. 연결 설정을 다시 확인해 주세요.'
          : `서버가 오류를 돌려줬어요 (${error.status}).`
        : '서버에 연결하지 못했어요. 인터넷이 돌아오면 자동으로 다시 보내요.';
    useSyncStatus.setState({ phase: 'error', error: message });
  }
}

/* ───────────────────────── 연결·연결 끊기 ───────────────────────── */

/**
 * 서버에 연결한다. 지금 이 기기에 있는 일정을 전부 '보낼 목록'에 넣고 첫 동기화를 한다.
 * 서버가 비어 있으면 내 일정이 그대로 올라가고, 다른 기기에서 이미 올린 게 있으면
 * 위의 '더 나중 것이 이긴다' 규칙으로 합쳐진다. 그래서 몇 번을 다시 연결해도 안전하다.
 * 비밀번호가 틀리면 설정을 저장하지 않고 오류를 돌려준다.
 */
export async function connectSync(url: string, token: string): Promise<string | null> {
  const normalized = normalizeServerUrl(url);
  if (!normalized) return '서버 주소는 https://로 시작해야 해요.';
  if (!token.trim()) return '비밀번호를 입력해 주세요.';

  const config: SyncConfig = { url: normalized, token: token.trim(), cursor: 0 };
  // 먼저 아무것도 안 보내고 한 번 물어봐서 주소·비밀번호가 맞는지 확인한다
  try {
    await postSync({ ...config, cursor: Number.MAX_SAFE_INTEGER }, []);
  } catch (error) {
    if (error instanceof SyncHttpError && error.status === 401) return '비밀번호가 맞지 않아요.';
    if (error instanceof SyncHttpError) return `서버가 오류를 돌려줬어요 (${error.status}).`;
    return '서버에 연결하지 못했어요. 주소를 확인해 주세요.';
  }

  saveSyncConfig(config);
  const outbox = loadOutbox();
  for (const event of useCalendarStore.getState().events) outbox[event.id] = event;
  saveOutbox(outbox);
  useSyncStatus.setState({ phase: 'idle', error: null, pending: Object.keys(outbox).length });
  await syncNow();
  return useSyncStatus.getState().error;
}

/** 연결을 끊는다. 이 기기의 일정은 그대로 남고, 서버의 데이터도 지우지 않는다. */
export function disconnectSync(): void {
  saveSyncConfig(null);
  saveOutbox({});
  useSyncStatus.setState({ phase: 'off', error: null, pending: 0, lastSyncAt: null });
}
