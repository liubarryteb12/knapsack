# AI 拆解双模式多轮对话实施计划

> 日期：2026-11-23
> 目标：依据 `docs/superpowers/specs/2026-11-23-ai-decompose-dialogue-design.md` 实施 Knapsack 目标模块 AI 拆解升级
> 范围：只写计划，不改代码，不提交 git
> 顺序：按设计 spec 第 14 节执行，细化到文件与函数级别

## 0. 计划基线

### 0.1 输入与现状

实施依据为 [设计规格](../specs/2026-11-23-ai-decompose-dialogue-design.md)，其中 10 项设计决策已确认，不再征询。当前代码处于 v1.6.0 发布后的未提交改动状态，`AiWizardModal.vue` 已支持「AI 再梳理」两轮流程，`prompts.ts` 已含 `ExistingGoalContext` 与 `PROMPT_VERSION = 2`，`aiDecompose.ts` 已含 `externalId` 兜底，`services/goalContext.ts` 与 `scripts/test-goal-revisit.ts` 为新增未跟踪文件。实施时以工作区现有文件为起点，不回滚这些改动。

### 0.2 全局约束

1. 只新增 `services/aiDialogue.ts`，其余改动集中在 `prompts.ts`、`services/aiDecompose.ts`、`services/goalContext.ts`、`components/AiWizardModal.vue`、`docs/GOALS_MODULE_SPEC.md` 与测试脚本。
2. 所有网络调用继续只出现在 `src/mods/mod-goals/services/aiDecompose.ts`。`aiDialogue.ts` 不出现 `fetch`、`XMLHttpRequest`、`WebSocket`、`navigator.sendBeacon`，因此不改 `scripts/audit-release-boundaries.ts` 白名单。测试脚本放在 `scripts/`，不在 `src/` 审计范围。
3. `goal-pack.v1` schema、导入计划、导入事务、幂等键、重复导入确认、本地 status 保护全部不动。
4. 旧导出 `askClarifications()`、`decompose()`、`extractJson()`、`AiDecomposeError`、`PROMPT_VERSION` 保留。旧函数加 `@deprecated` 注释，不改行为。
5. 不设最大轮数常量，不实现强制收口。上下文窗口“最近 6 对问答”只用于 prompt 长度控制。
6. 全文和代码注释不使用破折号，用逗号、冒号、句号、括号表达逻辑关系。

### 0.3 阶段总览

| 阶段 | spec 第 14 节对应项 | 主要产物 |
|---|---|---|
| 1 | 1 | `prompts.ts` 协议类型、zod schema、双模式 prompt、出包 prompt、`PROMPT_VERSION = 3` |
| 2 | 2 | `aiDecompose.ts` 的 `callChatMessages()`、`requestAssistantTurn()`、`decomposeFromDialogue()` |
| 3 | 3 | 新建 `aiDialogue.ts`，会话引擎、capture/frontier、批次校验、上下文压缩、草稿迁移纯函数 |
| 4 | 4 | `goalContext.ts` 补 goal/milestone status 投影，`existingGoalBlock()` 输出状态 |
| 5 | 5 | `AiWizardModal.vue` 双模式卡片、批次问答 UI、决策点、草稿 v2 迁移与恢复 |
| 6 | 6 | U1 到 U15、S1 到 S13、UI 人工验收脚本与映射表 |
| 7 | 7 | `docs/GOALS_MODULE_SPEC.md` §5.4、§6 回填 |

---

## 阶段 1：`prompts.ts` 协议与提示词

### 1.1 文件

`src/mods/mod-goals/prompts.ts`

### 1.2 修改点

#### 1.2.1 版本与既有导出

1. 将 `export const PROMPT_VERSION = 2` 改为 `export const PROMPT_VERSION = 3`。
2. 保留 `DATA_NOTE`、`DATA_NOTE_FALLBACK`、`ClarificationAnswer`、`ClarificationQuestion`、`buildClarifyPrompt()`、`buildDecomposePrompt()` 的导出签名与行为。
3. 为避免出包 prompt 重复维护字段规范，新增私有常量 `GOAL_PACK_SPEC_BLOCK`，把 `buildDecomposePrompt()` 中“字段规范”“输出示例”“硬性约束”的公共部分抽入。`buildDecomposePrompt()` 改为拼装该常量，输出文本保持现有顺序，确保现有回归不红。

#### 1.2.2 新增共享常量与类型

新增以下导出，作为 UI、服务、测试共用的单一来源：

```ts
export const MIN_DIALOGUE_ROUNDS = 3
export const MAX_RECENT_TURN_PAIRS = 6
export const MAX_FRONTIER_ITEMS = 7
export const MAX_CAPTURE_ITEM_LENGTH = 200

export type DialogueMode = 'brainstorm' | 'grill'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface DialogueCapture {
  insights: string[]
  decisions: string[]
  assumptions: string[]
  openQuestions: string[]
  frontier: string[]
}

export interface DialogueQuestion {
  id: string
  text: string
  why?: string
  layer?: 'goal' | 'milestone' | 'task' | 'cycle'
  options: string[]
  recommendation?: string
}

export interface DialogueAnswer {
  questionId: string
  selectedOptions: string[]
  customText?: string
  skipped: boolean
  skipReason?: 'skipped' | 'unknown'
  adoptedRecommendation?: boolean
}

export interface DialogueTurn {
  id: string
  speaker: 'assistant' | 'user'
  text: string
  questions?: DialogueQuestion[]
  answers?: DialogueAnswer[]
  capture?: Partial<DialogueCapture>
  createdAt: string
}

export interface DialogueSession {
  version: 2
  mode: DialogueMode
  seed: string
  turns: DialogueTurn[]
  capture: DialogueCapture
  round: number
  phase: 'awaiting_user' | 'decision'
  source: { kind: 'idea' | 'goal' | 'freeform'; id?: string }
  updatedAt: string
}

export interface AssistantTurnPayload {
  text: string
  questions: DialogueQuestion[]
  capture: Partial<DialogueCapture>
  frontier: string[]
}

export interface DialogueDecomposeInput {
  seed: string
  mode: DialogueMode
  capture: DialogueCapture
  turns: readonly DialogueTurn[]
  existing?: ExistingGoalContext
}
```

`DialogueSession` 不设 `ready` 字段。`phase = 'decision'` 对应 UI 决策点，不表示 AI 判定收口。

#### 1.2.3 扩展 `ExistingGoalContext`

在 `ExistingGoalContext.goal` 增加 `status?: string`，在 `milestones[]` 增加 `status?: string`。`tasks[]` 已有 `status`，不改。该字段只用于 prompt 投影，不改实体 schema。

#### 1.2.4 新增 zod 协议 schema

从 `zod` 导入 `z`，在 `prompts.ts` 中定义协议校验，避免 `aiDecompose.ts` 与 `aiDialogue.ts` 循环依赖：

