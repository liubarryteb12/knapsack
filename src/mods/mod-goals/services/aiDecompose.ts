import { z } from 'zod'
import type { AiConfig } from '../../../utils/aiConfig'
import {
  buildAssistantTurnSchema,
  buildClarifyPrompt,
  buildDecomposePrompt,
  buildDialogueDecomposePrompt,
  PROMPT_VERSION,
  type AssistantTurnPayload,
  type ChatMessage,
  type ClarificationAnswer,
  type ClarificationQuestion,
  type DialogueDecomposeInput,
  type DialogueMode,
  type ExistingGoalContext,
} from '../prompts'
import { goalPackSchema, type GoalPack } from '../schema'
import { slugify } from './ids'

export { PROMPT_VERSION }

export class AiDecomposeError extends Error {}

/** 单轮输出格式错误，仅这类错误进入一次重试 */
export class AiTurnFormatError extends AiDecomposeError {}

const clarificationSchema = z.object({
  questions: z
    .array(
      z.object({
        id: z.string().min(1),
        question: z.string().min(1),
        why: z.string().default(''),
        layer: z.enum(['goal', 'milestone', 'task', 'cycle']).default('goal'),
      }),
    )
    .min(1)
    .max(6),
})

/** 从 AI 返回文本中提取 JSON（容忍 ```json 包裹与前后废话） */
export function extractJson(text: string): unknown {
  let raw = text.trim()
  const fence = /```(?:json|goal-pack)?\s*([\s\S]*?)```/.exec(raw)
  if (fence?.[1]) raw = fence[1].trim()
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw new AiDecomposeError('返回内容里找不到 JSON 对象')
  try {
    return JSON.parse(raw.slice(start, end + 1))
  } catch (error) {
    throw new AiDecomposeError(
      `返回的 JSON 无法解析：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** 发送 OpenAI 兼容的 chat/completions 请求，messages 原样透传 */
export async function callChatMessages(
  config: AiConfig,
  messages: ChatMessage[],
  options: { temperature: number; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  if (!config.apiKey) throw new AiDecomposeError('未配置 API Key')

  // 手动组合超时与外部取消，避免依赖 AbortSignal.any（旧 WebView 不支持）
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  const onExternalAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onExternalAbort)

  let resp: Response
  try {
    resp = await fetch(`${config.baseURL.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages: messages.map((message) => ({ role: message.role, content: message.content })),
        temperature: options.temperature,
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if (options.signal?.aborted) throw new AiDecomposeError('已取消')
    throw new AiDecomposeError('网络不通或请求超时')
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    throw new AiDecomposeError(`接口返回 ${resp.status}${body ? `：${body.slice(0, 200)}` : ''}`)
  }

  const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
  const content = data.choices?.[0]?.message?.content
  if (!content) throw new AiDecomposeError('接口返回里没有内容')
  return content
}

async function callChat(
  config: AiConfig,
  prompt: string,
  options: { temperature: number; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  return callChatMessages(config, [{ role: 'user', content: prompt }], options)
}

function issuesText(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.join('.') || '根'}：${issue.message}`)
    .join('；')
}

/** 单轮对话输出解析，格式错误抛可重试的 AiTurnFormatError */
export function parseAssistantTurnPayload(text: string, mode: DialogueMode): AssistantTurnPayload {
  let json: unknown
  try {
    json = extractJson(text)
  } catch (error) {
    throw new AiTurnFormatError(error instanceof Error ? error.message : String(error))
  }

  if (json && typeof json === 'object') {
    for (const key of ['ready', 'finalize', 'maxRounds']) {
      if (key in json) console.debug(`[aiDialogue] 忽略非协议字段 ${key}`)
    }
  }

  const parsed = buildAssistantTurnSchema(mode).safeParse(json)
  if (!parsed.success) {
    throw new AiTurnFormatError(`单轮输出校验失败：${issuesText(parsed.error)}`)
  }
  return parsed.data as AssistantTurnPayload
}

export interface AssistantTurnRequest {
  mode: DialogueMode
  messages: ChatMessage[]
  validatePayload?: (payload: AssistantTurnPayload) => void
}

function validatePayloadOrThrow(
  request: AssistantTurnRequest,
  payload: AssistantTurnPayload,
): void {
  if (!request.validatePayload) return
  try {
    request.validatePayload(payload)
  } catch (error) {
    if (error instanceof AiTurnFormatError) throw error
    throw new AiTurnFormatError(error instanceof Error ? error.message : String(error))
  }
}

/** 请求下一批反问，仅格式错误回喂错误重试 1 次 */
export async function requestAssistantTurn(
  config: AiConfig,
  request: AssistantTurnRequest,
  signal?: AbortSignal,
): Promise<AssistantTurnPayload> {
  const temperature = request.mode === 'brainstorm' ? 0.8 : 0.5
  const options = { temperature, timeoutMs: 30_000, signal }

  let firstRaw = ''
  try {
    firstRaw = await callChatMessages(config, request.messages, options)
    const payload = parseAssistantTurnPayload(firstRaw, request.mode)
    validatePayloadOrThrow(request, payload)
    return payload
  } catch (error) {
    if (!(error instanceof AiTurnFormatError)) throw error
    const firstMessage = error.message
    const retryMessages: ChatMessage[] = [
      ...request.messages,
      {
        role: 'user',
        content: `上一轮输出未通过校验：${firstMessage}\n请严格按输出 JSON 协议重新输出一个合法对象。`,
      },
    ]
    try {
      const secondRaw = await callChatMessages(config, retryMessages, options)
      const payload = parseAssistantTurnPayload(secondRaw, request.mode)
      validatePayloadOrThrow(request, payload)
      return payload
    } catch (secondError) {
      if (!(secondError instanceof AiTurnFormatError)) throw secondError
      throw new AiDecomposeError(
        `AI 两次输出均不合规。\n第一次：${firstMessage}\n第二次：${secondError.message}\n\n原文：\n${firstRaw.slice(0, 400)}`,
      )
    }
  }
}

function normalizePackExternalIds(pack: GoalPack): GoalPack {
  // 回灌兜底：模型漏抄 externalId 时，按标题稳定补偿；已有 ID 一律原样保留
  for (const goal of pack.goals) {
    if (!goal.externalId) goal.externalId = slugify(goal.title)
    for (const milestone of goal.milestones) {
      if (!milestone.externalId) milestone.externalId = slugify(`${goal.externalId}-${milestone.title}`)
      const walk = (tasks: typeof milestone.tasks): void => {
        for (const [index, task] of tasks.entries()) {
          if (!task.externalId) task.externalId = `${milestone.externalId}-task-${index}-${slugify(task.title)}`
          walk(task.children ?? [])
        }
      }
      walk(milestone.tasks)
    }
  }
  for (const [index, idea] of pack.ideas.entries()) {
    if (!idea.externalId) idea.externalId = `idea-${index}-${slugify(idea.title)}`
  }
  for (const [index, cycle] of pack.cycles.entries()) {
    if (!cycle.externalId) cycle.externalId = `cycle-${index}-${slugify(cycle.label)}`
  }
  return pack
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * 在 zod 校验前补齐缺失的 externalId。
 * 草稿 schema 要求 externalId 必填，若直接校验会先失败，导致解析后的兜底不可达。
 * 这里只补标题能确定的项，标题缺失的仍交给 schema 报错。
 */
function prefillExternalIds(raw: unknown): unknown {
  if (!isRecord(raw)) return raw

  const goals = Array.isArray(raw.goals) ? raw.goals : []
  for (const [goalIndex, goal] of goals.entries()) {
    if (!isRecord(goal)) continue
    if (!goal.externalId && hasText(goal.title)) {
      goal.externalId = `goal-${goalIndex}-${slugify(goal.title)}`
    }
    const goalId = typeof goal.externalId === 'string' ? goal.externalId : `goal-${goalIndex}`
    const milestones = Array.isArray(goal.milestones) ? goal.milestones : []
    for (const [milestoneIndex, milestone] of milestones.entries()) {
      if (!isRecord(milestone)) continue
      if (!milestone.externalId && hasText(milestone.title)) {
        milestone.externalId = `${goalId}-ms-${milestoneIndex}-${slugify(milestone.title)}`
      }
      const milestoneId =
        typeof milestone.externalId === 'string' ? milestone.externalId : `${goalId}-ms-${milestoneIndex}`
      let taskIndex = 0
      const walk = (tasks: unknown): void => {
        if (!Array.isArray(tasks)) return
        for (const task of tasks) {
          if (!isRecord(task)) continue
          if (!task.externalId && hasText(task.title)) {
            task.externalId = `${milestoneId}-task-${taskIndex}-${slugify(task.title)}`
          }
          taskIndex += 1
          walk(task.children)
        }
      }
      walk(milestone.tasks)
    }
  }

  const ideas = Array.isArray(raw.ideas) ? raw.ideas : []
  ideas.forEach((idea, index) => {
    if (isRecord(idea) && !idea.externalId && hasText(idea.title)) {
      idea.externalId = `idea-${index}-${slugify(idea.title)}`
    }
  })

  const cycles = Array.isArray(raw.cycles) ? raw.cycles : []
  cycles.forEach((cycle, index) => {
    if (isRecord(cycle) && !cycle.externalId && hasText(cycle.label)) {
      cycle.externalId = `cycle-${index}-${slugify(cycle.label)}`
    }
  })

  return raw
}

function parseGoalPackText(text: string): GoalPack {
  const parsed = goalPackSchema.safeParse(prefillExternalIds(extractJson(text)))
  if (!parsed.success) throw new AiDecomposeError(`goal-pack 校验失败：${issuesText(parsed.error)}`)
  return normalizePackExternalIds({ ...parsed.data, source: 'knapsack-ai' as const })
}

/** @deprecated 旧两轮流程保留供兼容与测试，新 UI 使用 requestAssistantTurn 与 decomposeFromDialogue */
export async function askClarifications(
  config: AiConfig,
  ideaText: string,
  existing?: ExistingGoalContext,
  signal?: AbortSignal,
): Promise<ClarificationQuestion[]> {
  const prompt = buildClarifyPrompt(ideaText, existing)
  const first = await callChat(config, prompt, { temperature: 0.7, timeoutMs: 30_000, signal })
  const firstParsed = clarificationSchema.safeParse(extractJson(first))
  if (firstParsed.success) return firstParsed.data.questions

  const retryPrompt = [
    prompt,
    '',
    '## 上一次输出的问题',
    `你上次的输出未通过校验：${issuesText(firstParsed.error)}`,
    '请严格按输出格式重新只输出一个合法 JSON 对象。',
  ].join('\n')
  const second = await callChat(config, retryPrompt, { temperature: 0.7, timeoutMs: 30_000, signal })
  const secondParsed = clarificationSchema.safeParse(extractJson(second))
  if (secondParsed.success) return secondParsed.data.questions
  throw new AiDecomposeError(`AI 两次输出均不合规：${issuesText(secondParsed.error)}`)
}

/** @deprecated 旧两轮流程保留供兼容与测试，新 UI 使用 requestAssistantTurn 与 decomposeFromDialogue */
export async function decompose(
  config: AiConfig,
  ideaText: string,
  qa: ClarificationAnswer[],
  existing?: ExistingGoalContext,
  signal?: AbortSignal,
): Promise<{ pack: GoalPack; raw: string; retried: boolean }> {
  const prompt = buildDecomposePrompt(ideaText, qa, existing)

  let firstRaw = ''
  try {
    const first = await callChat(config, prompt, { temperature: 0.3, timeoutMs: 90_000, signal })
    firstRaw = first
    return { pack: parseGoalPackText(first), raw: first, retried: false }
  } catch (firstError) {
    const message = firstError instanceof Error ? firstError.message : String(firstError)
    const retryPrompt = [
      prompt,
      '',
      '## 上一次输出的问题',
      `你上次的输出未通过校验：${message}`,
      '请严格按硬性约束重新只输出一个合法 JSON 对象。',
    ].join('\n')
    try {
      const second = await callChat(config, retryPrompt, {
        temperature: 0.3,
        timeoutMs: 90_000,
        signal,
      })
      return { pack: parseGoalPackText(second), raw: second, retried: true }
    } catch (secondError) {
      const secondMessage = secondError instanceof Error ? secondError.message : String(secondError)
      throw new AiDecomposeError(
        `AI 输出两次均未通过校验。\n第一次：${message}\n第二次：${secondMessage}\n\n原文：\n${firstRaw.slice(0, 800)}`,
      )
    }
  }
}

/** 对话收口出包，校验与 externalId 兜底和旧 decompose 一致 */
export async function decomposeFromDialogue(
  config: AiConfig,
  input: DialogueDecomposeInput,
  signal?: AbortSignal,
): Promise<{ pack: GoalPack; raw: string; retried: boolean }> {
  const prompt = buildDialogueDecomposePrompt(input)
  const options = { temperature: 0.3, timeoutMs: 90_000, signal }

  let firstRaw = ''
  try {
    const first = await callChatMessages(config, [{ role: 'user', content: prompt }], options)
    firstRaw = first
    return { pack: parseGoalPackText(first), raw: first, retried: false }
  } catch (firstError) {
    const message = firstError instanceof Error ? firstError.message : String(firstError)
    const retryPrompt = [
      prompt,
      '',
      '## 上一次输出的问题',
      `你上次的输出未通过校验：${message}`,
      '请严格按硬性约束重新只输出一个合法 JSON 对象。',
    ].join('\n')
    try {
      const second = await callChatMessages(
        config,
        [{ role: 'user', content: retryPrompt }],
        options,
      )
      return { pack: parseGoalPackText(second), raw: second, retried: true }
    } catch (secondError) {
      const secondMessage = secondError instanceof Error ? secondError.message : String(secondError)
      throw new AiDecomposeError(
        `AI 输出两次均未通过校验。\n第一次：${message}\n第二次：${secondMessage}\n\n原文：\n${firstRaw.slice(0, 800)}`,
      )
    }
  }
}
