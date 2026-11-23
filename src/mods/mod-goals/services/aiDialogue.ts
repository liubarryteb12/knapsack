import { nanoid } from 'nanoid'
import {
  MAX_CAPTURE_ITEM_LENGTH,
  MAX_FRONTIER_ITEMS,
  MIN_DIALOGUE_ROUNDS,
  buildAssistantTurnSchema,
  buildDialogueTurnSchema,
  buildDialogueTurnSystemPrompt,
  buildDialogueTurnUserPrompt,
  formatAssistantTurnForPrompt,
  formatUserTurnForPrompt,
  projectRecentTurnPairs,
  type AssistantTurnPayload,
  type ChatMessage,
  type DialogueAnswer,
  type DialogueCapture,
  type DialogueMode,
  type DialogueQuestion,
  type DialogueSession,
  type DialogueTurn,
  type ExistingGoalContext,
} from '../prompts'
import { AiTurnFormatError } from './aiDecompose'

export class AiDialogueError extends Error {}

function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString()
}

function normalizeItems(items: readonly string[], limit?: number): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of items) {
    const value = raw.trim().slice(0, MAX_CAPTURE_ITEM_LENGTH)
    if (!value || seen.has(value)) continue
    seen.add(value)
    result.push(value)
    if (limit !== undefined && result.length >= limit) break
  }
  return result
}

function captureFields(): Array<keyof DialogueCapture> {
  return ['insights', 'decisions', 'assumptions', 'openQuestions', 'frontier']
}

export function createEmptyCapture(): DialogueCapture {
  return {
    insights: [],
    decisions: [],
    assumptions: [],
    openQuestions: [],
    frontier: [],
  }
}

export function createDialogueSession(input: {
  mode: DialogueMode
  seed: string
  source: DialogueSession['source']
  now?: Date
}): DialogueSession {
  return {
    version: 2,
    mode: input.mode,
    seed: input.seed,
    turns: [],
    capture: createEmptyCapture(),
    round: 0,
    phase: 'awaiting_user',
    source: { ...input.source },
    updatedAt: nowIso(input.now),
  }
}

export function mergeCaptureIncrement(
  base: DialogueCapture,
  increment: Partial<DialogueCapture>,
  frontier: readonly string[],
): DialogueCapture {
  const next = createEmptyCapture()
  for (const field of captureFields()) {
    if (field === 'frontier') continue
    next[field] = normalizeItems([...base[field], ...(increment[field] ?? [])])
  }
  next.frontier = normalizeItems(increment.frontier ?? frontier, MAX_FRONTIER_ITEMS)
  return next
}

export function applyAnswerCapture(
  capture: DialogueCapture,
  answers: readonly DialogueAnswer[],
  frontier: readonly string[],
): { capture: DialogueCapture; frontier: string[] } {
  const assumptions = [...capture.assumptions]
  let nextFrontier = [...frontier]

  for (const answer of answers) {
    const text = answer.questionText?.trim() || answer.questionId
    if (answer.skipped) {
      const line = `${answer.skipReason === 'unknown' ? '不知道' : '跳过本题'}：${text}`
      if (!assumptions.includes(line)) assumptions.push(line)
      // 已在决策点中的题面移到尾部，表示优先级降低
      nextFrontier = nextFrontier.filter((item) => item !== text)
      nextFrontier.push(text)
    } else {
      // 只做确定性字符串匹配，不做语义猜测
      nextFrontier = nextFrontier.filter((item) => item !== text)
    }
  }

  return {
    capture: {
      insights: [...capture.insights],
      decisions: [...capture.decisions],
      assumptions: normalizeItems(assumptions),
      openQuestions: [...capture.openQuestions],
      frontier: normalizeItems(nextFrontier, MAX_FRONTIER_ITEMS),
    },
    frontier: normalizeItems(nextFrontier, MAX_FRONTIER_ITEMS),
  }
}