1. `dialogueCaptureSchema`：`insights`、`decisions`、`assumptions`、`openQuestions`、`frontier` 均为可选字符串数组。
2. `baseDialogueQuestionSchema`：`id` 非空，`text` 非空，`why` 可选，`layer` 枚举可选，`options` 为 2 到 4 个非空字符串，`recommendation` 可选。用 `.superRefine()` 校验 `options` 去重。
3. `buildDialogueQuestionSchema(mode: DialogueMode)`：在 `grill` 模式下追加校验，`recommendation` 与 `why` 必填，且 `recommendation` 必须出现在 `options` 中。`brainstorm` 模式不强制推荐答案。
4. `buildAssistantTurnSchema(mode: DialogueMode)`：`text` 最长 120 字，`questions` 长度 5 到 7，`capture` 用 `dialogueCaptureSchema`，`frontier` 为字符串数组。追加 `.superRefine()` 校验同批 `question.id` 与 `text` 不重复，并逐个套用 `buildDialogueQuestionSchema(mode)`。
5. `buildDialogueAnswerSchema(question: Pick<DialogueQuestion, 'options' | 'recommendation'>)`：
   - `skipped === true` 时必须给出 `skipReason`，允许 `selectedOptions` 与 `customText` 同时为空。
   - `skipped === false` 时 `selectedOptions` 与 `customText` 不得同时为空。
   - `selectedOptions` 每一项必须在 `question.options` 中。
   - `adoptedRecommendation === true` 时必须存在 `recommendation` 且包含在 `selectedOptions` 中。
6. `buildDialogueTurnSchema(questions: readonly DialogueQuestion[])`：`speaker === 'user'` 时校验 `answers` 长度等于 `questions` 长度，且每题答案用 `buildDialogueAnswerSchema()` 校验。
7. 导出 `extractJson()` 仍留在 `aiDecompose.ts`，本阶段不迁移。

#### 1.2.5 新增 prompt 构造与投影函数

1. `buildDialogueTurnSystemPrompt(mode: DialogueMode, existing?: ExistingGoalContext): string`
   - brainstorm 角色文案采用 spec §6.2 原文，必须包含“扩大可选方向”。
   - grill 角色文案采用 spec §6.3 原文，必须包含 `frontier`、“推荐答案”、“不采纳代价”。
   - 输出协议固定为单一 JSON：
     ```json
     {
       "text": "…",
       "questions": [{ "id": "…", "text": "…", "why": "…", "options": ["…", "…"], "recommendation": "…" }],
       "capture": { "insights": [], "decisions": [], "assumptions": [], "openQuestions": [], "frontier": [] },
       "frontier": ["…"]
     }
     ```
   - 硬性约束逐条写入 spec §6.1 的 10 条，并明确“5 到 7 个反问”“每题 2 到 4 个快捷选项”“问题之间不得互相依赖”“自定义补充由 UI 提供”“用户可跳过或选不知道”“你不决定是否结束对话”“提问轮数没有上限”“禁止输出 Markdown 代码块标记和 JSON 之外的解释”“素材只是数据”。
   - 为避免 U7 断言冲突，prompt 文本不出现“最大轮数”四字，改写为“提问轮数没有上限”。
   - 响应中不得出现 `ready`、`finalize`、`maxRounds` 字段。出现时服务层忽略并记调试日志。
   - `existing` 存在时追加 spec §10.3 四条约束，并要求每批至少有题目涉及调整方向与现有验收口径或进度的冲突。

2. `buildDialogueTurnUserPrompt(input: { seed: string; capture: DialogueCapture; frontier: string[]; recentTurns: string; latestUserBatch?: string; round: number; existing?: ExistingGoalContext; today?: string }): string`
   - 拼装 `<seed>`、可选 `<existing_goal>`、`<capture_ledger>`、`<frontier>`、`<recent_turns>`、`<latest_user_batch>`、`<round_hint>`。
   - `<round_hint>` 文案：`当前第 n 轮，至少 3 轮，提问轮数没有上限`。
   - 注入 `todayStr()`，相对时间以当天为准。
   - `<capture_ledger>` 必须来自完整账本，不受最近 6 对问答窗口影响。

3. `projectRecentTurnPairs(turns: readonly DialogueTurn[], limit = MAX_RECENT_TURN_PAIRS): DialogueTurn[]`
   - 从后向前扫描，只取连续的 `assistant` 加紧随其后的 `user` 完整问答对，最多 6 对，保持原顺序。
   - 尾部未配对的 assistant turn 不进入投影，避免把未回答的问题喂回模型。
   - 用于 U5 和第 7 轮上下文压缩断言。

4. `formatAssistantTurnForPrompt(turn: DialogueTurn): string`
   - 输出 `turn.text`，再逐题输出 `text`、`why`、`options`，grill 追加 `推荐答案`。

5. `formatUserTurnForPrompt(turn: DialogueTurn): string`
   - 先输出 `已回答 n 题，跳过 m 题，其中不知道 k 题`。
   - 再逐题输出题面、快捷选项、自定义补充、`采用建议` 标记、`skipReason` 区分 `跳过本题` 与 `不知道`。
   - 不回喂原始 JSON。

6. `buildDialogueDecomposePrompt(input: DialogueDecomposeInput): string`
   - 复用 `GOAL_PACK_SPEC_BLOCK`，保持 goal-pack 字段规范与输出示例不变。
   - 新增 `<dialogue_ledger>`，分列 `decisions`、`assumptions`、`openQuestions`、`frontier`，并写明“未确认、被跳过、留在 frontier 的事项只能进 assumptions，不得写成确定事实”。
   - 新增 `<dialogue>`，按 spec §6.4 投影全部轮次，使用 `formatAssistantTurnForPrompt()` 与 `formatUserTurnForPrompt()`。
   - mode 专属收口策略：brainstorm 选一个最适合落地的方向，未选方向写入 `assumptions` 或 `raw`；grill 只按已确认 `decisions` 出包，未决点进入 `assumptions`。
   - `existing` 存在时追加 `<existing_goal>` 与沿用 ID、不删除已有项、status 不覆盖约束。

#### 1.2.6 `existingGoalBlock()` 输出扩展

1. 目标行后新增 `状态：${g.status || '（空）'}`。
2. 里程碑行末追加 `（${m.status}）`，仅当 `m.status` 有值时。
3. 任务与子任务状态输出保持现状。

### 1.3 阶段验收标准

1. `PROMPT_VERSION === 3`，旧四个导出签名不破坏。
2. U1 到 U3、U6 到 U8、U11 所需字符串与 schema 均可从 `prompts.ts` 导入验证。
3. 5 题与 7 题合法，4 题与 8 题被拒；每题 2 到 4 个选项合法，缺失或越界被拒。
4. grill 缺少 `recommendation`、`why` 或推荐不在选项内均被拒。
5. 同一批重复 `id` 或重复 `text` 被拒。
6. `projectRecentTurnPairs()` 对 7 对问答只返回后 6 对，且顺序正确。
7. `buildDialogueTurnSystemPrompt('grill')` 不含“最大轮数”字样。
8. `buildDialogueDecomposePrompt()` 含 `<dialogue_ledger>`、四类账本字段、未确认不写事实约束。
9. 现有 `scripts/test-goal-revisit.ts` 通过，旧 `buildClarifyPrompt()` 与 `buildDecomposePrompt()` 输出断言未失效。

