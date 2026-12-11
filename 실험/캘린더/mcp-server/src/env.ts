import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

/**
 * Worker가 실행될 때 Cloudflare가 넣어 주는 값들(바인딩).
 * 이름은 wrangler.jsonc와 `wrangler secret put` 명령에서 정한 이름과 정확히 같아야 한다.
 */
export interface Env {
  /** 일정이 저장되는 D1(SQLite) 데이터베이스 — wrangler.jsonc의 d1_databases */
  DB: D1Database;
  /** OAuth 라이브러리가 클라이언트·토큰 기록을 두는 KV — wrangler.jsonc의 kv_namespaces */
  OAUTH_KV: KVNamespace;
  /**
   * 나만 아는 비밀번호. 두 군데에 쓴다.
   *  1) 앱이 서버와 동기화할 때 Authorization: Bearer 헤더로 보낸다.
   *  2) Claude에 커넥터를 연결할 때 뜨는 허락 화면에서 직접 입력한다.
   * 코드나 git에 적지 말고 `npx wrangler secret put CALENDAR_SECRET`로만 넣는다.
   */
  CALENDAR_SECRET: string;
  /** '오늘'을 계산할 시간대. 기본 Asia/Seoul (wrangler.jsonc의 vars) */
  TIMEZONE: string;
  /** OAuthProvider가 자동으로 붙여 주는 도우미 (허락 화면에서 사용) */
  OAUTH_PROVIDER: OAuthHelpers;
}

/**
 * 두 문자열이 같은지 '걸리는 시간이 일정하게' 비교한다.
 * 그냥 === 로 비교하면 앞 글자가 맞을수록 조금 더 오래 걸려서, 이론상 시간을 재 가며
 * 비밀번호를 한 글자씩 맞혀 볼 수 있다(타이밍 공격). Workers가 주는
 * crypto.subtle.timingSafeEqual로 그 틈을 막는다. 길이가 다르면 바로 false.
 */
export function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.byteLength !== y.byteLength) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}
