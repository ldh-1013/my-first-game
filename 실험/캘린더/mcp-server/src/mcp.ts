import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { z } from 'zod';
import { applyChanges, getEvent, listEvents, searchEvents } from './db';
import type { Env } from './env';
import {
  CATEGORIES,
  CATEGORY_LABELS,
  isDateKey,
  isLocked,
  todayKeyIn,
  type CalendarEvent,
  type DeletedMarker,
} from './event';

/**
 * MCP 서버 — Claude가 부르는 '도구(tool)'들을 정의하는 곳.
 *
 * ── 흐름 ──
 * Claude가 도구를 쓰고 싶으면 /mcp 로 JSON-RPC 요청(POST)을 보낸다.
 * (그 앞에서 index.ts의 OAuthProvider가 토큰을 먼저 확인하고, 통과한 요청만 여기로 온다.)
 * 요청이 올 때마다 McpServer를 새로 만들고 → 도구를 등록하고 → 요청 하나를 처리한 뒤 버린다.
 * 이걸 '무상태(stateless)' 방식이라 부른다. Workers는 요청마다 다른 서버 머신에서 돌 수 있어서
 * 메모리에 세션을 들고 있지 않는 편이 단순하고 안전하다. 진짜 데이터는 전부 D1에 있다.
 *
 * ── 도구 목록 ──
 *  list_events   : 날짜 범위의 일정 보기
 *  search_events : 제목·메모·태그로 찾기
 *  add_event     : 새 일정 만들기
 *  update_event  : 일정 고치기 / 완료 체크
 *  delete_event  : 일정 지우기
 */

const dateSchema = z
  .string()
  .refine(isDateKey, '날짜는 YYYY-MM-DD 형식의 실제 날짜여야 해요')
  .describe('날짜, YYYY-MM-DD');
const timeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, '시간은 24시간제 HH:MM 형식이어야 해요')
  .describe('시작 시각, 24시간제 HH:MM');
const categorySchema = z
  .enum(CATEGORIES as [string, ...string[]])
  .describe('분류: work(업무), personal(개인), important(중요), idea(아이디어), custom(직접 지정 색)');
const colorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, '색은 #RRGGBB 형식이어야 해요')
  .describe('category가 custom일 때 쓸 색, #RRGGBB');

/**
 * Claude에게 보여 줄 모양으로 일정을 바꾼다.
 * 봉인된 타임캡슐이 아직 열릴 날이 안 됐으면 제목·메모를 숨긴다 —
 * 앱 화면에서도 흐리게 가려 두는 내용이라 Claude도 미리 보면 안 된다.
 */
function present(event: CalendarEvent, todayKey: string) {
  if (isLocked(event, todayKey)) {
    return {
      id: event.id,
      date: event.date,
      locked: true,
      title: `(봉인된 타임캡슐 — ${event.sealedUntil}에 열려요)`,
    };
  }
  return {
    id: event.id,
    date: event.date,
    time: event.time ?? '하루 종일',
    title: event.title,
    ...(event.memo ? { memo: event.memo } : {}),
    category: `${event.category} (${CATEGORY_LABELS[event.category]})`,
    ...(event.projectTag ? { projectTag: event.projectTag } : {}),
    completed: Boolean(event.completed),
  };
}