---

## 阶段 2：`aiDecompose.ts` 服务调用层

### 2.1 文件

`src/mods/mod-goals/services/aiDecompose.ts`

### 2.2 修改点

#### 2.2.1 `callChatMessages()`

新增导出：

```ts
export async function callChatMessages(
  config: AiConfig,
  messages: ChatMessage[],
  options: { temperature: number; timeoutMs: number; signal?: AbortSignal },
): Promise<string>
```

实现要点：

1. 从现有 `callChat()` 抽出请求骨架，请求体改为 `{ model, messages, temperature }`，`messages` 直接透传 `{ role, content }`。
2. 保留 API Key 检查、手动超时合并外部取消、`/chat/completions` 路径、401/403/5xx 错误文本、`已取消` 与 `网络不通或请求超时` 映射、响应内容缺失检查。
3. 不启用 `stream`，不引入 function calling。
4. 现有私有 `callChat()` 改为 wrapper：`return callChatMessages(config, [{ role: 'user', content: prompt }], options)`，保证旧 `askClarifications()` 与 `decompose()` 行为不变。

#### 2.2.2 单轮格式错误类型与重试

1. 新增 `class AiTurnFormatError extends AiDecomposeError {}`，仅用于可重试的格式错误。
2. 新增 `export function parseAssistantTurnPayload(text: string, mode: DialogueMode): AssistantTurnPayload`
   - 调用 `extractJson(text)`。
   - 用 `buildAssistantTurnSchema(mode).safeParse()` 校验。
   - 失败时抛 `AiTurnFormatError`，消息复用 `issuesText()`，最多列 6 条字段错误。
   - 对 `ready`、`finalize`、`maxRounds` 等非协议字段只记 `console.debug`，不失败。
3. 新增 `export async function requestAssistantTurn(config, input, signal?)`
   - `input` 形状：
     ```ts
     {
       mode: DialogueMode
       messages: ChatMessage[]
       validatePayload?: (payload: AssistantTurnPayload) => void
     }
     ```
   - temperature：brainstorm `0.8`，grill `0.5`；timeout `30_000`。
   - 首次调用 `callChatMessages()`，解析后执行 `validatePayload?.()`。校验回调抛 `AiTurnFormatError` 时同样进入重试。
   - 仅捕获 `AiTurnFormatError` 重试 1 次。网络、超时、HTTP 错误、用户取消不重试，直接抛原 `AiDecomposeError`。
   - 重试消息在 `messages` 副本末尾追加一条 user：`上一轮输出未通过校验：${message}\n请严格按输出 JSON 协议重新输出一个合法对象。`
   - 二次失败抛 `AiDecomposeError`，消息包含两次错误与首次原文前 400 字。
   - 返回合法 `AssistantTurnPayload`，不修改传入 `messages`。

#### 2.2.3 `decomposeFromDialogue()`

新增导出：

```ts
export async function decomposeFromDialogue(
  config: AiConfig,
  input: DialogueDecomposeInput,
  signal?: AbortSignal,
): Promise<{ pack: GoalPack; raw: string; retried: boolean }>
```

实现要点：

1. 组装 `buildDialogueDecomposePrompt(input)`，调用 `callChatMessages()`，temperature `0.3`，timeout `90_000`。
2. 新增私有 `normalizePackExternalIds(pack: GoalPack): GoalPack`，把现有 `decompose()` 中 goal、milestone、task、children、idea、cycle 的 slug 兜底逻辑原样抽入。`decompose()` 与 `decomposeFromDialogue()` 共用该函数。
3. 校验流程沿用 `goalPackSchema.safeParse()` 与 `extractJson()`，强制 `source: 'knapsack-ai'`。
4. 失败时回喂具体校验错误重试 1 次，二次失败按现有格式抛出两次错误与原文片段。
5. 返回形状与 `decompose()` 完全一致，UI 无需分支处理 pack 结构。

#### 2.2.4 兼容性收尾

1. `askClarifications()`、`decompose()` 上方添加 `/** @deprecated 旧两轮流程保留供兼容与测试，新 UI 使用 requestAssistantTurn 与 decomposeFromDialogue */`。
2. `export { PROMPT_VERSION }` 保留，值为 3。
3. 网络白名单仍只命中本文件。

### 2.3 阶段验收标准

1. `callChatMessages()` 发出的请求体 `messages` 为数组，首轮含 `system` 与 `user` 两条。
2. 首轮非法 JSON 重试成功，二次非法抛错且错误消息含原文前 400 字。
3. 网络错误、401、用户取消不进入格式重试。
4. `decomposeFromDialogue()` 返回合法包，`externalId` 兜底与旧 `decompose()` 完全一致。
5. mock `fetch` 下 S2、S3、S13 可测；旧 `askClarifications()` 与 `decompose()` 调用签名不变。

---

## 阶段 3：新建 `aiDialogue.ts` 会话引擎

### 3.1 文件

新增 `src/mods/mod-goals/services/aiDialogue.ts`

### 3.2 依赖方向

`prompts.ts` 提供类型与 schema，`aiDecompose.ts` 提供 `callChatMessages()`、`requestAssistantTurn()`、`decomposeFromDialogue()`。`aiDialogue.ts` 只编排状态，不直接调用 `fetch`。

### 3.3 新增函数

#### 3.3.1 会话创建与账本

1. `createEmptyCapture(): DialogueCapture`
   - 返回五个空数组的新对象，避免共享引用。

2. `createDialogueSession(input: { mode: DialogueMode; seed: string; source: DialogueSession['source']; now?: Date }): DialogueSession`
   - `version: 2`，`round: 0`，`turns: []`，`capture: createEmptyCapture()`，`phase: 'awaiting_user'`。
   - `turn.id`、后续 `session.updatedAt` 使用 `nanoid(10)` 与 `new Date().toISOString()`。

3. `mergeCaptureIncrement(base: DialogueCapture, increment: Partial<DialogueCapture>, frontier: readonly string[]): DialogueCapture`
   - 五个字段分别合并，逐条 `trim()`，丢弃空串，单条截断到 200 字，去重，保持首次出现顺序。
   - `frontier` 取 `increment.frontier ?? frontier`，截断到 7 条。
   - 返回新对象，不修改入参。

4. `applyAnswerCapture(capture: DialogueCapture, answers: readonly DialogueAnswer[], frontier: readonly string[]): { capture: DialogueCapture; frontier: string[] }`
   - 对 `skipped === true` 的答案，根据 `skipReason` 生成 `跳过本题：{题面}` 或 `不知道：{题面}`，写入 `assumptions`。
   - 被跳过条目的题面若不在 frontier 中，追加到 frontier 尾部；已在 frontier 中的移到尾部，标记为低优先级。
   - 对 `skipped === false` 的答案，若 frontier 中有与题面完全相同的条目则移除。这里只做确定性字符串匹配，不做语义猜测。
   - 返回新 capture 与新 frontier。

