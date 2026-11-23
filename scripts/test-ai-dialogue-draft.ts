/**
 * AI 对话草稿迁移与恢复测试：U9、U10、S9。
 * 覆盖旧草稿迁移为单条 user turn、迁移后不能提前出包、决策点草稿恢复。
 *
 * 运行：node --import ./scripts/lib/tsx-preload.mjs --import tsx scripts/test-ai-dialogue-draft.ts
 */
import type { DialogueAnswer, DialogueQuestion, DialogueSession } from '../src/mods/mod-goals/prompts'
import {
  canFinalizeDialogue,
  createDialogueSession,
  migrateLegacyDraft,
  parseDraft,
  serializeDraft,
  type AiWizardDraftV2,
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

console.log('U9 旧草稿迁移')
const legacy = {
  ideaText: '想把公众号写作稳定下来',
  questions: [
    { id: 'q1', question: '每周能投入多少时间？', why: '估算节奏', layer: 'goal' },
    { id: 'q2', question: '希望达到什么结果？', why: '定义成功', layer: 'goal' },
    { id: 'q3', question: '有没有选题来源？', why: '判断可行性', layer: 'milestone' },
  ],
  answers: { q1: '每周 10 小时' },
  unknown: { q2: true },
}
const migrated = migrateLegacyDraft(legacy)
check('旧草稿可识别并迁移', migrated !== null && migrated.migrated === true)
const draft = migrated!.draft
check('迁移后 schemaVersion 为 2', draft.schemaVersion === 2)
check('迁移后 step 为 dialogue', draft.step === 'dialogue')
check('迁移后只有一个 user turn', draft.session?.turns.length === 1 && draft.session.turns[0]!.speaker === 'user')
check('turn 文本以恢复标记开头', draft.session?.turns[0]!.text.startsWith('从旧版草稿恢复：') === true)
check('已答内容写入 turn', draft.session?.turns[0]!.text.includes('每周 10 小时') === true)
check('未答内容标注用户未回答', draft.session?.turns[0]!.text.includes('希望达到什么结果？ 用户未回答') === true)
check('未知项进入 assumptions', draft.session?.capture.assumptions.includes('用户未回答：希望达到什么结果？') === true)
check('未答项进入 assumptions', draft.session?.capture.assumptions.includes('用户未回答：有没有选题来源？') === true)
check('迁移后 round 为 0', draft.session?.round === 0)
check('迁移后 phase 为 awaiting_user', draft.session?.phase === 'awaiting_user')
check('迁移固定 brainstorm 模式', draft.session?.mode === 'brainstorm')

console.log('U10 迁移后不能提前出包')
check('迁移草稿不可出包', canFinalizeDialogue(draft.session ?? null) === false)

console.log('S9 决策点草稿恢复')
function questions(): DialogueQuestion[] {
  return Array.from({ length: 5 }, (_, index) => ({
    id: `d-q${index + 1}`,
    text: `决策点题目 ${index + 1}`,
    why: '明确口径',
    options: ['甲', '乙', '丙'],
    recommendation: '甲',
  }))
}
const qs = questions()
const answers: DialogueAnswer[] = [
  { questionId: 'd-q1', questionText: qs[0]!.text, selectedOptions: ['甲'], skipped: false },
  {
    questionId: 'd-q2',
    questionText: qs[1]!.text,
    selectedOptions: [],
    customText: '自定义补充内容',
    skipped: false,
  },
  {
    questionId: 'd-q3',
    questionText: qs[2]!.text,
    selectedOptions: [],
    skipped: true,
    skipReason: 'skipped',
  },
  {
    questionId: 'd-q4',
    questionText: qs[3]!.text,
    selectedOptions: [],
    skipped: true,
    skipReason: 'unknown',
  },
  {
    questionId: 'd-q5',
    questionText: qs[4]!.text,
    selectedOptions: ['甲'],
    adoptedRecommendation: true,
    skipped: false,
  },
]
const session: DialogueSession = {
  ...createDialogueSession({
    mode: 'grill',
    seed: '想把公众号写作稳定下来',
    source: { kind: 'goal', id: 'g1' },
  }),
  turns: [
    { id: 'a1', speaker: 'assistant', text: '第一批追问', questions: qs, createdAt: ISO },
    {
      id: 'u1',
      speaker: 'user',
      text: '已回答 3 题，跳过 2 题，其中不知道 1 题',
      questions: qs,
      answers,
      createdAt: ISO,
    },
  ],
  round: 3,
  phase: 'decision',
  updatedAt: ISO,
}
const converged: AiWizardDraftV2 = {
  schemaVersion: 2,
  step: 'converged',
  ideaText: '想把公众号写作稳定下来',
  mode: 'grill',
  session,
  updatedAt: ISO,
}
const restored = parseDraft(JSON.parse(serializeDraft(converged)))
check('决策点草稿可解析', restored !== null)
check('恢复 step 为 converged', restored?.step === 'converged')
check('恢复 session phase 为 decision', restored?.session?.phase === 'decision')
check('恢复整批题目', restored?.session?.turns[0]?.questions?.length === 5)
check('恢复每题快捷选项', restored?.session?.turns[0]?.questions?.[0]?.options.length === 3)
check('恢复自定义补充', restored?.session?.turns[1]?.answers?.[1]?.customText === '自定义补充内容')
check('恢复跳过原因', restored?.session?.turns[1]?.answers?.[2]?.skipReason === 'skipped')
check('恢复不知道原因', restored?.session?.turns[1]?.answers?.[3]?.skipReason === 'unknown')
check('恢复采用建议标记', restored?.session?.turns[1]?.answers?.[4]?.adoptedRecommendation === true)
check('恢复后仍可出包', canFinalizeDialogue(restored?.session ?? null) === true)

const brokenConverged = {
  ...converged,
  session: { ...session, turns: [{ id: 'a1', speaker: 'assistant', text: '只有问题没有回答', questions: qs, createdAt: ISO }] },
}
const fallback = parseDraft(brokenConverged)
check('决策点缺完整问答时回退 dialogue', fallback?.step === 'dialogue')
check('回退后 phase 为 awaiting_user', fallback?.session?.phase === 'awaiting_user')
check('回退后不能出包', canFinalizeDialogue(fallback?.session ?? null) === false)

console.log(`\nfailed=${failed}`)
if (failed > 0) process.exit(1)
console.log('全部通过')