/** 도구 결과는 '텍스트 덩어리'로 돌려준다. JSON을 예쁘게 찍어 두면 Claude가 읽기 쉽다. */
function ok(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

/** isError: true 를 붙이면 Claude가 '실패했구나' 하고 다른 방법을 찾는다 */
function fail(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

export function createMcpServer(env: Env): McpServer {
  const timeZone = env.TIMEZONE || 'Asia/Seoul';
  const todayKey = () => todayKeyIn(timeZone);

  const server = new McpServer(
    { name: 'my-calendar', version: '1.0.0' },
    {
      // instructions는 연결할 때 Claude에게 한 번 전달되는 '사용 설명서'다
      instructions:
        `사용자의 개인 캘린더 앱 일정이다. 날짜와 시간은 모두 ${timeZone} 기준이다. ` +
        `오늘은 ${todayKey()}이다. 일정을 고치거나 지우기 전에는 list_events나 search_events로 ` +
        'id를 먼저 확인한다. 봉인된 타임캡슐(locked)은 열리는 날 전까지 내용을 보거나 고칠 수 없다.',
      // Workers에서는 기본 검사기(ajv)가 동작하지 않아서 Workers용 검사기를 쓴다
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
    },
  );

  server.registerTool(
    'list_events',
    {
      title: '일정 보기',
      description:
        'from~to 날짜 범위(둘 다 포함)의 일정을 날짜·시간순으로 돌려준다. 하루만 보려면 from과 to를 같게 준다.',
      inputSchema: {
        from: dateSchema,
        to: dateSchema,
        include_completed: z.boolean().optional().describe('완료한 일정도 포함할지 (기본 true)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ from, to, include_completed }) => {
      if (from > to) return fail('from이 to보다 늦어요. 날짜 순서를 확인해 주세요.');
      const today = todayKey();
      let events = await listEvents(env.DB, from, to);
      if (include_completed === false) events = events.filter((e) => !e.completed);
      return ok({ today, count: events.length, events: events.map((e) => present(e, today)) });
    },
  );

  server.registerTool(
    'search_events',
    {
      title: '일정 찾기',
      description:
        '제목·메모·프로젝트 태그에 검색어가 들어간 일정을 최근 날짜부터 찾는다. 날짜 범위는 선택이다.',
      inputSchema: {
        query: z.string().min(1).max(100).describe('찾을 단어'),
        from: dateSchema.optional(),
        to: dateSchema.optional(),
        limit: z.number().int().min(1).max(100).optional().describe('최대 개수 (기본 20)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, from, to, limit }) => {
      const today = todayKey();
      const found = await searchEvents(env.DB, query, { from, to, limit: limit ?? 20 });
      // 잠긴 타임캡슐은 검색에서 빼야 '숨겨진 내용에 그 단어가 있다'는 사실도 새지 않는다
      const visible = found.filter((e) => !isLocked(e, today));
      return ok({ today, count: visible.length, events: visible.map((e) => present(e, today)) });
    },
  );

  server.registerTool(
    'add_event',
    {
      title: '일정 추가',
      description: '새 일정을 만든다. 시간을 빼면 하루 종일 일정이 된다. 만든 일정의 id를 돌려준다.',
      inputSchema: {
        date: dateSchema,
        title: z.string().min(1).max(200).describe('일정 제목'),
        time: timeSchema.optional(),
        memo: z.string().max(5000).optional().describe('메모'),
        category: categorySchema.optional().describe('분류 (기본 personal)'),
        color: colorSchema.optional(),
        project_tag: z.string().max(50).optional().describe('성좌 뷰에서 일정을 묶는 프로젝트 태그'),
      },
    },
    async ({ date, title, time, memo, category, color, project_tag }) => {
      const now = new Date().toISOString();
      // 앱의 addEvent와 같은 모양으로 만든다. id는 앱처럼 UUID.
      const event: CalendarEvent = {
        id: crypto.randomUUID(),
        date,
        title: title.trim(),
        category: (category as CalendarEvent['category']) ?? 'personal',
        createdAt: now,
        updatedAt: now,
        ...(time ? { time } : {}),
        ...(memo?.trim() ? { memo: memo.trim() } : {}),
        ...(category === 'custom' && color ? { color } : {}),
        ...(project_tag?.trim() ? { projectTag: project_tag.trim() } : {}),
      };
      await applyChanges(env.DB, [event]);
      return ok({ added: present(event, todayKey()) });
    },
  );

  server.registerTool(
    'update_event',
    {
      title: '일정 고치기',
      description:
        '기존 일정의 일부 칸만 바꾼다. 넘긴 칸만 바뀌고 나머지는 그대로다. ' +
        'time·memo·project_tag에 null을 주면 그 칸을 비운다(time을 비우면 하루 종일 일정). ' +
        'completed로 완료 체크를 켜고 끌 수 있다.',
      inputSchema: {
        id: z.string().min(1).describe('고칠 일정의 id'),
        date: dateSchema.optional(),
        title: z.string().min(1).max(200).optional(),
        time: timeSchema.nullable().optional(),
        memo: z.string().max(5000).nullable().optional(),
        category: categorySchema.optional(),
        color: colorSchema.optional(),
        project_tag: z.string().max(50).nullable().optional(),
        completed: z.boolean().optional(),
      },
    },
    async ({ id, date, title, time, memo, category, color, project_tag, completed }) => {
      const current = await getEvent(env.DB, id);
      if (!current) return fail(`id가 ${id}인 일정을 찾지 못했어요. list_events로 id를 다시 확인해 주세요.`);
      if (isLocked(current, todayKey())) {
        return fail('봉인된 타임캡슐은 열리는 날 전까지 고칠 수 없어요.');
      }

      // 원래 일정을 복사한 뒤 넘어온 칸만 덮어쓴다.
      // undefined = '안 건드림', null = '비우기'로 구분하는 게 이 함수의 요점이다.
      const next: CalendarEvent = { ...current, updatedAt: new Date().toISOString() };
      if (date !== undefined) next.date = date;
      if (title !== undefined) next.title = title.trim();
      if (time !== undefined) {
        if (time === null) delete next.time;
        else next.time = time;
      }
      if (memo !== undefined) {
        if (memo === null || !memo.trim()) delete next.memo;
        else next.memo = memo.trim();
      }
      if (category !== undefined) next.category = category as CalendarEvent['category'];
      if (color !== undefined) next.color = color;
      if (next.category !== 'custom') delete next.color;
      if (project_tag !== undefined) {
        if (project_tag === null || !project_tag.trim()) delete next.projectTag;
        else next.projectTag = project_tag.trim();
      }
      if (completed !== undefined) next.completed = completed;

      await applyChanges(env.DB, [next]);
      return ok({ updated: present(next, todayKey()) });
    },
  );

  server.registerTool(
    'delete_event',
    {
      title: '일정 지우기',
      description: '일정을 지운다. 되돌릴 수 없으니 지우기 전에 어떤 일정인지 사용자에게 확인한다.',
      inputSchema: { id: z.string().min(1).describe('지울 일정의 id') },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      const current = await getEvent(env.DB, id);
      if (!current) return fail(`id가 ${id}인 일정을 찾지 못했어요.`);
      // 행을 없애지 않고 '지운 흔적'을 남긴다 — 앱이 다음 동기화 때 이걸 보고 따라 지운다
      const marker: DeletedMarker = { id, deleted: true, updatedAt: new Date().toISOString() };
      await applyChanges(env.DB, [marker]);
      return ok({ deleted: { id, date: current.date, title: isLocked(current, todayKey()) ? '(타임캡슐)' : current.title } });
    },
  );

  return server;
}

/**
 * /mcp 로 들어온 요청 하나를 처리한다.
 * enableJsonResponse: true — 결과를 SSE 스트림 대신 평범한 JSON 응답으로 돌려준다.
 * 도구가 오래 걸리지 않으니 스트림이 필요 없고, 이쪽이 디버깅도 쉽다.
 */
export async function handleMcpRequest(request: Request, env: Env): Promise<Response> {
  const server = createMcpServer(env);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // undefined = 세션 없음(무상태)
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
