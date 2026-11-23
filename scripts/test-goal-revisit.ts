/**
 * 目标续聊上下文测试：已立项目标投影为 AI prompt 素材，校验 ID 与层级保真。
 *
 * 运行：node --import ./scripts/lib/tsx-preload.mjs --import tsx scripts/test-goal-revisit.ts
 */
import { newGoal, newMilestone, newTask } from '../src/mods/mod-goals/schema'
import { buildExistingGoalContext, projectTasks } from '../src/mods/mod-goals/services/goalContext'
import {
  buildClarifyPrompt,
  buildDecomposePrompt,
  buildDialogueDecomposePrompt,
} from '../src/mods/mod-goals/prompts'

let failed = 0
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.error(`FAIL  ${name}`)
  }
}

const goal = {
  ...newGoal({ title: '每周写作', startDate: '2026-11-22', externalId: 'goal-weekly-writing' }),
  why: '为公众号积累选题',
  successCriteria: '8 周发 8 篇',
  status: 'active' as const,
}
const m1 = {
  ...newMilestone({ goalId: goal.id, title: '选题库', acceptance: '20 个选题', order: 0, externalId: 'ms-topic-bank' }),
  status: 'active' as const,
}
const m2 = newMilestone({ goalId: goal.id, title: '发布复盘', acceptance: '每篇一份复盘', order: 1 })
const t1 = newTask({ milestoneId: m1.id, title: '收集读者问题', externalId: 'task-collect-questions' })
const t1a = newTask({ milestoneId: m1.id, parentId: t1.id, title: '翻最近留言' })
const t2 = { ...newTask({ milestoneId: m2.id, title: '写复盘模板' }), status: 'done' as const }
const tasks = [t1, t1a, t2]
const tasksOf = (id: string) => tasks.filter((t) => t.milestoneId === id)

const ctx = buildExistingGoalContext(goal, [m1, m2], tasksOf)

check('目标 externalId 透传', ctx.goal.externalId === goal.externalId)
check('里程碑数量与顺序', ctx.milestones.length === 2 && ctx.milestones[0].externalId === 'ms-topic-bank')
check('缺失里程碑 ID 由标题稳定生成', !!ctx.milestones[1].externalId)
check('任务树保留 externalId', ctx.milestones[0].tasks[0].externalId === 'task-collect-questions')
check('子任务被投影', ctx.milestones[0].tasks[0].children?.length === 1)
check('孙子层不投影', ctx.milestones[0].tasks[0].children?.[0]?.children === undefined)
check('任务完成状态透传', ctx.milestones[1].tasks[0].status === 'done')
check('目标 status 投影', ctx.goal.status === 'active')
check('里程碑 status 投影', ctx.milestones[0].status === 'active' && ctx.milestones[1].status === 'todo')

const clarify = buildClarifyPrompt('想调整方向', ctx)
check('澄清提示词注入 existing_goal 标签', clarify.includes('<existing_goal>') && clarify.includes('每周写作'))
check('澄清提示词沿用 ID 约束', clarify.includes('请沿用其中有 externalId 的实体 ID'))
check('澄清提示词保留原始想法', clarify.includes('<user_idea>\n想调整方向\n</user_idea>'))

const decompose = buildDecomposePrompt('想调整方向', [{ question: '复盘频率？', answer: '每周一次' }], ctx)
check('拆解提示词注入目标现状', decompose.includes('为公众号积累选题') && decompose.includes('20 个选题'))
check('拆解提示词输出目标状态', decompose.includes('状态：active'))
check('拆解提示词输出里程碑状态', decompose.includes('选题库 [externalId: ms-topic-bank]（active）'))
check('拆解提示词要求沿用 externalId', decompose.includes('必须原样沿用其 externalId'))
check('拆解提示词保留回答', decompose.includes('复盘频率？') && decompose.includes('每周一次'))

const dialogueDecompose = buildDialogueDecomposePrompt({
  seed: '想调整方向',
  mode: 'grill',
  capture: {
    insights: [],
    decisions: ['先保住现有选题库'],
    assumptions: [],
    openQuestions: [],
    frontier: [],
  },
  turns: [],
  existing: ctx,
})
check('对话出包提示词注入 existing_goal', dialogueDecompose.includes('<existing_goal>') && dialogueDecompose.includes('每周写作'))
check(
  '对话出包提示词要求沿用 externalId',
  dialogueDecompose.includes('必须原样沿用其 externalId'),
)
check(
  '对话出包提示词输出状态',
  dialogueDecompose.includes('状态：active') && dialogueDecompose.includes('（active）'),
)

const plainClarify = buildClarifyPrompt('新想法')
check('新建流程不注入 existing_goal', !plainClarify.includes('<existing_goal>'))
const plainDecompose = buildDecomposePrompt('新想法', [])
check('新建拆解不要求沿用 ID', !plainDecompose.includes('必须原样沿用其 externalId'))

const nested = projectTasks(tasks, m1.id, t1.id)
check('projectTasks 按 parentId 过滤', nested.length === 1 && nested[0].title === '翻最近留言')

if (failed) {
  console.error(`\n${failed} 个检查失败`)
  process.exit(1)
}
console.log('\n全部通过')
