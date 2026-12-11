/**
 * 公開 MCP 工具輸出交給第三方之前的**唯一出口**（#109）。
 *
 * 讀取與寫入工具的成功結果都經過這裡。其他成員的 email、緊急聯絡人電話等個資要不要遮罩，
 * owner 尚未決定；決定後只改這個函式（例如依 toolName 與 caller.auth 遮罩欄位），工具本身不用動。
 * 目前原樣回傳。
 */
import type { McpCallerContext } from './call-handler';

export function presentToolOutput(_toolName: string, _caller: McpCallerContext, data: unknown): unknown {
  return data;
}
