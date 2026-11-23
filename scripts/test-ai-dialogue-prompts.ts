/**
 * AI 对话 prompt 与消息组装测试：U4、U5、U6、U7、U8、U11。
 * 覆盖首轮消息、最近 6 对问答压缩、双模式 system prompt 与出包 prompt。
 *
 * 运行：node --import ./scripts/lib/tsx-preload.mjs --import tsx scripts/test-ai-dialogue-prompts.ts
 */
import {
  buildDialogueDecomposePrompt,
  buildDialogueTurnSystemPrompt,
  type DialogueCapture,
  type DialogueQuestion,
  type DialogueSession,
  type DialogueTurn,
  type ExistingGoalContext,
} from '../src/mods/mod-goals/prompts'
import {
  buildDialogueMessages,
  createDialogueSession,
  createEmptyCapture,
} from '../src/mods/mod-goals/services/aiDialogue'

let failed = 0
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.error(`FAIL  ${name}`)
  }
}

const ISO = '2026-11-23T08:00:00.000Z'

function questionsOf(batch: number): DialogueQuestion[] {
  return Array.from({ length: 5 }, (_, index) => ({
    id: `b${batch}-q${index + 1}`,
    text: `第 ${batch} 批第 ${index + 1} 个问题`,
    why: '需要明确执行口径',
    options: ['选项一', '选项二', '选项三'],
  }))
}

function assistantTurn(batch: number): DialogueTurn {
  return {
    id: `a${batch}`,
    speaker: 'assistant',
    text: `第 ${batch} 批追问`,
    questions: questionsOf(batch),
    createdAt: ISO,
  }
}

function userTurn(batch: number): DialogueTurn {
  return {
    id: `u${batch}`,
    speaker: 'user',
    text: '已回答 5 题，跳过 0 题，其中不知道 0 题',
    questions: questionsOf(batch),
    answers: questionsOf(batch).map((question) => ({
      questionId: question.id,
      questionText: question.text,
      selectedOptions: [question.options[0]!],
      skipped: false,
    })),
    createdAt: ISO,
  }
}

function sessionWithPairs(pairs: number): DialogueSession {
  const session = createDialogueSession({
    mode: 'brainstorm',
    seed: '想把公众号写作稳定下来',
    source: { kind: 'freeform' },
  })
  const turns: DialogueTurn[] = []
  for (let batch = 1; batch <= pairs; batch++) {
    turns.push(assistantTurn(batch), userTurn(batch))
  }
  return {
    ...session,
    turns,
    round: pairs,
    phase: 'decision',
    capture: {
      insights: ['首轮洞察：写作时间不稳定'],
      decisions: ['先写选题库'],
      assumptions: ['每周可投入 10 小时'],
      openQuestions: ['是否做视频'],
      frontier: ['是否做视频', '更新频率'],
    },
  }
}

function capture(): DialogueCapture {
  return {
    insights: ['洞察甲'],
    decisions: ['决定甲'],
    assumptions: ['假设甲'],
    openQuestions: ['待定甲'],
    frontier: ['决策点甲'],
  }
}

const existing: ExistingGoalContext = {
  goal: {
    externalId: 'goal-weekly-writing',
    title: '每周写作',
    why: '积累选题',
    successCriteria: '8 周 8 篇',
    horizon: 'quarter',
    startDate: '2026-11-01',
    status: 'active',
  },
  milestones: [
    {
      externalId: 'ms-topic-bank',
      title: '选题库',
      acceptance: '20 个选题',
      status: 'active',
      tasks: [{ externalId: 'task-collect', title: '收集问题', status: 'todo' }],
    },
  ],
}

console.log('U4 首轮消息')
const firstMessages = buildDialogueMessages({
  session: createDialogueSession({
    mode: 'brainstorm',
    seed: '想把公众号写作稳定下来',
    source: { kind: 'freeform' },
  }),
  today: '2026-11-23',
})
check('首轮消息数为 2', firstMessages.length === 2)
check(
  '首轮 roles 为 system/user',
  firstMessages[0]?.role === 'system' && firstMessages[1]?.role === 'user',
)
check('首轮 user 含 5 到 7 个反问', firstMessages[1]!.content.includes('5 到 7 个反问'))
check('首轮 user 含 seed', firstMessages[1]!.content.includes('想把公众号写作稳定下来'))
check('首轮没有 assistant 历史', firstMessages.every((message) => message.role !== 'assistant'))

