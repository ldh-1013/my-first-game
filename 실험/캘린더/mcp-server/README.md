# 나의 캘린더 MCP 서버

캘린더 앱의 일정을 Claude가 읽고, 찾고, 추가하고, 고치고, 지울 수 있게 해 주는 원격 MCP 서버입니다.
Cloudflare Workers 무료 요금제에서 돌아갑니다.

## 전체 구조

```
 캘린더 앱 (Electron / 브라우저)                Claude (claude.ai, 앱)
   localStorage = 이 기기의 저장소                     │
        │  POST /api/sync                             │  POST /mcp (OAuth 토큰)
        │  (비밀번호 Bearer)                           │
        ▼                                             ▼
 ┌────────────────── Cloudflare Worker (이 폴더) ──────────────────┐
 │  syncApi.ts  앱과 바뀐 일정 주고받기                              │
 │  mcp.ts      Claude용 도구 5개                                   │
 │  authorize.ts  Claude 연결 허락 화면 (비밀번호 입력)              │
 │  db.ts       D1(SQLite)에 일정 저장                              │
 └─────────────────────────────────────────────────────────────────┘
```

- **왜 서버에 사본이 필요한가**: 일정은 원래 PC의 localStorage에만 있어서 인터넷 너머의 Claude가 볼 수 없습니다. 그래서 서버(D1 데이터베이스)에 사본을 두고 앱과 서버가 바뀐 것만 주고받습니다.
- **localStorage는 그대로**: 앱은 여전히 localStorage에 먼저 저장합니다. 서버가 꺼져 있거나 인터넷이 끊겨도 앱은 예전처럼 동작하고, 못 보낸 변경은 모아 뒀다가 다시 연결되면 보냅니다. 'Claude 연결'을 켜지 않으면 앱은 이전과 완전히 같습니다.
- **충돌 규칙**: 같은 일정을 앱과 Claude가 둘 다 고치면 **더 나중에 고친 쪽**이 이깁니다. 지운 일정은 '지운 흔적'을 남겨서 다른 쪽도 따라 지웁니다.
- **보안**: 비밀번호(`CALENDAR_SECRET`) 하나로 두 곳을 지킵니다. 앱은 이 비밀번호로 동기화하고, Claude는 처음 연결할 때 뜨는 허락 화면에서 이 비밀번호를 입력해야 토큰을 받습니다. 비밀번호를 모르는 사람은 주소를 알아도 일정을 볼 수 없습니다.
- **타임캡슐**: 봉인된 타임캡슐은 열리는 날 전까지 Claude에게도 제목·메모가 가려지고, 고칠 수 없습니다.

## Claude가 쓸 수 있는 도구

| 도구 | 하는 일 |
| --- | --- |
| `list_events` | 날짜 범위(from~to)의 일정 보기 |
| `search_events` | 제목·메모·프로젝트 태그로 찾기 |
| `add_event` | 새 일정 만들기 (시간을 빼면 하루 종일) |
| `update_event` | 일부 칸만 고치기, 완료 체크 |
| `delete_event` | 일정 지우기 |

할 일(Todo)과 기분 기록은 아직 동기화하지 않습니다. 일정만 오갑니다.

## 배포하기: GitHub Actions 자동 배포 (추천)

`.github/workflows/calendar-mcp-deploy.yml`이 main에 올라온 mcp-server 변경을 Cloudflare에 자동으로 배포합니다.
데이터베이스(D1)·KV 만들기, 테이블 만들기, 비밀번호 올리기까지 워크플로가 알아서 합니다. 직접 하실 일은 아래뿐입니다.

1. **Cloudflare 무료 가입**. 가입 후 대시보드의 **Workers & Pages**를 한 번 열어 `workers.dev` 주소 이름(서브도메인)을 정합니다.
2. **API 토큰 만들기**: 대시보드 → 계정 API 토큰(API Tokens) → Create Token → 템플릿 **Edit Cloudflare Workers** 선택 → 권한에 **D1 · Edit**을 한 줄 추가 → 만들기. 나온 토큰은 한 번만 보이니 바로 복사합니다.
3. **계정 ID 복사**: 대시보드 Workers & Pages 화면 오른쪽(또는 계정 홈)에 있는 Account ID.
4. **비밀번호 정하기**: 앱과 Claude 허락 화면에서 쓸 긴 값. 예: `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"`
5. **GitHub 저장소 Secrets에 넣기**: 저장소 Settings → Secrets and variables → Actions → New repository secret으로 세 개를 만듭니다.
   - `CLOUDFLARE_API_TOKEN`: 2번 토큰
   - `CLOUDFLARE_ACCOUNT_ID`: 3번 계정 ID
   - `CALENDAR_SECRET`: 4번 비밀번호
6. **실행**: 저장소 Actions 탭 → **캘린더 MCP 서버 배포** → Run workflow. 끝나면 실행 화면의 Summary에 서버 주소와 Claude에 넣을 `/mcp` 주소가 나옵니다.

