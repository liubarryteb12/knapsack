/**
 * AI 对话服务集成测试：S1 到 S8、S13。
 * 用 globalThis.fetch stub 模拟 OpenAI 兼容响应，测试结束还原，不发真实网络请求。
 *
 * 运行：node --import ./scripts/lib/tsx-preload.mjs --import tsx scripts/test-ai-dialogue-service.ts
 */
import type { AiConfig } from '../src/utils/aiConfig'
import {
  formatUserTurnForPrompt,
  type AssistantTurnPayload,
  type DialogueAnswer,
  type DialogueMode,
  type DialogueQuestion,
  type DialogueSession,
} from '../src/mods/mod-goals/prompts'
import {
  AiDecomposeError,
  PROMPT_VERSION,
  decomposeFromDialogue,
  requestAssistantTurn,
} from '../src/mods/mod-goals/services/aiDecompose'
import {
  appendAssistantTurn,
  appendUserTurn,
  buildDialogueMessages,
  canFinalizeDialogue,
  createDialogueSession,
  createPayloadValidator,
} from '../src/mods/mod-goals/services/aiDialogue'

let failed = 0
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.error(`FAIL  ${name}`)
  }
}

const config: AiConfig = { apiKey: 'test', baseURL: 'http://local', model: 'test' }

let queue: string[] = []
let fetchCalls = 0
let lastBodies: Array<{ messages: Array<{ role: string; content: string }>; temperature: number }> = []
const originalFetch = globalThis.fetch

function enqueue(content: string) {
  queue.push(content)
}

function enqueuePayload(payload: unknown) {
  queue.push(JSON.stringify(payload))
}

function resetQueue() {
  queue = []
  fetchCalls = 0
  lastBodies = []
}

globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
  fetchCalls += 1
  if (init?.body) lastBodies.push(JSON.parse(String(init.body)))
  if (queue.length === 0) throw new Error('测试未准备 mock 响应')
  const content = queue.shift()!
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function questions(prefix: string, mode: DialogueMode = 'brainstorm', count = 5): DialogueQuestion[] {
  return Array.from({ length: count }, (_, index) => {
    const options = ['先做最小版本', '先补齐信息', '先和他人对齐']
    return {
      id: `${prefix}-q${index + 1}`,
      text: `${prefix} 第 ${index + 1} 个问题：你希望怎样推进？`,
      why: '需要明确执行口径',
      options,
      ...(mode === 'grill' ? { recommendation: options[0]! } : {}),
    }
  })
}

function payload(prefix: string, mode: DialogueMode = 'brainstorm', count = 5): AssistantTurnPayload {
  return {
    text: `第 ${prefix} 批追问`,
    questions: questions(prefix, mode, count),
    capture: {},
    frontier: [],
  }
}

function answerAll(items: DialogueQuestion[]): DialogueAnswer[] {
  return items.map((question) => ({
    questionId: question.id,
    selectedOptions: [question.options[0]!],
    skipped: false,
  }))
}

function newSession(mode: DialogueMode = 'brainstorm'): DialogueSession {
  return createDialogueSession({
    mode,
    seed: '想把公众号写作稳定下来',
    source: { kind: 'freeform' },
    now: new Date('2026-11-23T08:00:00.000Z'),
  })
}

async function nextBatch(session: DialogueSession): Promise<AssistantTurnPayload> {
  return requestAssistantTurn(config, {
    mode: session.mode,
    messages: buildDialogueMessages({ session, today: '2026-11-23' }),
    validatePayload: createPayloadValidator(session, session.mode),
  })
}

function validPack(withIds: boolean): unknown {
  return {
    format: 'goal-pack.v1',
    schemaVersion: 1,
    source: 'knapsack-ai',
    createdAt: '2026-11-23T08:00:00.000Z',
    assumptions: ['每周投入时间按 10 小时估算'],
    ideas: [],
    goals: [
      {
        ...(withIds ? { externalId: 'goal-stable-writing' } : {}),
        title: '连续 8 周每周产出 1 篇',
        why: '为公众号积累选题',
        successCriteria: '8 周内发布 8 篇',
        horizon: 'quarter',
        startDate: '2026-11-24',
        status: 'active',
        priority: 1,
        milestones: [
          {
            ...(withIds ? { externalId: 'ms-topic-bank' } : {}),
            title: '建立选题库',
            acceptance: '至少有 20 个可写选题',
            status: 'todo',
            order: 0,
            tasks: [
              {
                ...(withIds ? { externalId: 'task-collect-topics' } : {}),
                title: '收集 20 个读者常见问题',
                estimate: 'M',
                status: 'todo',
                order: 0,
              },
            ],
          },
        ],
      },
    ],
  }
}