#### 3.3.2 消息组装与校验

1. `createPayloadValidator(session: DialogueSession, mode: DialogueMode): (payload: AssistantTurnPayload) => void`
   - 用 `buildAssistantTurnSchema(mode)` 校验。
   - 再校验 `payload.question.id` 不在 session 历史 assistant turns 中，题面不在历史题面中。
   - 失败抛 `AiTurnFormatError`，由阶段 2 的 `requestAssistantTurn()` 捕获重试。

2. `buildDialogueMessages(input: { session: DialogueSession; existing?: ExistingGoalContext; today?: string }): ChatMessage[]`
   - 第一条：`{ role: 'system', content: buildDialogueTurnSystemPrompt(session.mode, existing) }`。
   - 第二条：`{ role: 'user', content: buildDialogueTurnUserPrompt({ seed: session.seed, capture: session.capture, frontier: session.capture.frontier, recentTurns, latestUserBatch, round: session.round + 1, existing, today }) }`。
   - `recentTurns` 来自 `projectRecentTurnPairs(session.turns)`，每条按 `formatAssistantTurnForPrompt()` 与 `formatUserTurnForPrompt()` 渲染。超过 6 对时更早轮次不进消息。
   - 历史 assistant 与 user 轮次按原顺序交错追加。
   - 若 session 末尾是孤立的 user turn，例如旧草稿迁移产生的恢复轮，则作为 `latestUserBatch` 注入第二条 user 素材，不重复追加历史。
   - 最终追加 user 指令：`请提出下一批 5 到 7 个反问，每题附 2 到 4 个快捷选项，只输出 JSON。`
   - U4 断言首轮只有 system 与 seed user；U5 断言第 7 轮 assistant 消息数为 6，且 capture 与 frontier 完整。

3. `validateBatchAnswers(questions: readonly DialogueQuestion[], answers: readonly DialogueAnswer[]): string[]`
   - 用 `buildDialogueTurnSchema(questions)` 校验，返回错误字符串数组，空数组表示通过。
   - 用于 UI 提交前高亮未作答题号。

#### 3.3.3 transcript 推进

1. `appendAssistantTurn(session: DialogueSession, payload: AssistantTurnPayload, now?: Date): DialogueSession`
   - 调用 `createPayloadValidator()` 做最后一道校验。
   - `mergeCaptureIncrement()` 合并 capture 与 frontier，追加 assistant turn，`round + 1`，`phase` 保持当前值，`updatedAt` 更新。
   - 返回新 session，未通过校验时抛出且不修改原 session。

2. `appendUserTurn(session: DialogueSession, questions: readonly DialogueQuestion[], answers: readonly DialogueAnswer[], now?: Date): DialogueSession`
   - 先 `validateBatchAnswers()`，失败抛 `AiDialogueError`。
   - `applyAnswerCapture()` 处理跳过与 frontier。
   - `text` 由服务层生成：`已回答 n 题，跳过 m 题，其中不知道 k 题`。
   - 追加 user turn，设置 `phase: 'decision'`，更新 `updatedAt`。
   - 不发起任何模型请求。

3. `canFinalizeDialogue(session: DialogueSession | null): boolean`
   - `session !== null && session.phase === 'decision' && session.round >= MIN_DIALOGUE_ROUNDS`。
   - 不含最大轮数判断。

4. `getCurrentQuestions(session: DialogueSession | null): DialogueQuestion[]`
   - 从最后一个 assistant turn 读取 `questions`，没有则空数组。

5. `getCurrentAnswers(session: DialogueSession | null): DialogueAnswer[]`
   - 从最后一个 user turn 读取 `answers`，没有则空数组。

#### 3.3.4 草稿纯函数

1. `interface AiWizardDraftV2 { schemaVersion: 2; step: 'input' | 'dialogue' | 'converged'; ideaText: string; mode?: DialogueMode; session?: DialogueSession; updatedAt: string }`

2. `migrateLegacyDraft(raw: unknown): { draft: AiWizardDraftV2; migrated: boolean } | null`
   - 识别无 `schemaVersion` 或 `schemaVersion === 1` 且含 `ideaText` 的旧草稿。
   - 创建 `DialogueSession`，`mode: 'brainstorm'`，`source.kind: 'freeform'`，`round: 0`。
   - 旧问题与回答拼成一条 user turn，文本格式严格为：
     ```text
     从旧版草稿恢复：
     1. {question} {answer 或 用户未回答}
     ```
   - `unknown[id] === true` 或答案为空的问题写入 `capture.assumptions`，文案带 `用户未回答` 与题面。
   - `phase: 'awaiting_user'`，不设置任何收口标记，旧 QA 不计入 3 轮。
   - 立即返回 v2 draft，`migrated: true`，由 UI 同步写回 localStorage。

3. `parseDraft(raw: unknown): AiWizardDraftV2 | null`
   - `schemaVersion === 2` 时按字段做宽松校验。
   - 若 `step === 'converged'` 但 session 缺少完整最后一对问答，回退为 `step: 'dialogue'`、`session.phase: 'awaiting_user'`，不弹错。
   - 草稿损坏或字段不可识别时返回 `null`，UI 从 input 开始。

4. `serializeDraft(draft: AiWizardDraftV2): string`
   - `JSON.stringify(draft)`。localStorage 写入异常由 UI 静默吞掉。

### 3.4 阶段验收标准

1. 首轮消息为 system 加 user，提示语要求 5 到 7 反问，U4 通过。
2. 第 7 轮消息仅含最近 6 对问答，完整 capture 与 frontier 仍在，U5 通过。
3. 提交批次后 `phase` 变为 `decision`，不自动请求下一批。
4. `round < 3` 时 `canFinalizeDialogue()` 为 false，round 12 时仍可继续请求。
5. 跳过与不知道分别写入 `assumptions`，frontier 尾部保留并降优先级。
6. 旧草稿迁移后 `round === 0`，旧 QA 一条 user turn，`canFinalizeDialogue() === false`。
7. 所有函数不改入参对象，失败不污染 session。

---

## 阶段 4：`goalContext.ts` 状态投影

### 4.1 文件

`src/mods/mod-goals/services/goalContext.ts`

### 4.2 修改点

1. `buildExistingGoalContext()` 的 `goal` 返回值增加 `status: goal.status`。
2. `milestones.map()` 返回值增加 `status: m.status`。
3. `projectTasks()` 与 `ensureGoalExternalIds()` 不改。任务状态已由 `projectTasks()` 投影，子任务状态已有。
4. 不改 Dexie 表、索引、数据库版本，不写任何新状态。

### 4.3 联动确认

阶段 1 中 `existingGoalBlock()` 已消费新字段，输出示例为：

```text
标题：选题库复盘
externalId：goal-topic-review
状态：active
里程碑（共 2 个）：
  1. 建立选题库 [externalId: ms-topic-bank]（done）
```

### 4.4 阶段验收标准

1. `buildExistingGoalContext()` 返回的 goal 与里程碑包含本地 status。
2. `existingGoalBlock()` 输出目标状态和里程碑状态。
3. `ensureGoalExternalIds()` 仍只补 ID，不改状态。
4. 扩展 `scripts/test-goal-revisit.ts` 后断言通过。

