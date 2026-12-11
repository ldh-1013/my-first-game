import { applyChanges, changesSince } from './db';
import { safeEqual, type Env } from './env';

/**
 * 앱 ↔ 서버 동기화 API.  POST /api/sync
 *
 * ── 주고받는 모양 ──
 * 요청:  { since: 120, changes: [ 일정 또는 {id, deleted:true, updatedAt}, ... ] }
 *        since   = 앱이 지난번에 받은 마지막 seq (처음이면 0)
 *        changes = 앱에서 그동안 바뀐 것들(아직 서버에 못 보낸 것)
 * 응답:  { cursor: 135, hasMore: false, changes: [ ... ] }
 *        changes = since 이후 서버에서 바뀐 모든 것 (Claude가 추가한 일정도 여기 섞여 온다)
 *        cursor  = 다음번 since로 쓸 값
 *
 * 순서가 중요하다: 앱이 보낸 변경을 '먼저' 반영하고 나서 바뀐 목록을 읽는다.
 * 그래야 응답에 방금 보낸 것까지 포함돼, 서버가 '누가 이겼는지' 판정한 최종 결과를 앱이 그대로 받는다.
 *
 * ── 인증 ──
 * Authorization: Bearer <CALENDAR_SECRET>. Claude 쪽(/mcp)은 OAuth 토큰을 쓰고,
 * 앱 쪽은 이 비밀번호를 쓴다. 둘은 서로의 길로 들어갈 수 없다.
 *
 * ── CORS ──
 * 브라우저(개발 서버 localhost:5173)와 Electron 창은 서버와 출처(origin)가 달라서,
 * 서버가 "다른 출처에서 불러도 돼"라는 헤더를 붙여 줘야 fetch가 막히지 않는다.
 * 쿠키를 쓰지 않고 헤더로만 인증하므로 모든 출처(*)를 허용해도 비밀번호 없이는 아무것도 못 한다.
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

/** 한 번에 받는 변경 개수 상한. 앱은 이보다 많으면 나눠서 보낸다. */
const MAX_CHANGES_PER_REQUEST = 200;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });
}

export async function handleSyncApi(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);

  // 브라우저가 본 요청 전에 보내는 '사전 확인(preflight)' — 헤더만 주면 된다
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  if (pathname !== '/api/sync') return json({ error: 'not_found' }, 404);
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  // 비밀번호가 아직 설정되지 않았으면 아무도 못 들어오게 막는다(빈 비밀번호로 통과되는 사고 방지)
  const secret = env.CALENDAR_SECRET;
  const auth = request.headers.get('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
  if (!secret || !token || !safeEqual(token, secret)) {
    return json({ error: 'unauthorized' }, 401);
  }

  let body: { since?: unknown; changes?: unknown };
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }

  const since = typeof body.since === 'number' && Number.isInteger(body.since) && body.since >= 0 ? body.since : 0;
  const changes = Array.isArray(body.changes) ? body.changes : [];
  if (changes.length > MAX_CHANGES_PER_REQUEST) {
    return json({ error: 'too_many_changes', max: MAX_CHANGES_PER_REQUEST }, 413);
  }

  const applied = await applyChanges(env.DB, changes);
  const page = await changesSince(env.DB, since);
  return json({ applied, ...page });
}
