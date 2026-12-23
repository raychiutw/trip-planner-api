import { z } from 'zod';

export const HEALTH_SEVERITIES = ['high', 'medium', 'low'] as const;
export const HEALTH_DIMENSIONS = ['timing', 'distance', 'meals', 'sights', 'hotel'] as const;
export const MAX_HEALTH_FINDINGS = 100;

const targetDay = z.number().int().min(1).max(365).optional().describe('第幾天');
const targetEntry = z.number().int().positive().optional().describe('行程項目 id（getDay 的 timeline[].id）');
const NEEDS_TARGET = { message: '至少要有 day 或 entry_id' };

export const healthFindingSchema = z.object({
  severity: z.enum(HEALTH_SEVERITIES).describe('high＝影響能否成行；medium＝體驗打折；low＝可選優化'),
  dimension: z.enum(HEALTH_DIMENSIONS).optional().describe('審查維度'),
  title: z.string().trim().min(1).max(60).describe('簡短標題（建議 15 字內）'),
  description: z.string().max(400).describe('具體描述：哪一站、為何有問題、影響為何'),
  suggestion: z.string().trim().min(1).max(200).optional().describe('建議怎麼修'),
  action_target: z.object({
    day: targetDay, entry_id: targetEntry,
  }).strict().refine((t) => t.day !== undefined || t.entry_id !== undefined, NEEDS_TARGET)
    .optional().describe('點選後要帶使用者去的位置'),
  actionTarget: z.object({
    day: targetDay, entryId: targetEntry,
  }).strict().refine((t) => t.day !== undefined || t.entryId !== undefined, NEEDS_TARGET)
    .optional().describe('同 action_target，用 getHealthCheck 讀出來的寫法；兩者擇一'),
}).strict().refine((f) => !(f.action_target && f.actionTarget), { message: 'action_target 與 actionTarget 只能擇一' });

export const healthFindingsSchema = z.array(healthFindingSchema).max(MAX_HEALTH_FINDINGS);

type HealthFindingInput = z.infer<typeof healthFindingSchema>;
export type HealthFinding = Omit<HealthFindingInput, 'actionTarget'>;

function normalizeFinding({ actionTarget, ...finding }: HealthFindingInput): HealthFinding {
  if (!actionTarget) return finding;
  const { day, entryId } = actionTarget;
  return { ...finding, action_target: { ...(day !== undefined ? { day } : {}), ...(entryId !== undefined ? { entry_id: entryId } : {}) } };
}

function issuePath(path: ReadonlyArray<PropertyKey>): string {
  let out = 'findings';
  for (const seg of path) out += typeof seg === 'number' ? `[${seg}]` : `.${String(seg)}`;
  return out;
}

export function parseHealthFindings(raw: unknown): { ok: true; findings: HealthFinding[] } | { ok: false; error: string } {
  const r = healthFindingsSchema.safeParse(raw);
  if (r.success) return { ok: true, findings: r.data.map(normalizeFinding) };
  const lines = r.error.issues.slice(0, 5).map((i) => {
    const keys = i.code === 'unrecognized_keys' ? `（${i.keys.join('、')}）` : '';
    return `${issuePath(i.path)}：${i.message}${keys}`;
  });
  return { ok: false, error: `findings 格式不正確，整份報告未寫入。${lines.join('；')}` };
}

export function healthCheckPromptText(tripId: string): string {
  return `請以資深旅遊規劃師的角度審視 Tripline 行程 ${tripId}，產出健檢報告，最後用 saveHealthReport 寫回 Tripline。

**步驟**
1. 用 getTrip、listDays（full=true）或逐天 getDay 讀完整份行程；再用 getTripNotes 看航班與住宿筆記。
2. 依下列準則逐天檢查。
3. 呼叫 saveHealthReport({ tripId: "${tripId}", findings })。寫入會直接取代這個行程目前的健檢報告；沒有問題就傳 findings: []。
4. 寫入失敗（工具回錯誤）要如實告知使用者，不要說已完成。

**5 個審查維度（dimension 欄位用這 5 個 key）**
1. \`timing\` — 時間配置：過密、空檔、開閉店衝突、飯店入住的緩衝時間
2. \`distance\` — 移動：距離過長、繞路、來回擺盪、移動時間不合理
3. \`meals\` — 餐飲：缺午晚餐、用餐間隔過長、餐廳營業時間衝突
4. \`sights\` — 景點：漏掉必排、必看景點落空、同類景點重複
5. \`hotel\` — 住宿：看類型為住宿的停留點與住宿筆記；飯店未連上路線、跨日不合理、評分偏低

**距離與移動時間鐵則（timing、distance 兩維度必讀）**
所有移動時間與距離一律以 getDay 每個行程項目的 \`travel.min\`、\`travel.distance_m\` 為準——那是系統實際記錄值（Google 實測或手填）。**嚴禁**自行以地理位置、直線距離或常識估算。某段沒有記錄移動時間時，不得據此判斷過密、過長或衝突，至多提示「該段移動資料尚未計算」；標為同一地點（免交通）的段是刻意無移動，不是缺資料。標為大眾運輸的段，記錄時間可能是以駕車路線估算，實際搭乘可能更久；評估接續是否過緊時請保守看待，但仍不得自行改算數值。

**嚴重程度（severity）**
- \`high\`：影響行程能否成行（時間軸物理上不可行、必排景點時間衝突）
- \`medium\`：體驗會打折（繞路 30 分鐘以上、缺餐、開閉店）
- \`low\`：可選優化（評分偏低、可加更順路的景點）

**用詞（title、description、suggestion）**
- 使用繁體中文，不要用資料欄位的英文借詞：entry→景點、min→分鐘、km→公里、POI→景點、check-in→入住、buffer→緩衝時間、rating→評分、travel→移動、polyline→路線。
- 例：不要寫「Day 2 重疊 entry 877」，寫「Day 2 第 877 號景點重疊」。

**findings 格式**（陣列，最多 ${MAX_HEALTH_FINDINGS} 項；不能有其他欄位，任何一項不合格整份都不會寫入）
\`\`\`json
[{
  "severity": "high|medium|low",
  "dimension": "timing|distance|meals|sights|hotel",
  "title": "簡短標題（15 字內，上限 60 字）",
  "description": "具體描述：哪一站、為何有問題、影響為何（120 字內，上限 400 字）",
  "suggestion": "建議怎麼修（80 字內，上限 200 字，可省略）",
  "action_target": { "day": 2, "entry_id": 42 }
}]
\`\`\`
dimension、suggestion、action_target 可省略；action_target 至少要有 day 或 entry_id。getHealthCheck 讀出來的 actionTarget（entryId）可以原樣寫回。

範例：
\`\`\`json
[
  {"severity":"high","dimension":"timing","title":"Day 2 飯店入住衝突","description":"Day 2 末站 17:10 結束，但移動 45 分鐘後 17:30 入住物理上不可行","suggestion":"把 Day 2 末站換成更近的景點，或前移時間","action_target":{"day":2,"entry_id":42}},
  {"severity":"low","dimension":"sights","title":"可加美麗海水族館","description":"Day 5 北上路線順路 5 公里，是沖繩必排景點","suggestion":"插入 Day 5 上午","action_target":{"day":5}}
]
\`\`\``;
}