---

## 阶段 5：`AiWizardModal.vue` 向导重构

### 5.1 文件

`src/mods/mod-goals/components/AiWizardModal.vue`

### 5.2 script setup 改造

#### 5.2.1 导入与公开接口

1. props 保持 `show`、`idea?`、`goal?`，emits 保持 `update:show`、`imported`，调用方不改。
2. 移除 `askClarifications`、`decompose`、`ClarificationQuestion` 的运行时使用。
3. 新增导入：
   - `useDialog` from `naive-ui`
   - `createDialogueSession`、`buildDialogueMessages`、`appendAssistantTurn`、`appendUserTurn`、`validateBatchAnswers`、`canFinalizeDialogue`、`getCurrentQuestions`、`getCurrentAnswers`、`migrateLegacyDraft`、`parseDraft`、`serializeDraft`、`MIN_DIALOGUE_ROUNDS` 及 draft 类型
   - `requestAssistantTurn`、`decomposeFromDialogue`、`AiDecomposeError`、`PROMPT_VERSION`
4. 保留 `buildExistingGoalContext`、`ensureGoalExternalIds`、`loadAiConfigWithKey`、store、`PackPreview` 与 parseGoalPack 导入。

#### 5.2.2 状态变量

1. 删除 `questions`、`answers`、`unknown`。
2. 新增并维护：
   ```ts
   const step = ref<'input' | 'dialogue' | 'converged' | 'preview'>('input')
   const mode = ref<DialogueMode | null>(null)
   const session = ref<DialogueSession | null>(null)
   const draftAnswers = reactive<Record<string, {
     selectedOptions: string[]
     customText: string
     skipped: boolean
     skipReason?: 'skipped' | 'unknown'
     adoptedRecommendation: boolean
   }>>({})
   const invalidQuestionIds = ref<string[]>([])
   const showCapture = ref(false)
   ```
3. 保留 `ideaText`、`plan`、`previous`、`force`、`error`、`busy`、`busyLabel`、`noKey`、`controller`、`existing`。
4. `DRAFT_KEY` 与 `BASE_DRAFT_KEY` 保持现状，分槽键不改。
5. 计算属性：
   - `currentQuestions = computed(() => getCurrentQuestions(session.value))`
   - `atDecision = computed(() => step.value === 'converged')`
   - `mayFinalize = computed(() => canFinalizeDialogue(session.value) && !busy.value)`
   - `canStart = computed(() => !!mode.value && !!ideaText.value.trim() && !noKey.value && !busy.value)`
   - `isGoalRevisit = computed(() => !!props.goal)`

#### 5.2.3 打开与关闭流程

1. `watch(() => props.show)` 打开分支：
   - 先 `reset()`，再 `loadAiConfigWithKey()` 设置 `noKey`。
   - 若 `props.idea`，用 idea 原文初始化 `ideaText`，保持现状。
   - 若 `props.goal`，保持 `ensureGoalExternalIds()` 加 `store.loadAll()` 加 `buildExistingGoalContext()` 顺序。
   - 调用 `restoreDraftCompat()`，草稿里的 `ideaText` 只在当前为空时覆盖，避免冲掉 idea 种子。
   - 迁移旧草稿时立即 `saveDraft()` 写回 v2。
2. 关闭分支：
   - `cancelActiveRequest()` 先 abort。
   - 若当前 `step !== 'preview'` 且未导入成功，调用 `saveDraft()`。
   - 不调用 `reset()`，下次打开由 watch 处理。
3. `reset()` 清空 step、mode、session、draftAnswers、plan、previous、force、error、busy、busyLabel，`ideaText` 与 `existing` 由打开流程重建。

#### 5.2.4 草稿函数

1. `saveDraft()`
   - 根据 step 映射持久化 step：`converged` 保持，`preview` 写为 `session.phase === 'decision' ? 'converged' : 'dialogue'`。
   - 序列化 `AiWizardDraftV2`，`localStorage.setItem(DRAFT_KEY.value, ...)`。
   - 写入异常静默忽略。
2. `restoreDraftCompat()`
   - 读取 `localStorage.getItem(DRAFT_KEY.value)`。
   - 先 `parseDraft()`，失败再 `migrateLegacyDraft()`，都失败则保持 input。
   - 恢复 mode、session、ideaText、step。
   - 若 `step === 'converged'`，从最后 user turn 的 answers 回填 `draftAnswers`，决策点面板只读展示，不自动请求。
3. `clearDraft()` 保持现有 removeItem 与静默失败策略，只在导入成功后调用。

#### 5.2.5 模式与会话动作

1. `chooseMode(next: DialogueMode)`
   - 若 session 已有 assistant turn，提示“对话已开始，请先重新开始”，不改 mode。
   - 否则设置 mode 并 `saveDraft()`。
2. `startDialogue()`
   - 校验 `noKey`、seed 非空、mode 非空。
   - source：`props.goal` 用 `{kind:'goal', id: props.goal.id}`；`props.idea` 用 `{kind:'idea', id: props.idea.id}`；否则 `{kind:'freeform'}`。
   - `session.value = createDialogueSession({mode: mode.value!, seed: ideaText.value.trim(), source})`。
   - `step.value = 'dialogue'`，清空 draftAnswers，`saveDraft()`，然后 `requestNextBatch()`。
3. `requestNextBatch()`
   - busy 或 mode 为空时直接返回。
   - 新建 `AbortController`，busyLabel 为 `正在生成下一批反问…`。
   - `buildDialogueMessages({session: session.value!, existing: existing.value ?? undefined})`。
   - `requestAssistantTurn(config, {mode: session.value!.mode, messages, validatePayload: createPayloadValidator(session.value!, mode)}, ctrl.signal)`。
   - 成功后 `appendAssistantTurn()`，清空 draftAnswers 与 invalidQuestionIds，`step = 'dialogue'`，`saveDraft()`。
   - 失败时若非 abort，`error = messageOf(err)`，session 不变，仍停留在上一个可交互状态。
4. `submitBatch()`
   - 用 `currentQuestions` 与 `draftAnswers` 构造 `DialogueAnswer[]`。每题：
     - 点过跳过或不知道，写 `skipped: true`、`skipReason`，清空选项与自定义补充。
     - grill 点过采用建议，写 `selectedOptions: [recommendation]`、`adoptedRecommendation: true`，保留 customText。
     - 否则写 `selectedOptions` 与 `customText`。
   - 先 `validateBatchAnswers()`，失败则高亮题号并提示，不发起模型请求。
   - 成功后 `appendUserTurn()`，`step = 'converged'`，`saveDraft()`。决策点出现，不请求下一批。
5. `continueDeepening()`
   - 仅 `step === 'converged'` 且非 busy 可用。
   - 保持 session 与答案摘要不变，`saveDraft()` 记录决策，然后 `requestNextBatch()`。
   - 新批次返回后再把 `phase` 更新为 `awaiting_user` 并 `step = 'dialogue'`；`appendAssistantTurn()` 负责该状态。