Secrets가 없을 때는 배포 단계를 건너뛰고 Summary에 빠진 값을 알려 줍니다(실패로 표시되지 않습니다).
이후에는 main에 mcp-server 변경이 올라올 때마다 자동으로 다시 배포됩니다. 일정 데이터는 그대로 남습니다.

## 배포하기: 내 컴퓨터에서 직접 (자동 배포 대신)

준비물: Node.js, Cloudflare 무료 계정(직접 만들어 주세요). 아래 명령은 모두 이 폴더(`실험/캘린더/mcp-server`)에서 실행합니다.

1. 패키지 설치

   ```
   npm install
   ```

2. Cloudflare 로그인 (브라우저가 열립니다)

   ```
   npx wrangler login
   ```

3. 일정 데이터베이스 만들기. 출력에 나오는 `database_id` 값을 `wrangler.jsonc`의 `"여기에-d1-create가-알려준-id"` 자리에 붙여 넣습니다.

   ```
   npx wrangler d1 create my-calendar --location apac
   ```

4. OAuth 기록 저장소 만들기. 출력에 나오는 `id` 값을 `wrangler.jsonc`의 `"여기에-kv-create가-알려준-id"` 자리에 붙여 넣습니다.

   ```
   npx wrangler kv namespace create my-calendar-oauth
   ```

5. 테이블 만들기

   ```
   npm run db:init
   ```

6. 비밀번호 정하기. 길고 무작위인 값이 좋습니다. 아래 명령이 하나 만들어 줍니다. 나온 값은 메모해 두세요(앱과 Claude 연결에 씁니다).

   ```
   node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"
   npx wrangler secret put CALENDAR_SECRET
   ```

   두 번째 명령이 값을 물어보면 방금 만든 비밀번호를 붙여 넣습니다. 비밀번호는 코드나 git에 적지 마세요.

7. 배포

   ```
   npm run deploy
   ```

   마지막에 `https://my-calendar-mcp.<계정이름>.workers.dev` 같은 주소가 나옵니다. 브라우저로 열어 "MCP 서버가 동작 중이에요"가 보이면 성공입니다.

## 캘린더 앱 연결하기

1. 앱에서 오른쪽 위 설정(⚙) → **Claude 연결**을 누릅니다.
2. 서버 주소에 배포 주소(`https://my-calendar-mcp.<계정이름>.workers.dev`), 비밀번호에 `CALENDAR_SECRET`을 넣고 **연결**을 누릅니다.
3. 지금 앱에 있는 일정이 서버로 올라갑니다. 그 뒤로는 일정을 고칠 때마다, 그리고 30초마다 서버와 주고받습니다. Claude가 추가한 일정은 최대 30초 뒤(또는 창을 다시 눌렀을 때) 앱에 나타납니다.

## Claude에 커넥터로 추가하기

1. Claude 설정 → **커넥터** → **커스텀 커넥터 추가**(Add custom connector)를 누릅니다.
2. 이름은 자유롭게(예: 나의 캘린더), URL에는 배포 주소 뒤에 `/mcp`를 붙여 넣습니다.
   예: `https://my-calendar-mcp.<계정이름>.workers.dev/mcp`
   고급 설정의 OAuth Client ID·Secret 칸은 비워 둡니다(서버가 알아서 등록합니다).
3. **연결**을 누르면 "Claude이(가) 내 캘린더에 접근하려고 해요" 화면이 뜹니다. `CALENDAR_SECRET`을 입력하고 **허락**을 누릅니다.
4. 대화에서 "이번 주 일정 알려줘", "금요일 오후 3시에 팀 회의 추가해줘"처럼 말하면 됩니다.

## 내 컴퓨터에서 먼저 시험해 보기 (선택)

```
cp .dev.vars.example .dev.vars
npm run db:init:local
npm run dev
```

`http://localhost:8787`에서 서버가 뜹니다. 앱의 Claude 연결에 `http://localhost:8787`과 `.dev.vars`의 비밀번호를 넣으면 동기화를 시험할 수 있습니다.

## 알아 두면 좋은 것

- **무료 요금제 한도**: Workers·D1·KV 모두 무료 한도 안에서 충분히 돕니다. 앱 한 대가 30초마다 묻는 정도는 하루 요청 한도에 한참 못 미칩니다.
- **비밀번호를 바꾸고 싶으면**: `npx wrangler secret put CALENDAR_SECRET`로 새 값을 넣고, 앱에서 연결을 끊었다가 새 비밀번호로 다시 연결합니다. 이미 연결된 Claude는 받은 토큰으로 계속 접근하므로, Claude 쪽도 끊으려면 커넥터를 지우고 다시 추가하세요.
- **PC 시계가 크게 틀리면**: '더 나중에 고친 쪽이 이긴다' 규칙이 시각으로 판정하므로, PC 시계가 몇 분씩 틀려 있으면 수정 순서가 뒤바뀔 수 있습니다. Windows의 시간 자동 설정을 켜 두세요.
- **앱의 일정 필드를 바꾸면**: `src/event.ts`가 앱의 `src/types/event.ts`·`isValidEvent`와 같은 규칙을 따로 들고 있습니다. 앱에 칸을 추가하면 여기도 같이 고쳐야 서버가 그 일정을 받아 줍니다.