console.log('U5 最近 6 对问答压缩')
const seven = sessionWithPairs(7)
const compressed = buildDialogueMessages({ session: seven, today: '2026-11-23' })
const assistantMessages = compressed.filter((message) => message.role === 'assistant')
check('7 对问答只保留 6 对 assistant 消息', assistantMessages.length === 6)
check('最早一批不进最近窗口', !compressed.some((message) => message.content.includes('第 1 批追问')))
check('第 7 批在最近窗口内', compressed.some((message) => message.content.includes('第 7 批追问')))
const userPrompt = compressed[1]!.content
check('capture 账本完整注入', userPrompt.includes('首轮洞察：写作时间不稳定'))
check('assumptions 与 openQuestions 完整', userPrompt.includes('每周可投入 10 小时') && userPrompt.includes('是否做视频'))
check('frontier 完整注入', userPrompt.includes('是否做视频') && userPrompt.includes('更新频率'))
check(
  '全部消息不含最大轮数',
  compressed.every((message) => !message.content.includes('最大轮数')),
)
check(
  '轮次提示显示第 8 轮且无上限',
  userPrompt.includes('当前第 8 轮') && userPrompt.includes('提问轮数没有上限'),
)

console.log('U6 brainstorm system prompt')
const brainstorm = buildDialogueTurnSystemPrompt('brainstorm')
check('含扩大可选方向', brainstorm.includes('扩大可选方向'))
check('含 5 到 7 个反问', brainstorm.includes('5 到 7 个反问'))
check('含每题 2 到 4 个快捷选项', brainstorm.includes('2 到 4 个快捷选项'))
check('含问题之间不得互相依赖', brainstorm.includes('问题之间不得互相依赖'))
check('不含 goal-pack 字段规范', !brainstorm.includes('## 字段规范') && !brainstorm.includes('schemaVersion'))

console.log('U7 grill system prompt')
const grill = buildDialogueTurnSystemPrompt('grill')
check('含 frontier', grill.includes('frontier'))
check('含 5 到 7 个反问', grill.includes('5 到 7 个反问'))
check('含 2 到 4 个快捷选项', grill.includes('2 到 4 个快捷选项'))
check('含 recommendation', grill.includes('recommendation'))
check('含不采纳代价', grill.includes('不采纳代价'))
check('不含最大轮数', !grill.includes('最大轮数'))

console.log('U8 出包 prompt 账本')
const decomposePrompt = buildDialogueDecomposePrompt({
  seed: '想把公众号写作稳定下来',
  mode: 'brainstorm',
  capture: capture(),
  turns: [assistantTurn(1), userTurn(1)],
})
check('含 dialogue_ledger 标签', decomposePrompt.includes('<dialogue_ledger>'))
check('含 decisions', decomposePrompt.includes('已确认 decisions') && decomposePrompt.includes('决定甲'))
check('含 assumptions', decomposePrompt.includes('可能为假设 assumptions') && decomposePrompt.includes('假设甲'))
check('含 openQuestions', decomposePrompt.includes('待定 openQuestions') && decomposePrompt.includes('待定甲'))
check('含 frontier', decomposePrompt.includes('frontier 决策点') && decomposePrompt.includes('决策点甲'))
check(
  '含未确认不写事实约束',
  decomposePrompt.includes('未确认、被跳过、留在 frontier 的事项只能进 assumptions，不得写成确定事实'),
)
check('含完整对话轮次', decomposePrompt.includes('助手：') && decomposePrompt.includes('用户：'))

console.log('U11 existing_goal 注入')
const existingPrompt = buildDialogueDecomposePrompt({
  seed: '想把公众号写作稳定下来',
  mode: 'grill',
  capture: capture(),
  turns: [assistantTurn(1), userTurn(1)],
  existing,
})
check('出包 prompt 含 existing_goal 标签', existingPrompt.includes('<existing_goal>'))
check('出包 prompt 沿用 externalId 约束', existingPrompt.includes('必须原样沿用其 externalId'))
check('出包 prompt 含目标现状', existingPrompt.includes('每周写作') && existingPrompt.includes('选题库'))
check('出包 prompt 保护本地 status', existingPrompt.includes('导入器会保留本地 status'))

const plainMessages = buildDialogueMessages({
  session: createDialogueSession({ mode: 'grill', seed: '新想法', source: { kind: 'idea' } }),
})
const existingMessages = buildDialogueMessages({
  session: createDialogueSession({ mode: 'grill', seed: '新想法', source: { kind: 'goal', id: 'g1' } }),
  existing,
})
check('无 existing 时不注入', !plainMessages[1]!.content.includes('<existing_goal>'))
check('有 existing 时注入到 user 素材', existingMessages[1]!.content.includes('<existing_goal>'))
check('有 existing 时 system 追加约束', existingMessages[0]!.content.includes('## 已有目标约束'))

console.log(`\nfailed=${failed}`)
if (failed > 0) process.exit(1)
console.log('全部通过')
