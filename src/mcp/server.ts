/**
 * 公開 MCP 的工具定義（ADR-0014）。每個請求由 createMcpHandler 呼叫 factory 建一個新的 McpServer（stateless）。
 *
 * 工具一律以呼叫者的 AuthData（委派憑證）轉呼叫既有 REST handler，沿用 handler 裡全部的權限檢查
 * （存取範圍、行程範圍、成員角色）；不直接查表，避免漏掉 handler 內的檢查。
 */
import { McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AuthData, Env } from '../env';
import type { LegacyContext } from '../legacy';
import { hasTripScope, TRIP_READ_SCOPE, type AccessScope } from '../lib/permissions';
import { onRequestGet as myTripsGet } from '../routes/handlers/my-trips';

/** 由 /mcp 路由放進 authInfo.extra，factory 與工具用它拿到呼叫者與 bindings。 */
export interface McpCallerContext {
  auth: AuthData;
  env: Env;
  request: Request;
}

/** 每個工具需要的存取範圍（/mcp 對 MCP OAuth token 回 403 insufficient_scope 時用；工具內仍各自檢查）。 */
export const MCP_TOOL_SCOPES: Record<string, AccessScope> = {
  listMyTrips: TRIP_READ_SCOPE,
};

export const MCP_SERVER_INFO = { name: 'tripline', version: '0.1.0' } as const;

const TripSummary = z.object({
  tripId: z.string(),
  name: z.string().nullable(),
  title: z.string().nullable(),
  owner: z.string().nullable(),
  ownerDisplayName: z.string().nullable(),
  ownerUserId: z.string().nullable(),
  role: z.string(),
  countries: z.string().nullable(),
  updatedAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  totalDays: z.number(),
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  memberCount: z.number(),
});

/** 以呼叫者身分執行既有的舊 handler（不經 HTTP、不經 bearerAuth：身分已由 /mcp 驗過）。 */
async function callHandler(
  handler: (c: LegacyContext) => Response | Promise<Response>,
  caller: McpCallerContext,
  path: string,
  params: Record<string, string> = {},
): Promise<Response> {
  const url = new URL(path, caller.request.url);
  return handler({
    request: new Request(url, { method: 'GET' }),
    env: caller.env,
    params,
    data: { auth: caller.auth },
    waitUntil: () => {},
    passThroughOnException: () => {},
    functionPath: url.pathname,
  });
}

function callerFrom(ctx: McpRequestContext): McpCallerContext {
  const caller = ctx.authInfo?.extra?.caller as McpCallerContext | undefined;
  // /mcp 路由一定會帶；沒帶代表接線錯誤，fail closed
  if (!caller) throw new Error('mcp: missing caller context');
  return caller;
}

export function createTriplineMcpServer(ctx: McpRequestContext): McpServer {
  const caller = callerFrom(ctx);
  const server = new McpServer(MCP_SERVER_INFO);

  server.registerTool(
    'listMyTrips',
    {
      title: '我的行程列表',
      description: '列出目前使用者能存取的行程（自己擁有或受邀加入的），只含存取權杖行程範圍內的行程。需要 trips:read。',
      inputSchema: z.object({}),
      outputSchema: z.object({ trips: z.array(TripSummary) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (!hasTripScope(caller.auth, TRIP_READ_SCOPE)) {
        return { isError: true, content: [{ type: 'text', text: '存取範圍不足：需要 trips:read' }] };
      }
      const res = await callHandler(myTripsGet as never, caller, '/api/my-trips');
      if (!res.ok) return { isError: true, content: [{ type: 'text', text: `讀取行程失敗（HTTP ${res.status}）` }] };
      const trips = (await res.json()) as z.infer<typeof TripSummary>[];
      return { structuredContent: { trips }, content: [{ type: 'text', text: JSON.stringify({ trips }) }] };
    },
  );

  return server;
}