async function main() {
  console.log('S1 连续 4 批合法响应')
  resetQueue()
  let session = newSession()
  for (let batch = 1; batch <= 4; batch++) {
    enqueuePayload(payload(`s1-b${batch}`))
    const before = fetchCalls
    const turn = await nextBatch(session)
    check(`第 ${batch} 批请求一次且合法`, fetchCalls === before + 1 && turn.questions.length === 5)
    session = appendAssistantTurn(session, turn)
    check(`第 ${batch} 批 round 递增`, session.round === batch)
    const callsAfterAssistant = fetchCalls
    session = appendUserTurn(session, turn.questions, answerAll(turn.questions))
    check(`第 ${batch} 批提交答案不自动请求下一批`, fetchCalls === callsAfterAssistant)
    check(`第 ${batch} 批停在决策点`, session.phase === 'decision')
    check(
      `第 ${batch} 批可出包判断符合 3 轮下限`,
      canFinalizeDialogue(session) === (batch >= 3),
    )
  }

  console.log('S2 首轮非法 JSON 自动重试')
  resetQueue()
  session = newSession()
  enqueue('这不是 JSON')
  enqueuePayload(payload('s2-b1'))
  const retried = await nextBatch(session)
  check('重试后返回合法 payload', retried.questions.length === 5)
  check('共请求两次', fetchCalls === 2)
  check('seed 未丢', lastBodies[1]!.messages[1]!.content.includes('想把公众号写作稳定下来'))
  check(
    '重试消息追加校验提示',
    lastBodies[1]!.messages.length === lastBodies[0]!.messages.length + 1 &&
      lastBodies[1]!.messages.at(-1)!.content.includes('上一轮输出未通过校验'),
  )
  check('brainstorm 温度为 0.8', lastBodies[0]!.temperature === 0.8)

  console.log('S3 两次非法 JSON 抛错且 transcript 不变')
  resetQueue()
  session = newSession()
  const beforeTurns = session.turns.length
  enqueue('第一段废话')
  enqueue('第二段废话')
  let s3Error: unknown = null
  try {
    await nextBatch(session)
  } catch (error) {
    s3Error = error
  }
  check('抛出 AiDecomposeError', s3Error instanceof AiDecomposeError)
  check(
    '错误包含两次错误与原文',
    s3Error instanceof Error &&
      s3Error.message.includes('两次') &&
      s3Error.message.includes('第一段废话'),
  )
  check('共请求两次', fetchCalls === 2)
  check('transcript 保持上一批', session.turns.length === beforeTurns && session.round === 0)

  console.log('S4 跳过与不知道进入 assumptions 并降级 frontier')
  resetQueue()
  session = newSession()
  const s4Questions = questions('s4')
  const s4Payload: AssistantTurnPayload = {
    ...payload('s4'),
    questions: s4Questions,
    frontier: [s4Questions[1]!.text, '其他未决点'],
  }
  session = appendAssistantTurn(session, s4Payload)
  const s4Answers: DialogueAnswer[] = s4Questions.map((question, index) => {
    if (index === 0) {
      return { questionId: question.id, selectedOptions: [], skipped: true, skipReason: 'skipped' }
    }
    if (index === 1) {
      return { questionId: question.id, selectedOptions: [], skipped: true, skipReason: 'unknown' }
    }
    return { questionId: question.id, selectedOptions: [question.options[0]!], skipped: false }
  })
  session = appendUserTurn(session, s4Questions, s4Answers)
  check(
    '跳过项写入 assumptions',
    session.capture.assumptions.includes(`跳过本题：${s4Questions[0]!.text}`),
  )
  check(
    '不知道项写入 assumptions',
    session.capture.assumptions.includes(`不知道：${s4Questions[1]!.text}`),
  )
  const frontierCount = session.capture.frontier.filter((item) => item === s4Questions[1]!.text).length
  check('frontier 不原样重复', frontierCount === 1)
  check('frontier 降级到尾部', session.capture.frontier.at(-1) === s4Questions[1]!.text)
  check('frontier 其他条目保留在前', session.capture.frontier[0] === '其他未决点')
  check('跳过不产生网络请求', fetchCalls === 0)

  console.log('S5 grill 采用建议')
  resetQueue()
  session = newSession('grill')
  const s5Questions = questions('s5', 'grill')
  const s5Payload = payload('s5', 'grill')
  session = appendAssistantTurn(session, s5Payload)
  const s5Answers = s5Questions.map((question, index) =>
    index === 0
      ? {
          questionId: question.id,
          selectedOptions: [question.recommendation!],
          adoptedRecommendation: true,
          customText: '补充一条执行细节',
          skipped: false,
        }
      : { questionId: question.id, selectedOptions: [question.options[0]!], skipped: false },
  )
  session = appendUserTurn(session, s5Questions, s5Answers)
  const lastUserTurn = session.turns.at(-1)!
  check('答案标记采用建议', lastUserTurn.answers?.[0]?.adoptedRecommendation === true)
  check(
    '选中项含推荐答案',
    lastUserTurn.answers?.[0]?.selectedOptions.includes(s5Questions[0]!.recommendation!) === true,
  )
  const s5Summary = formatUserTurnForPrompt(lastUserTurn)
  check('摘要含采用建议', s5Summary.includes('采用建议'))
  check('摘要保留自定义补充', s5Summary.includes('补充一条执行细节'))

  console.log('S6 前两轮不能出包')
  resetQueue()
  session = newSession()
  for (let batch = 1; batch <= 2; batch++) {
    enqueuePayload(payload(`s6-b${batch}`))
    const turn = await nextBatch(session)
    session = appendAssistantTurn(session, turn)
    session = appendUserTurn(session, turn.questions, answerAll(turn.questions))
    check(`第 ${batch} 轮结束仍在决策点`, session.phase === 'decision')
    check(`第 ${batch} 轮不可出包`, canFinalizeDialogue(session) === false)
  }
  check('无出包请求', fetchCalls === 2)

  console.log('S7 第三轮出包')
  enqueuePayload(payload('s7-b3'))
  const s7Turn = await nextBatch(session)
  session = appendAssistantTurn(session, s7Turn)
  session = appendUserTurn(session, s7Turn.questions, answerAll(s7Turn.questions))
  check('第三轮可出包', canFinalizeDialogue(session) === true)
  enqueuePayload(validPack(true))
  const s7Pack = await decomposeFromDialogue(config, {
    seed: session.seed,
    mode: session.mode,
    capture: session.capture,
    turns: session.turns,
  })
  check('decomposeFromDialogue 返回合法包', s7Pack.pack.goals.length === 1)
  check('首次出包未重试', s7Pack.retried === false)

  console.log('S8 第 12 轮仍可继续')
  resetQueue()
  session = newSession()
  for (let batch = 1; batch <= 12; batch++) {
    enqueuePayload(payload(`s8-b${batch}`))
    const turn = await nextBatch(session)
    session = appendAssistantTurn(session, turn)
    session = appendUserTurn(session, turn.questions, answerAll(turn.questions))
  }
  check('第 12 轮结束 round 为 12', session.round === 12)
  check('第 12 轮仍在决策点', session.phase === 'decision')
  check('第 12 轮可出包', canFinalizeDialogue(session) === true)
  enqueuePayload(payload('s8-b13'))
  const s8Turn = await nextBatch(session)
  session = appendAssistantTurn(session, s8Turn)
  check('第 13 轮正常请求下一批', session.round === 13 && s8Turn.questions.length === 5)
  check('无强制收口错误', fetchCalls === 13)

  console.log('S13 decomposeFromDialogue 合法包与版本')
  resetQueue()
  enqueuePayload(validPack(true))
  const s13 = await decomposeFromDialogue(config, {
    seed: '想把公众号写作稳定下来',
    mode: 'brainstorm',
    capture: {
      insights: [],
      decisions: ['先做选题库'],
      assumptions: [],
      openQuestions: [],
      frontier: [],
    },
    turns: [],
  })
  check('PROMPT_VERSION 为 3', PROMPT_VERSION === 3)
  check('来源强制为 knapsack-ai', s13.pack.source === 'knapsack-ai')
  check('已有 externalId 原样保留', s13.pack.goals[0]!.externalId === 'goal-stable-writing')
  check(
    '里程碑与任务 externalId 保留',
    s13.pack.goals[0]!.milestones[0]!.externalId === 'ms-topic-bank' &&
      s13.pack.goals[0]!.milestones[0]!.tasks[0]!.externalId === 'task-collect-topics',
  )
  check('出包温度为 0.3', lastBodies[0]!.temperature === 0.3)
  check('出包 prompt 为单条 user 消息', lastBodies[0]!.messages.length === 1)

  console.log('S13b 缺 externalId 时按标题兜底')
  resetQueue()
  enqueuePayload(validPack(false))
  const s13b = await decomposeFromDialogue(config, {
    seed: '想把公众号写作稳定下来',
    mode: 'brainstorm',
    capture: {
      insights: [],
      decisions: [],
      assumptions: [],
      openQuestions: [],
      frontier: [],
    },
    turns: [],
  })
  const prefilledGoal = s13b.pack.goals[0]!
  const prefilledMilestone = prefilledGoal.milestones[0]!
  const prefilledTask = prefilledMilestone.tasks[0]!
  check('目标 externalId 已补齐', typeof prefilledGoal.externalId === 'string' && prefilledGoal.externalId.length > 0)
  check('里程碑 externalId 已补齐且不与目标重复', !!prefilledMilestone.externalId && prefilledMilestone.externalId !== prefilledGoal.externalId)
  check('任务 externalId 已补齐', typeof prefilledTask.externalId === 'string' && prefilledTask.externalId.length > 0)
  check(
    '补齐后 externalId 全包唯一',
    new Set([
      prefilledGoal.externalId,
      prefilledMilestone.externalId,
      prefilledTask.externalId,
    ]).size === 3,
  )

  console.log(`\nfailed=${failed}`)
  if (failed > 0) process.exit(1)
  console.log('全部通过')
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => {
    globalThis.fetch = originalFetch
  })
