import { AuthorizationError, CimdFetchError } from '@cloudflare/workers-oauth-provider';
import { safeEqual, type Env } from './env';

/**
 * Claude 연결 '허락 화면'  GET/POST /authorize
 *
 * Claude 설정에서 커넥터를 추가하면, Claude가 브라우저를 이 주소로 보낸다(OAuth 로그인).
 *  1) GET  : "Claude가 내 캘린더에 접근하려 해요" 화면 + 비밀번호 입력칸을 보여 준다.
 *  2) POST : 비밀번호가 CALENDAR_SECRET과 같으면 허락 → 라이브러리가 일회용 코드를 만들어
 *            Claude에게 돌려보내고, Claude는 그 코드를 토큰으로 바꿔 이후 /mcp 요청에 붙인다.
 *
 * 토큰 발급·갱신·검사 같은 어려운 부분은 @cloudflare/workers-oauth-provider가 다 하고,
 * 여기서는 "이 사람이 주인이 맞나?"(비밀번호)와 "허락할까?"(버튼)만 책임진다.
 */

/** 화면에 넣는 글자는 전부 이걸 거친다. 클라이언트 이름 같은 값은 남이 정할 수 있어서
 *  그대로 넣으면 <script>가 심어질 수 있다(XSS). */
const escape = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** 이 서버가 허락해 주는 권한 이름. index.ts의 scopesSupported와 맞춘다. */
export const SCOPE = 'calendar';

function page(body: string, headers = new Headers(), status = 200): Response {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>나의 캘린더 연결</title>
<style>
  body{font-family:system-ui,-apple-system,'Pretendard',sans-serif;background:#f6f3fb;color:#2b2540;
       display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
  main{background:#fff;border-radius:18px;box-shadow:0 8px 30px rgba(80,60,140,.12);padding:28px 30px;width:min(380px,90vw)}
  h1{font-size:18px;margin:0 0 10px} p{font-size:14px;line-height:1.6;color:#5b5570}
  input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #d8d0ea;border-radius:10px;font-size:14px}
  .row{display:flex;gap:8px;justify-content:flex-end;margin-top:16px}
  button{border:0;border-radius:999px;padding:9px 18px;font-weight:700;cursor:pointer}
  .ok{background:#8b6fd6;color:#fff} .no{background:#eee;color:#555} .err{color:#c0392b;font-weight:600}
  .warn{background:#fff4e5;border-radius:10px;padding:8px 10px}
</style></head><body><main>${body}</main></body></html>`;
  return new Response(html, { status, headers });
}

/** 비밀번호 입력 + 허락/거절 폼. handle은 라이브러리가 준 일회용 표식이라 그대로 돌려보낸다. */
function consentForm(handle: string, intro: string, error?: string): string {
  return `${intro}
${error ? `<p class="err">${escape(error)}</p>` : ''}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <label for="pw"><p>캘린더 서버 비밀번호(CALENDAR_SECRET)를 입력하세요.</p></label>
  <input id="pw" type="password" name="password" autocomplete="current-password" autofocus>
  <div class="row">
    <button class="no" name="decision" value="deny">거절</button>
    <button class="ok" name="decision" value="approve">허락</button>
  </div>
</form>`;
}

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === 'GET') {
      // 주소에 담겨 온 OAuth 요청(어떤 앱이, 어디로 돌려받을지 등)을 라이브러리가 검사·해석한다
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      const intro = `<h1>${escape(details.clientName)}이(가) 내 캘린더에 접근하려고 해요</h1>
<p>허락하면 이 앱이 일정을 읽고, 추가하고, 고치고, 지울 수 있어요.<br>
접근 권한은 <strong>${escape(details.redirectHost)}</strong>(으)로 전달돼요.</p>
${details.redirectIsLoopback ? '<p class="warn">이 컴퓨터의 프로그램으로 권한이 전달돼요. 방금 직접 연결을 시작한 게 맞을 때만 허락하세요.</p>' : ''}`;
      // consent.headers에는 이 브라우저에만 통하는 쿠키와 '다른 사이트 안에 끼워 넣기 금지' 헤더가 들어 있다
      return page(consentForm(consent.handle, intro), consent.headers);
    }

    if (request.method === 'POST') {
      const form = await request.formData();
      const handle = String(form.get('handle') ?? '');

      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }

      const password = String(form.get('password') ?? '');
      if (!env.CALENDAR_SECRET || !safeEqual(password, env.CALENDAR_SECRET)) {
        // 틀렸을 때 일부러 잠깐 기다린다 — 비밀번호를 빠르게 여러 번 찍어 보는 걸 느리게 만든다.
        // handle은 아직 쓰지 않았으니 같은 폼으로 다시 시도할 수 있다.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return page(
          consentForm(handle, '<h1>나의 캘린더 연결</h1>', '비밀번호가 맞지 않아요. 다시 입력해 주세요.'),
          new Headers(),
          401,
        );
      }

      const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request, // 폼이 아니라 서버에 보관해 둔 원래 요청을 쓴다(위조 방지)
        userId: 'owner', // 주인 한 명만 쓰는 서버라 고정값
        metadata: {},
        scope: [SCOPE],
        props: { userId: 'owner' },
      });
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    return new Response('Method Not Allowed', { status: 405 });
  } catch (error) {
    // 클라이언트와 돌려보낼 주소가 검증된 오류만 그쪽으로 돌려보내고, 나머지는 여기서 보여 준다
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message =
        error instanceof AuthorizationError
          ? '연결 요청이 만료됐거나 잘못됐어요. Claude 설정에서 다시 연결해 주세요.'
          : '연결하려는 앱을 확인하지 못했어요.';
      return page(`<h1>연결하지 못했어요</h1><p>${escape(message)}</p>`, new Headers(), 400);
    }
    throw error;
  }
}