6. `endDialogue()`
   - `mayFinalize` 为 false 时不触发。
   - busyLabel 为 `正在生成拆解包，约需一分半钟…`。
   - 调用 `decomposeFromDialogue(config, {seed: ideaText.value.trim(), mode: session.value!.mode, capture: session.value!.capture, turns: session.value!.turns, existing: existing.value ?? undefined}, ctrl.signal)`。
   - 成功：`loadLocalSnapshot()` 加 `buildImportPlan()` 加 `findPreviousImport()`，`step = 'preview'`, `saveDraft()`。草稿不写 pack 与 ImportPlan。
   - 失败：回到 `step = 'converged'`，展示错误与原文片段，transcript 不变。
7. `backToDecision()`
   - preview 的次级按钮，设置 `step = 'converged'`，清空 plan、previous、force，`saveDraft()`，不重新出包。
8. `restartDialogue()`
   - `useDialog().warning()` 二次确认。
   - 确认后清空 session、draftAnswers、plan，`step = 'input'`，保留 `ideaText` 与 source 供下次 start 使用。
   - 用户必须重新选模式，保证换模式只能经由二次确认后的重新开始。
9. `backToInput()`
   - 二次确认后 `step = 'input'`，暂存 session 到局部变量，保留 seed 与 mode。
   - 若再次点开始，清掉暂存 session，从新对话开始。
10. `cancelActiveRequest()`
    - `controller?.abort()`，清 busy 与 controller，不写库。
11. `confirmImport()`
    - 保留现有重复导入 `force` 两段式确认。
    - `commitImport(plan.value, { promptVersion: PROMPT_VERSION })`，此处版本为 3。
    - `store.loadAll()`、idea 状态回填逻辑、成功后 `clearDraft()`、message、`emit('imported', plan)`、关闭弹窗全部保持现状。
12. `messageOf(err)` 保持现有中文错误归一化，不向用户展示堆栈。

### 5.3 template 改造

#### 5.3.1 input 态

1. 标题保持 `goal ? 'AI 再梳理' : 'AI 拆解'`。
2. goal alert 增加一句：`本轮对话会优先检查新方向与现有进度的冲突。`
3. 区域顺序：alert、模式介绍、种子输入、底部开始按钮。
4. 模式卡片按 spec §8.1 逐字实现，必须同时显示优点和缺点：

| 卡片 | 适合 | 优点 | 缺点 |
|---|---|---|---|
| 发散共创 brainstorm | 想法还模糊，只想找方向 | 每轮打开多个选项；每题给 2 到 4 个快捷选项；可自由补充；适合从一句话开始 | 反问较多；需要自己取舍；没有固定结束点 |
| 严格追问 grill me | 已有方案，想压实漏洞 | 每轮 5 到 7 个反问；每题给快捷选项和推荐答案；可自由补充；适合检查成功标准与验收口径 | 问题比较尖锐；不适合纯找灵感；需要逐题判断 |

5. 两个卡片各有一个 `选它开始` 按钮。点击后若 seed 非空则直接开始，若 seed 为空则只选模式。底部 `开始对话` 由 `canStart` 控制。不设默认模式，不预选卡片。
6. goal 场景卡片追加 spec §8.4 的两句适配说明。

#### 5.3.2 dialogue 与 converged 态

1. 顶部：`模式徽章`、`第 n 轮（提问轮数没有上限）`、`重新开始`、`返回上一步`。
2. 可折叠关键点区，用 `showCapture` 加普通按钮控制，展示 `decisions`、`assumptions`、`openQuestions`、`frontier`，不引入新 Naive UI 组件依赖。
3. 对话滚动区：
   - assistant 气泡显示 `turn.text` 与 5 到 7 张问题卡片，题面、`为什么问：…`、`快捷选项`、grill 的 `AI 建议：…`。
   - user 气泡显示服务层生成的整批摘要，不显示原始 JSON。
4. 当前批次输入区，每题卡片明确分成三块：
   - `快捷选项（可多选；也可以一个都不选）`：用 `n-checkbox` 渲染 2 到 4 个选项，grill 的 recommendation 选项加高亮 class 与 `AI 建议` tag。
   - `自定义补充（可不填）`：`n-input type="textarea"`，提示语 `可以完全自己写，也可以在上面选项之外补充`。
   - `跳过/不知道`：按钮 `跳过本题`、`不知道`，grill 额外 `采用建议`。点击后显示 `本题已跳过，将写入假设` 或 `本题选了不知道，将写入假设`。
5. `提交本轮全部回答` 按钮，提交后立即显示决策点，不发起模型请求。
6. 未作答或仅部分作答时高亮对应题号，文案 `每题至少点选一个快捷选项或填写自定义补充，也可以跳过或选不知道`。
7. 决策点面板，spec §8.2 文案固定：
   - 标题：`本轮已记录，下一步由你决定`
   - 说明：`选择继续深化，AI 才会提出下一批反问。选择结束并出包，才会生成拆解包。`
   - 按钮：`继续深化`、`结束并出包`
   - `round < 3` 时出包按钮禁用，tooltip 为 `至少完成 3 轮问答，AI 才能形成稳定拆解`
8. busy 时显示 `取消请求` 按钮，禁用其他交互按钮，避免重复点击造成多次请求。
9. 不出现 `ready` 提示、`再问一轮` 快捷按钮、最大轮数提示。

#### 5.3.3 preview 态

1. 继续用 `<PackPreview :plan="plan" />`，不改 `PackPreview.vue`。
2. 新增次级按钮 `返回对话`，调用 `backToDecision()`。
3. 主按钮保持 `确认导入` 与 `仍然导入`，重复导入 alert 文案不变。

#### 5.3.4 样式与移动端

1. `.wizard-body` 保持 `max-width: 720px`，对话滚动区设固定最大高度与 `overflow-y: auto`。
2. 问题卡片与选项区使用 flex wrap，禁止横向溢出。
3. 跳过、自定义、快捷选项三块使用边框或背景色区分，视觉上不可合并。
4. 手机宽度下决策点两个按钮可换行，不被裁切。

### 5.4 阶段验收标准

1. 未选模式时开始按钮禁用，选中卡片且 seed 非空后可开始。
2. 每种模式首轮返回 5 到 7 题，每题三块输入区齐全。
3. 提交整批后立刻出现决策点，网络面板无新请求。
4. 第 1、2 轮出包按钮禁用且有 tooltip，第 3 轮起可用，第 12 轮仍可继续深化。
5. 刷新后可从草稿恢复当前批次或决策点，逐题选项、自定义补充、跳过原因、采用建议不丢。
6. 预览页返回对话回到决策点，重新出包不自动生成新批次。
7. 导入成功后草稿清空并 emit `imported`。
8. 导入契约、idea 状态回填、重复导入确认与现状一致。

---

## 阶段 6：测试与验收映射

### 6.1 测试基础设施现状

