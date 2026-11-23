/**
 * AI 对话协议 schema 测试：U1、U2、U3、U13、U14、U15。
 * 覆盖单轮输出题量、选项数量、grill 必填字段、答案校验与批次一致性。
 *
 * 运行：node --import ./scripts/lib/tsx-preload.mjs --import tsx scripts/test-ai-dialogue-schema.ts
 */
import {
  buildAssistantTurnSchema,
  buildDialogueAnswerSchema,
  type DialogueAnswer,
  type DialogueMode,
  type DialogueQuestion,
} from '../src/mods/mod-goals/prompts'
import { validateBatchAnswers } from '../src/mods/mod-goals/services/aiDialogue'

let failed = 0
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.error(`FAIL  ${name}`)
  }
}

function question(
  id: string,
  options: string[] = ['选项 A', '选项 B'],
  extra: Partial<DialogueQuestion> = {},
): DialogueQuestion {
  return { id, text: `问题 ${id} 的题面`, options, ...extra }
}

function payload(questions: unknown[], mode: DialogueMode = 'brainstorm') {
  return {
    text: '这是本轮追问的引导语',
    questions,
    capture: {},
    frontier: [],
  }
}

function schemaAccept(questions: unknown[], mode: DialogueMode = 'brainstorm'): boolean {
  return buildAssistantTurnSchema(mode).safeParse(payload(questions, mode)).success
}

function answer(overrides: Partial<DialogueAnswer>): DialogueAnswer {
  return {
    questionId: 'q1',
    selectedOptions: [],
    skipped: false,
    ...overrides,
  }
}

console.log('U1 题量边界')
check('0 题被拒', !schemaAccept([]))
check('4 题被拒', !schemaAccept([1, 2, 3, 4].map((n) => question(`q${n}`))))
check('5 题通过', schemaAccept([1, 2, 3, 4, 5].map((n) => question(`q${n}`))))
check('7 题通过', schemaAccept([1, 2, 3, 4, 5, 6, 7].map((n) => question(`q${n}`))))
check('8 题被拒', !schemaAccept([1, 2, 3, 4, 5, 6, 7, 8].map((n) => question(`q${n}`))))

console.log('U2 brainstorm 选项')
const fiveBrainstorm = [1, 2, 3, 4, 5].map((n) => question(`b${n}`))
check('合法 brainstorm turn 通过', schemaAccept(fiveBrainstorm))
check('缺 options 被拒', !schemaAccept([{ id: 'q1', text: '题面' }, ...fiveBrainstorm.slice(1)]))
check('只有 1 个选项被拒', !schemaAccept([question('q1', ['唯一选项']), ...fiveBrainstorm.slice(1)]))
check(
  '5 个选项被拒',
  !schemaAccept([question('q1', ['A', 'B', 'C', 'D', 'E']), ...fiveBrainstorm.slice(1)]),
)
check(
  '重复选项被拒',
  !schemaAccept([question('q1', ['A', 'A']), ...fiveBrainstorm.slice(1)]),
)
check('4 个选项通过', schemaAccept([question('q1', ['A', 'B', 'C', 'D']), ...fiveBrainstorm.slice(1)]))
check(
  '同批重复 id 被拒',
  !schemaAccept([question('same'), question('same'), ...fiveBrainstorm.slice(2)]),
)
check(
  '同批重复题面被拒',
  !schemaAccept([
    { id: 'q1', text: '相同题面', options: ['A', 'B'] },
    { id: 'q2', text: '相同题面', options: ['A', 'B'] },
    ...fiveBrainstorm.slice(2),
  ]),
)

console.log('U3 grill 必填字段')
const grillQuestion = (id: string, extra: Partial<DialogueQuestion> = {}) =>
  question(id, ['先做最小版本', '先补齐信息'], {
    why: '不明确会拖延整体节奏',
    recommendation: '先做最小版本',
    ...extra,
  })
const fiveGrill = [1, 2, 3, 4, 5].map((n) => grillQuestion(`g${n}`))
check('合法 grill turn 通过', schemaAccept(fiveGrill, 'grill'))
check(
  'grill 缺 recommendation 被拒',
  !schemaAccept([grillQuestion('g1', { recommendation: undefined }), ...fiveGrill.slice(1)], 'grill'),
)
check(
  'grill 缺 why 被拒',
  !schemaAccept([grillQuestion('g1', { why: undefined }), ...fiveGrill.slice(1)], 'grill'),
)
check(
  'grill 推荐不在选项中 被拒',
  !schemaAccept(
    [grillQuestion('g1', { recommendation: '不在选项里的答案' }), ...fiveGrill.slice(1)],
    'grill',
  ),
)
check('brainstorm 不强制 recommendation', schemaAccept(fiveBrainstorm, 'brainstorm'))

console.log('U13 答案跳过规则')
const q1 = question('q1')
check(
  'skipped=true 无 skipReason 被拒',
  !buildDialogueAnswerSchema(q1).safeParse(answer({ skipped: true })).success,
)
check(
  'skipped=true 允许选项与补充同时为空',
  buildDialogueAnswerSchema(q1).safeParse(
    answer({ skipped: true, skipReason: 'unknown', selectedOptions: [], customText: '' }),
  ).success,
)
check(
  'skipped=false 选项与补充同空被拒',
  !buildDialogueAnswerSchema(q1).safeParse(answer({ skipped: false })).success,
)
check(
  'skipped=false 仅自定义补充通过',
  buildDialogueAnswerSchema(q1).safeParse(answer({ skipped: false, customText: '我自己补充' })).success,
)

console.log('U14 批次一致性')
const batchQuestions = [1, 2, 3, 4, 5].map((n) => question(`c${n}`))
const fullAnswers = batchQuestions.map((item) =>
  answer({ questionId: item.id, selectedOptions: [item.options[0]!] }),
)
check('答案数等于题目数时通过', validateBatchAnswers(batchQuestions, fullAnswers).length === 0)
const shortAnswers = fullAnswers.slice(0, 4)
check(
  '答案数少于题目数返回错误',
  validateBatchAnswers(batchQuestions, shortAnswers).some((message) => message.includes('答案数量')),
)
check(
  '答案数多于题目数返回错误',
  validateBatchAnswers(batchQuestions, [...fullAnswers, fullAnswers[0]!]).length > 0,
)

console.log('U15 选项来源与采用建议')
const recommended = question('q1', ['方案甲', '方案乙'], { recommendation: '方案甲' })
check(
  '非选项内选项被拒',
  !buildDialogueAnswerSchema(recommended).safeParse(
    answer({ questionId: 'q1', selectedOptions: ['方案丙'] }),
  ).success,
)
check(
  '采用建议但未选推荐答案被拒',
  !buildDialogueAnswerSchema(recommended).safeParse(
    answer({ questionId: 'q1', selectedOptions: ['方案乙'], adoptedRecommendation: true }),
  ).success,
)
check(
  '采用建议且选中推荐答案通过',
  buildDialogueAnswerSchema(recommended).safeParse(
    answer({
      questionId: 'q1',
      selectedOptions: ['方案甲'],
      adoptedRecommendation: true,
      customText: '再补一条',
    }),
  ).success,
)
const noRecommendation = question('q2', ['甲', '乙'])
check(
  '题目无推荐答案时不能标记采用建议',
  !buildDialogueAnswerSchema(noRecommendation).safeParse(
    answer({ questionId: 'q2', selectedOptions: ['甲'], adoptedRecommendation: true }),
  ).success,
)

console.log(`\nfailed=${failed}`)
if (failed > 0) process.exit(1)
console.log('全部通过')