function issuesText(error: {
  issues: Array<{ path: PropertyKey[]; message: string }>
}): string {
  return error.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.join('.') || '根'}：${issue.message}`)
    .join('；')
}

export function createPayloadValidator(
  session: DialogueSession,
  mode: DialogueMode,
): (payload: AssistantTurnPayload) => void {
  const schema = buildAssistantTurnSchema(mode)
  const history = session.turns.filter((turn) => turn.speaker === 'assistant')
  const historyIds = new Set(
    history.flatMap((turn) => (turn.questions ?? []).map((question) => question.id)),
  )
  const historyTexts = new Set(
    history.flatMap((turn) => (turn.questions ?? []).map((question) => question.text.trim())),
  )

  return (payload) => {
    const parsed = schema.safeParse(payload)
    if (!parsed.success) throw new AiTurnFormatError(`单轮输出校验失败：${issuesText(parsed.error)}`)
    for (const question of payload.questions) {
      if (historyIds.has(question.id)) {
        throw new AiTurnFormatError(`问题 id ${question.id} 已在本轮对话中出现，请换新的 id`)
      }
      if (historyTexts.has(question.text.trim())) {
        throw new AiTurnFormatError('问题题面已在本轮对话中出现，请换新的题面')
      }
    }
  }
}

export function buildDialogueMessages(input: {
  session: DialogueSession
  existing?: ExistingGoalContext
  today?: string
}): ChatMessage[] {
  const { session } = input
  const pairs = projectRecentTurnPairs(session.turns)
  const recentTurns = pairs
    .map((turn) =>
      turn.speaker === 'assistant'
        ? formatAssistantTurnForPrompt(turn)
        : formatUserTurnForPrompt(turn),
    )
    .join('\n\n')

  const lastTurn = session.turns[session.turns.length - 1]
  const pairedIds = new Set(pairs.map((turn) => turn.id))
  const isolatedUserTurn =
    lastTurn && lastTurn.speaker === 'user' && !pairedIds.has(lastTurn.id) ? lastTurn : undefined
  const latestUserBatch = isolatedUserTurn
    ? isolatedUserTurn.answers?.length
      ? formatUserTurnForPrompt(isolatedUserTurn)
      : isolatedUserTurn.text.trim()
    : undefined

  const userPrompt = buildDialogueTurnUserPrompt({
    seed: session.seed,
    capture: session.capture,
    frontier: session.capture.frontier,
    recentTurns,
    latestUserBatch,
    round: session.round + 1,
    existing: input.existing,
    today: input.today,
  })

  const finalInstruction = '请提出下一批 5 到 7 个反问，每题附 2 到 4 个快捷选项，只输出 JSON。'
  const messages: ChatMessage[] = [
    { role: 'system', content: buildDialogueTurnSystemPrompt(session.mode, input.existing) },
    {
      role: 'user',
      content: pairs.length === 0 ? `${userPrompt}\n\n${finalInstruction}` : userPrompt,
    },
  ]

  for (const turn of pairs) {
    messages.push({
      role: turn.speaker,
      content:
        turn.speaker === 'assistant'
          ? formatAssistantTurnForPrompt(turn)
          : formatUserTurnForPrompt(turn),
    })
  }

  if (pairs.length > 0) messages.push({ role: 'user', content: finalInstruction })

  return messages
}

export function validateBatchAnswers(
  questions: readonly DialogueQuestion[],
  answers: readonly DialogueAnswer[],
): string[] {
  const parsed = buildDialogueTurnSchema(questions).safeParse({
    id: 'batch',
    speaker: 'user',
    text: '',
    questions,
    answers,
    createdAt: '',
  })
  if (parsed.success) return []
  return parsed.error.issues.map(
    (issue) => `${issue.path.join('.') || '根'}：${issue.message}`,
  )
}

export function appendAssistantTurn(
  session: DialogueSession,
  payload: AssistantTurnPayload,
  now?: Date,
): DialogueSession {
  createPayloadValidator(session, session.mode)(payload)
  const capture = mergeCaptureIncrement(session.capture, payload.capture, payload.frontier)
  const turn: DialogueTurn = {
    id: nanoid(10),
    speaker: 'assistant',
    text: payload.text,
    questions: payload.questions,
    capture: payload.capture,
    createdAt: nowIso(now),
  }
  return {
    ...session,
    turns: [...session.turns, turn],
    capture,
    round: session.round + 1,
    phase: 'awaiting_user',
    updatedAt: nowIso(now),
  }
}

export function appendUserTurn(
  session: DialogueSession,
  questions: readonly DialogueQuestion[],
  answers: readonly DialogueAnswer[],
  now?: Date,
): DialogueSession {
  const errors = validateBatchAnswers(questions, answers)
  if (errors.length) throw new AiDialogueError(`本批回答未通过校验：${errors.join('；')}`)

  const questionById = new Map(questions.map((question) => [question.id, question]))
  const enriched = answers.map((answer) => ({
    ...answer,
    questionText: answer.questionText ?? questionById.get(answer.questionId)?.text,
  }))
  const { capture } = applyAnswerCapture(session.capture, enriched, session.capture.frontier)

  const skipped = enriched.filter((answer) => answer.skipped)
  const unknown = skipped.filter((answer) => answer.skipReason === 'unknown')
  const answered = enriched.length - skipped.length
  const turn: DialogueTurn = {
    id: nanoid(10),
    speaker: 'user',
    text: `已回答 ${answered} 题，跳过 ${skipped.length} 题，其中不知道 ${unknown.length} 题`,
    questions: [...questions],
    answers: enriched,
    createdAt: nowIso(now),
  }

  return {
    ...session,
    turns: [...session.turns, turn],
    capture,
    phase: 'decision',
    updatedAt: nowIso(now),
  }
}

export function canFinalizeDialogue(session: DialogueSession | null): boolean {
  return session !== null && session.phase === 'decision' && session.round >= MIN_DIALOGUE_ROUNDS
}

export function getCurrentQuestions(session: DialogueSession | null): DialogueQuestion[] {
  if (!session) return []
  for (let index = session.turns.length - 1; index >= 0; index -= 1) {
    const turn = session.turns[index]
    if (turn?.speaker === 'assistant') return turn.questions ?? []
  }
  return []
}

export function getCurrentAnswers(session: DialogueSession | null): DialogueAnswer[] {
  if (!session) return []
  for (let index = session.turns.length - 1; index >= 0; index -= 1) {
    const turn = session.turns[index]
    if (turn?.speaker === 'user') return turn.answers ?? []
  }
  return []
}

export interface AiWizardDraftV2 {
  schemaVersion: 2
  step: 'input' | 'dialogue' | 'converged'
  ideaText: string
  mode?: DialogueMode
  session?: DialogueSession
  updatedAt: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function coerceCapture(value: unknown): DialogueCapture {
  const record = isRecord(value) ? value : {}
  return {
    insights: readStringArray(record.insights),
    decisions: readStringArray(record.decisions),
    assumptions: readStringArray(record.assumptions),
    openQuestions: readStringArray(record.openQuestions),
    frontier: readStringArray(record.frontier),
  }
}

function coerceTurn(value: unknown): DialogueTurn | null {
  if (!isRecord(value)) return null
  const speaker = value.speaker === 'assistant' || value.speaker === 'user' ? value.speaker : null
  if (!speaker || typeof value.id !== 'string' || typeof value.text !== 'string') return null
  return {
    id: value.id,
    speaker,
    text: value.text,
    questions: Array.isArray(value.questions) ? (value.questions as DialogueQuestion[]) : undefined,
    answers: Array.isArray(value.answers) ? (value.answers as DialogueAnswer[]) : undefined,
    capture: isRecord(value.capture) ? coerceCapture(value.capture) : undefined,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date().toISOString(),
  }
}

function coerceSession(value: unknown): DialogueSession | null {
  if (!isRecord(value)) return null
  const mode = value.mode === 'brainstorm' || value.mode === 'grill' ? value.mode : null
  if (!mode) return null
  if (!Array.isArray(value.turns)) return null
  const turns = value.turns.map(coerceTurn)
  if (turns.some((turn) => turn === null)) return null
  const source = isRecord(value.source) ? value.source : {}
  const kind = source.kind === 'idea' || source.kind === 'goal' || source.kind === 'freeform' ? source.kind : 'freeform'
  const phase = value.phase === 'decision' ? 'decision' : 'awaiting_user'
  return {
    version: 2,
    mode,
    seed: typeof value.seed === 'string' ? value.seed : '',
    turns: turns as DialogueTurn[],
    capture: coerceCapture(value.capture),
    round: typeof value.round === 'number' && value.round >= 0 ? value.round : 0,
    phase,
    source: {
      kind,
      ...(typeof source.id === 'string' ? { id: source.id } : {}),
    },
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date().toISOString(),
  }
}

export function migrateLegacyDraft(
  raw: unknown,
): { draft: AiWizardDraftV2; migrated: boolean } | null {
  if (!isRecord(raw)) return null
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) return null
  if (typeof raw.ideaText !== 'string') return null

  const questions = Array.isArray(raw.questions) ? raw.questions : []
  const answers = isRecord(raw.answers) ? raw.answers : {}
  const unknown = isRecord(raw.unknown) ? raw.unknown : {}
  const lines = ['从旧版草稿恢复：']
  const assumptions: string[] = []

  questions.forEach((item, index) => {
    if (!isRecord(item)) return
    const id = typeof item.id === 'string' ? item.id : `q${index + 1}`
    const text =
      typeof item.question === 'string'
        ? item.question
        : typeof item.text === 'string'
          ? item.text
          : `问题 ${index + 1}`
    const answer = typeof answers[id] === 'string' ? answers[id].trim() : ''
    const isUnknown = unknown[id] === true
    lines.push(`${index + 1}. ${text} ${answer || '用户未回答'}`)
    if (isUnknown || !answer) assumptions.push(`用户未回答：${text}`)
  })

  const now = new Date()
  const session: DialogueSession = {
    version: 2,
    mode: 'brainstorm',
    seed: raw.ideaText,
    turns: [
      {
        id: nanoid(10),
        speaker: 'user',
        text: lines.join('\n'),
        createdAt: now.toISOString(),
      },
    ],
    capture: {
      ...createEmptyCapture(),
      assumptions: normalizeItems(assumptions),
    },
    round: 0,
    phase: 'awaiting_user',
    source: { kind: 'freeform' },
    updatedAt: now.toISOString(),
  }

  return {
    draft: {
      schemaVersion: 2,
      step: 'dialogue',
      ideaText: raw.ideaText,
      mode: 'brainstorm',
      session,
      updatedAt: now.toISOString(),
    },
    migrated: true,
  }
}

export function parseDraft(raw: unknown): AiWizardDraftV2 | null {
  if (!isRecord(raw)) return null
  if (raw.schemaVersion !== 2) return null
  if (typeof raw.ideaText !== 'string') return null
  const step: AiWizardDraftV2['step'] | null =
    raw.step === 'input' || raw.step === 'dialogue' || raw.step === 'converged' ? raw.step : null
  if (!step) return null
  const mode = raw.mode === 'brainstorm' || raw.mode === 'grill' ? raw.mode : undefined
  const session = raw.session === undefined ? undefined : coerceSession(raw.session)
  if (raw.session !== undefined && !session) return null

  let nextStep: AiWizardDraftV2['step'] = step
  if (nextStep === 'converged') {
    const turns = session?.turns ?? []
    const last = turns[turns.length - 1]
    const completePair = last?.speaker === 'user' && (last.answers?.length ?? 0) > 0
    if (!completePair) {
      nextStep = 'dialogue'
      if (session) session.phase = 'awaiting_user'
    }
  }

  return {
    schemaVersion: 2,
    step: nextStep,
    ideaText: raw.ideaText,
    ...(mode ? { mode } : {}),
    ...(session ? { session } : {}),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  }
}

export function serializeDraft(draft: AiWizardDraftV2): string {
  return JSON.stringify(draft)
}