`npm test` 运行 `scripts/run-regression.mjs`，自动发现 `scripts/test-*.ts`。新增测试只需创建对应文件，不改注册表。断言风格为手写 `check()` 加 `failed` 计数，数据库测试用 `fake-indexeddb/auto`。UI 验证脚本不属于 `npm test`，需显式运行。

### 6.2 单元测试映射，U1 到 U15

| 编号 | 测试文件 | 具体断言 |
|---|---|---|
| U1 | `scripts/test-ai-dialogue-schema.ts` | `buildAssistantTurnSchema('brainstorm')` 拒绝 0、4、8 题，接受 5、7 题 |
| U2 | 同上 | 合法 brainstorm turn 通过；缺 `options`、1 项、5 项、重复选项均被拒 |
| U3 | 同上 | grill 合法 turn 通过；缺 `recommendation`、缺 `why`、推荐不在 options 均被拒 |
| U4 | `scripts/test-ai-dialogue-prompts.ts` | 首轮 `buildDialogueMessages()` 消息数为 2，roles 为 system/user，user 含“5 到 7 个反问” |
| U5 | 同上 | 构造 7 对问答，`buildDialogueMessages()` 中 assistant 消息数为 6，capture 与 frontier 完整，无最大轮数字样 |
| U6 | 同上 | brainstorm system prompt 含“扩大可选方向”“5 到 7 个反问”“每题 2 到 4 个快捷选项”“问题之间不得互相依赖”，不含 goal-pack 字段规范 |
| U7 | 同上 | grill system prompt 含 `frontier`、“5 到 7 个反问”“每题 2 到 4 个快捷选项”“每题 recommendation 与不采纳代价”，不含“最大轮数” |
| U8 | 同上 | `buildDialogueDecomposePrompt()` 含 `<dialogue_ledger>`、`decisions`、`assumptions`、`openQuestions`、`frontier`、未确认不写事实约束 |
| U9 | `scripts/test-ai-dialogue-draft.ts` | 旧 QA 迁成一条 user turn，文本以 `从旧版草稿恢复：` 开头，未回答进 assumptions，`round === 0` |
| U10 | 同上 | 迁移后 `canFinalizeDialogue()` 为 false，仍须 3 轮新问答 |
| U11 | `scripts/test-ai-dialogue-prompts.ts` 与扩展 `scripts/test-goal-revisit.ts` | 对话出包 prompt 含 `<existing_goal>` 与沿用 externalId 约束；goal/milestone status 投影正确 |
| U12 | 扩展 `scripts/test-goal-pack.ts` | `commitImport(plan, { promptVersion: PROMPT_VERSION })` 后 `ImportRecord.promptVersion === 3` |
| U13 | `scripts/test-ai-dialogue-schema.ts` | `skipped: true` 无 `skipReason` 被拒，选项与补充可空；`skipped: false` 二者同空被拒 |
| U14 | 同上 | `answers.length !== questions.length` 时 `validateBatchAnswers()` 返回错误 |
| U15 | 同上 | 非 options 内选项被拒；`adoptedRecommendation: true` 未含 recommendation 被拒 |

### 6.3 服务集成映射，S1 到 S13

| 编号 | 测试文件 | 场景与期望 |
|---|---|---|
| S1 | `scripts/test-ai-dialogue-service.ts` | mock AI 连续 4 批合法响应；只有显式继续才请求下一批；最终停在 decision；round 递增 |
| S2 | 同上 | 首轮非法 JSON，第二次合法；自动重试成功，seed 不丢 |
| S3 | 同上 | 两次非法 JSON；抛 `AiDecomposeError`，transcript 保持上一批 |
| S4 | 同上 | 一批中跳过 2 题，1 题 skipped、1 题 unknown；分别进 assumptions，frontier 尾部降优先级 |
| S5 | 同上 | grill 采用建议；答案带 `adoptedRecommendation: true`，selectedOptions 含 recommendation，可带 customText，摘要含“采用建议” |
| S6 | 同上 | 第 1 至 2 轮调用结束出包；服务层拒绝，phase 仍 decision，无出包请求 |
| S7 | 同上 | 第 3 轮结束出包；进入生成，`decomposeFromDialogue()` 产出合法包 |
| S8 | 同上 | 第 12 轮仍继续；正常请求下一批，无强制收口与最大轮数错误 |
| S9 | `scripts/test-ai-dialogue-draft.ts` | decision 草稿重建 session；恢复 phase、整批题目、每题选项与自定义补充、跳过原因；不自动请求 |
| S10 | 扩展 `scripts/test-goal-pack.ts` | 同包两次 `buildImportPlan()` 幂等键相同，第二次识别重复导入，保持现有断言 |
| S11 | 同上 | 已存在 externalId 的包再导入，内容字段更新，本地 status 不变，保持现有断言 |
| S12 | 同上 | 包缺已有里程碑；`missing.milestones > 0`，`warnings` 含“导入不会删除它们”，本地项仍存在 |
| S13 | `scripts/test-ai-dialogue-service.ts` 与扩展 `scripts/test-goal-pack.ts` | `decomposeFromDialogue()` 产出合法包，externalId 补齐，`PROMPT_VERSION === 3`，导入记录写入版本 3 |

### 6.4 新增测试文件清单

1. `scripts/test-ai-dialogue-schema.ts`：U1、U2、U3、U13、U14、U15。
2. `scripts/test-ai-dialogue-prompts.ts`：U4、U5、U6、U7、U8、U11。
3. `scripts/test-ai-dialogue-draft.ts`：U9、U10、S9。
4. `scripts/test-ai-dialogue-service.ts`：S1 到 S8、S13。用 `globalThis.fetch` stub 返回 OpenAI 兼容响应，测试结束还原。配置用 `apiKey: 'test'`、`baseURL: 'http://local'`、`model: 'test'`，不产生真实网络请求。
5. 扩展 `scripts/test-goal-pack.ts`：U12、S10、S11、S12 的 warning 断言。
6. 扩展 `scripts/test-goal-revisit.ts`：goal/milestone status 投影与 U11 对话出包 prompt。
7. 新增 `scripts/ai-wizard-ui-verify.ts`：UI 人工验收，命名不以 `test-` 开头，不进入 `npm test`。沿用 `scripts/lib/p7-*.ts` 的 CDP 或 adb 约定，输出 `scripts/out/ai-wizard/result.json`。

### 6.5 UI 人工验收映射

| spec §12.3 项 | 验证方式 |
|---|---|
| 1 brainstorm 三段问答到导入 | `ai-wizard-ui-verify.ts` 场景 1 |
| 2 跳过与不知道，无自动下一批 | 场景 2，同时断言决策点出现且请求数为 0 |
| 3 只选选项、只写补充、选项外加补充 | 场景 3 |
| 4 grill 采用建议、跳过、只写补充 | 场景 4 |
| 5 第 2 轮禁用、第 3 轮可用、>10 轮可继续 | 场景 5 |
| 6 中途刷新恢复 | 场景 6 |
| 7 预览返回决策点再出包 | 场景 7 |
| 8 重新开始二次确认、seed 保留、不能直接换模式 | 场景 8 |
| 9 未配置 Key 按钮禁用 | 场景 9 |
| 10 网络错误、题目数量错误、畸形 JSON | 场景 10，用 mock 端点或拦截响应 |
| 11 AI 再梳理两模式保留 externalId 与 status | 场景 11 |
| 12 漏掉旧里程碑提示且导入后仍存在 | 场景 12 |
| 13 手机宽度无横向溢出 | 场景 13，`preview_resize` 或 CDP 视口设置 |

