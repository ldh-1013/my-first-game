import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { handleAuthorize, SCOPE } from './authorize';
import type { Env } from './env';
import { handleMcpRequest } from './mcp';
import { handleSyncApi } from './syncApi';

/**
 * Worker의 입구. 들어온 요청을 주소(path)에 따라 나눠 보낸다.
 *
 *   /api/...                      → 앱 동기화 (비밀번호 Bearer 인증)          syncApi.ts
 *   /mcp                          → Claude용 MCP (OAuth 토큰이 있어야 통과)    mcp.ts
 *   /authorize                    → Claude 연결 허락 화면                     authorize.ts
 *   /token, /register, /.well-known/... → OAuth 표준 주소들 (라이브러리가 알아서 처리)
 *   /                             → 서버가 살아 있는지 보는 안내 문구
 */

/**
 * OAuthProvider는 '내 MCP 주소가 정확히 무엇인지'(resource)를 알아야 한다.
 * 그런데 Workers 주소(https://이름.계정.workers.dev)는 배포해 봐야 정해지므로,
 * 코드에 박아 두지 않고 들어온 요청의 주소에서 꺼내 쓴다.
 * 주소별로 한 번만 만들어 재사용한다(만드는 비용을 아끼려고).
 */
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      // 이 경로로 오는 요청은 유효한 토큰이 있을 때만 apiHandler로 넘어간다.
      // 토큰이 없으면 라이브러리가 401과 함께 "여기서 로그인하세요" 안내를 돌려준다.
      apiRoute: '/mcp',
      apiHandler: {
        fetch: (request: Request, env: Env) => handleMcpRequest(request, env),
      },
      defaultHandler: {
        fetch: async (request: Request, env: Env) => {
          const { pathname } = new URL(request.url);
          if (pathname === '/authorize') return handleAuthorize(request, env);
          if (pathname === '/') {
            return new Response('나의 캘린더 MCP 서버가 동작 중이에요. Claude에는 /mcp 주소를 등록하세요.', {
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            });
          }
          return new Response('Not Found', { status: 404 });
        },
      },
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      // Claude는 이 주소로 자기 자신을 '클라이언트'로 등록한다(Dynamic Client Registration)
      clientRegistrationEndpoint: '/register',
      scopesSupported: [SCOPE, 'offline_access'],
      requiredScopes: [SCOPE],
      resourceMetadata: {
        resource: `${origin}/mcp`, // Claude에 입력하는 주소와 글자 하나까지 같아야 한다
        authorization_servers: [origin],
      },
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // 앱 동기화 API는 OAuth와 상관없이 따로 처리한다
    if (url.pathname.startsWith('/api/')) return handleSyncApi(request, env);
    return providerFor(url.origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
