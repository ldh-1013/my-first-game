// GitHub Actions에서 Cloudflare로 배포하는 스크립트.
// (.github/workflows/calendar-mcp-deploy.yml 이 실행한다. 내 컴퓨터에서는 README의 수동 순서를 쓰면 된다.)
//
// 하는 일, 순서대로:
//   1. D1 데이터베이스 'my-calendar'가 없으면 만들고, 있으면 그 id를 찾는다.
//   2. OAuth 기록용 KV 'my-calendar-oauth'도 같은 방식으로 찾거나 만든다.
//   3. wrangler.jsonc의 자리표시 id를 1·2에서 찾은 진짜 id로 바꾼다.
//      (이 변경은 GitHub 서버의 임시 복사본에서만 일어나고 저장소에는 커밋되지 않는다.)
//   4. schema.sql을 실행한다. 'IF NOT EXISTS'라서 여러 번 실행해도 기존 일정은 그대로다.
//   5. CALENDAR_SECRET을 비밀 값으로 함께 올리면서 Worker를 배포한다.
//   6. 배포된 주소를 Actions 실행 요약(Summary)에 적는다.
//
// 필요한 환경 변수(워크플로가 GitHub Secrets에서 넣어 준다):
//   CLOUDFLARE_API_TOKEN  (필수) wrangler가 Cloudflare에 로그인할 때 쓴다
//   CALENDAR_SECRET       (필수) 앱 동기화와 Claude 허락 화면의 비밀번호
//   CLOUDFLARE_ACCOUNT_ID (선택) 토큰이 여러 계정에 걸쳐 있을 때 어느 계정인지 알려 준다

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const D1_NAME = 'my-calendar'; // wrangler.jsonc의 database_name과 같아야 한다
const KV_TITLE = 'my-calendar-oauth'; // README의 수동 순서에서 만드는 이름과 같다
const D1_PLACEHOLDER = '여기에-d1-create가-알려준-id';
const KV_PLACEHOLDER = '여기에-kv-create가-알려준-id';

// 빈 문자열로 들어온 계정 id는 '없음'으로 취급한다(값을 안 넣은 Secret은 빈 문자열이 된다).
if (!process.env.CLOUDFLARE_ACCOUNT_ID) delete process.env.CLOUDFLARE_ACCOUNT_ID;
// 통계 전송을 끄고, 대화형 질문이 나오지 않게 한다.
process.env.WRANGLER_SEND_METRICS = 'false';
process.env.CI = 'true';

const secret = process.env.CALENDAR_SECRET ?? '';
if (!process.env.CLOUDFLARE_API_TOKEN || !secret) {
  console.error('CLOUDFLARE_API_TOKEN과 CALENDAR_SECRET이 모두 있어야 배포할 수 있어요.');
  process.exit(1);
}

/**
 * wrangler 명령을 실행한다.
 * capture=true면 출력을 문자열로 돌려주고(그래도 화면에도 보여 준다), 실패하면 바로 멈춘다.
 */
function wrangler(args, { capture = false } = {}) {
  console.log(`\n$ wrangler ${args.join(' ')}`);
  const result = spawnSync('npx', ['--no-install', 'wrangler', ...args], {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  if (capture && result.stdout) process.stdout.write(result.stdout);
  if (result.status !== 0) {
    console.error(`wrangler ${args[0]} 단계에서 실패했어요(종료 코드 ${result.status}). 위 메시지를 확인하세요.`);
    process.exit(1);
  }
  return result.stdout ?? '';
}

/**
 * 출력에서 JSON 배열 부분만 잘라 읽는다(앞뒤에 안내 문구가 붙어도 괜찮게).
 * '▲ [WARNING]' 같은 경고에도 '['가 있으므로, 줄 맨 앞에서 시작하는 '[' 또는 '[]'만 배열의 시작으로 본다.
 */
function parseJsonArray(text) {
  const start = text.search(/^\[(\]|\s*$)/m);
  const end = text.lastIndexOf(']');
  if (start < 0 || end < start) throw new Error('목록을 읽지 못했어요:\n' + text);
  return JSON.parse(text.slice(start, end + 1));
}

// 1. D1: 이름으로 찾고, 없으면 만든 뒤 다시 찾는다.
function findD1() {
  const list = parseJsonArray(wrangler(['d1', 'list', '--json'], { capture: true }));
  return list.find((db) => db.name === D1_NAME)?.uuid;
}
let d1Id = findD1();
if (!d1Id) {
  wrangler(['d1', 'create', D1_NAME, '--location', 'apac']); // apac: 한국과 가까운 아시아·태평양에 둔다
  d1Id = findD1();
}
if (!d1Id) throw new Error(`D1 '${D1_NAME}'을 만들었는데 목록에서 찾지 못했어요.`);
console.log(`D1 '${D1_NAME}' id: ${d1Id}`);

// 2. KV: 제목으로 찾고, 없으면 만든 뒤 다시 찾는다.
function findKv() {
  const list = parseJsonArray(wrangler(['kv', 'namespace', 'list'], { capture: true }));
  return list.find((ns) => ns.title === KV_TITLE)?.id;
}
let kvId = findKv();
if (!kvId) {
  wrangler(['kv', 'namespace', 'create', KV_TITLE]);
  kvId = findKv();
}
if (!kvId) throw new Error(`KV '${KV_TITLE}'을 만들었는데 목록에서 찾지 못했어요.`);
console.log(`KV '${KV_TITLE}' id: ${kvId}`);

// 3. 설정 파일의 자리표시를 진짜 id로 바꾼다. 이미 직접 채워 둔 경우에는 손대지 않는다.
const configPath = 'wrangler.jsonc';
const config = readFileSync(configPath, 'utf8');
writeFileSync(configPath, config.replace(D1_PLACEHOLDER, d1Id).replace(KV_PLACEHOLDER, kvId));

// 4. 테이블 만들기(이미 있으면 아무 일도 하지 않는다).
wrangler(['d1', 'execute', D1_NAME, '--remote', '--file=schema.sql', '--yes']);

// 5. 비밀번호를 임시 파일(JSON)에 담아 배포와 함께 올린다.
//    JSON을 쓰는 이유: .env 형식은 '$'를 변수로 풀어 버려서 비밀번호가 바뀔 수 있다.
//    파일은 이 실행 전용 임시 폴더에 만들고, 배포가 끝나면 바로 지운다.
const tempDir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'calendar-secret-'));
const secretsFile = join(tempDir, 'secrets.json');
writeFileSync(secretsFile, JSON.stringify({ CALENDAR_SECRET: secret }), { mode: 0o600 });
let deployOutput;
try {
  deployOutput = wrangler(['deploy', '--secrets-file', secretsFile], { capture: true });
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

// 6. 배포 주소를 찾아 요약에 적는다.
const url = deployOutput.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];
const summary = url
  ? [
      '## 캘린더 MCP 서버 배포 완료',
      '',
      `- 서버 주소: ${url}`,
      `- 캘린더 앱의 'Claude 연결'에 넣을 주소: ${url}`,
      `- Claude 커스텀 커넥터에 넣을 주소: ${url}/mcp`,
      '',
    ].join('\n')
  : '## 캘린더 MCP 서버 배포 완료\n\n주소를 출력에서 찾지 못했어요. 위 로그의 deploy 단계나 Cloudflare 대시보드에서 확인하세요.\n';
console.log('\n' + summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