UI 脚本只记录结果，不自动修复。执行人按 `scripts/out/ai-wizard/result.json` 与截图验收。

### 6.6 回归门禁命令

实施完成后必须按顺序执行，全部通过才算完成：

```powershell
npm test
```

```powershell
npm run audit:modules
```

```powershell
npm run audit:boundary
```

```powershell
npm run build
```

`npm test` 会自动触发 `pretest` 与 `mod:sync`，并发现所有新增 `scripts/test-*.ts`。`npm run build` 包含 `vue-tsc --noEmit` 与 `vite build`，覆盖 `AiWizardModal.vue` 类型检查。

### 6.7 阶段验收标准

1. U1 到 U15 全部通过，失败数为 0。
2. S1 到 S13 全部通过，mock 测试无真实网络请求。
3. UI 场景 1 到 13 记录在 `scripts/out/ai-wizard/result.json`，人工确认无横向溢出。
4. 四条门禁命令全部退出码为 0。

---

## 阶段 7：文档回填

### 7.1 文件

`docs/GOALS_MODULE_SPEC.md`

### 7.2 修改点

1. §5.4 状态机从 `idle → asking → answered → generating → preview → imported` 改为：
   ```text
   input → dialogue_opening → awaiting_user → converged → generating → preview → imported
                                      ↑              |
                                      └── 继续深化 ───┘
   ```
   写明提交整批答案后不自动请求下一批，只有点“继续深化”才生成下一批反问。
2. §5.4 草稿说明改为 v2 结构、分槽键、旧草稿迁移、preview 不持久化 pack。
3. §5.4.1 提示词版本从 2 改为 3，并追加 status 投影说明。
4. §6 标题从“两轮 AI 协议”改为“AI 对话协议”，分“单轮反问协议”“最终出包协议”两节。
5. §6 写明 brainstorm 与 grill 双模式、每轮 5 到 7 题、每题 2 到 4 快捷选项、自定义补充、采用建议、跳过与不知道、最少 3 轮、无提问轮数上限、最近 6 对问答只是 context 窗口。
6. 旧 `buildClarifyPrompt()` 与 `buildDecomposePrompt()` 标为兼容保留，不再作为 UI 主流程。
7. §5.5 错误表补单轮题目数量错误、options 数量错误、grill 字段错误、草稿状态不一致、决策点重复点击等条目。

### 7.3 阶段验收标准

1. 文档状态机与代码一致。
2. 文档明确无提问轮数上限。
3. 文档明确导入契约未变。
4. 文档不含破折号。

---

## 8. 风险与缓解

| 风险 | 影响 | 缓解 | 回滚点 |
|---|---|---|---|
| AI 返回题数不在 5 到 7 | 对话无法继续 | zod 强校验，回喂具体错误重试 1 次，二次失败保留 transcript | 阶段 2，`requestAssistantTurn()` 前 |
| AI 漏掉 grill 推荐或不采纳代价 | grill 退化为普通问答 | `buildDialogueQuestionSchema('grill')` 强校验，重试 | 阶段 1 schema |
| 同批题互相依赖，用户无法整批作答 | 交互不可用 | prompt 明令禁止，`why` 与题面校验只做格式层面，UI 人工验收补查 | 阶段 1 prompt |
| 长对话撑爆 prompt | 请求失败或质量下降 | 最近 6 对问答窗口，capture/frontier 完整注入，不限制提问轮数 | 阶段 3，`buildDialogueMessages()` |
| capture 无限膨胀 | prompt 变长、重复 | 去重、单条 200 字截断、frontier 最多 7 条 | 阶段 3 `mergeCaptureIncrement()` |
| 旧草稿迁移误判为收口 | 用户绕过 3 轮下限 | 迁移固定 `round = 0`，`canFinalizeDialogue()` 双条件 | 阶段 3 `migrateLegacyDraft()` |
| 刷新后决策点丢失 | 用户重复作答 | v2 draft 持久化 `step = 'converged'` 与逐题答案，S9 覆盖 | 阶段 5 草稿逻辑 |
| 请求在途时关闭弹窗 | 状态漂移或写库 | abort，保留上一批状态并保存草稿 | 阶段 5 `cancelActiveRequest()` |
| 新文件引入网络调用白名单失败 | `npm run audit:boundary` 红 | `aiDialogue.ts` 绝不调用 fetch，网络只在 `aiDecompose.ts` | 阶段 3 代码审查 |
| 出包 prompt 漏字段规范 | 包校验失败率上升 | 抽 `GOAL_PACK_SPEC_BLOCK` 复用旧规范，U8 与 S13 覆盖 | 阶段 1 |
| 导入契约被误改 | 数据损坏 | 不改 `parseGoalPack.ts`，S10 到 S12 保持并加强 warning 断言 | 任何阶段，恢复该文件 |
| localStorage 写满或禁用 | 草稿丢失但主流程可用 | 写入异常静默忽略，不阻断对话 | 阶段 5 |

---

## 9. 不得修改的既有导入契约

以下条款来自 spec §13，实施中任何阶段不得越界：

1. `goal-pack.v1` 的 `format`、`schemaVersion`、字段集合、规模上限保持不变。
2. `source` 固定为 `knapsack-ai`，由出包服务设置。
3. `externalId` 全局唯一且为 kebab-case，AI 漏写时沿用现有 slug 兜底。
4. 跨实体引用必须可解析，沿用 `verifyExternalReferences()`。
5. `buildImportPlan()` 只规划，不写库。
6. 只有用户在 preview 点确认并经过重复导入二次确认后，才调用 `commitImport()`。
7. 已存在实体按 `externalId` upsert，只更新内容字段，永不覆盖本地 status。
8. 包中不存在的已有里程碑和任务只提示，不删除。
9. 幂等键算法不变，重复导入仍提示上次导入时间。
10. 导入成功后清除当前作用域草稿，并 emit `imported`。
11. 不新增 Dexie 表、索引、数据库版本。
12. `PackPreview.vue` 不改 props、不改事件、不新增字段编辑入口。
13. `Idea` 入口更新 `status: 'clarified'` 并回填 `goalId` 的逻辑不变。

---

## 10. 完成定义

1. 阶段 1 到 7 全部验收通过。
2. `docs/superpowers/plans/2026-11-23-ai-decompose-dialogue-implementation.md` 作为实施依据保留。
3. 四条回归门禁命令全部通过，输出记录在提交说明或验收记录中。
4. UI 人工验收 13 项全部有结果与截图。
5. 未改动 `parseGoalPack.ts`、`schema.ts`、`db` 配置与 MCP 快照导出。
6. 未提交 git，实施完成后的提交由主会话按用户指令执行。
