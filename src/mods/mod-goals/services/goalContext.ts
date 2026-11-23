/**
 * 把本地已立项目标投影成 AI 可读取的上下文。
 * 手工新建的目标可能没有 externalId，这里在投影时按稳定规则补齐，
 * 并把补齐结果写回本地，使 AI 回灌包能通过 externalId 精确 upsert 到同一棵树。
 */
import { db } from '../../../db'
import { slugify } from './ids'
import type { ExistingGoalContext } from '../prompts'
import type { Cycle, Goal, Milestone, Task } from '../schema'

const goalsTable = () => db.table<Goal, string>('mod_goals_goals')
const milestonesTable = () => db.table<Milestone, string>('mod_goals_milestones')
const tasksTable = () => db.table<Task, string>('mod_goals_tasks')

interface ChildRef {
  externalId?: string
  title: string
  status?: string
}

/** 纯函数：任务树 → 上下文片段（最多投影到孙子层，避免 prompt 过长） */
export function projectTasks(
  tasks: readonly Task[],
  milestoneId: string,
  parentId?: string,
  depth = 0,
): ExistingGoalContext['milestones'][number]['tasks'] {
  return tasks
    .filter((task) => task.milestoneId === milestoneId && (task.parentId ?? '') === (parentId ?? ''))
    .sort((a, b) => a.order - b.order)
    .map((task) => ({
      externalId: task.externalId,
      title: task.title,
      detail: task.detail,
      status: task.status,
      ...(depth < 1
        ? { children: projectTasks(tasks, milestoneId, task.id, depth + 1) as ChildRef[] }
        : {}),
    }))
    .map((task) => (task.children?.length ? task : { ...task, children: undefined }))
}

/** 纯函数：目标 + 本地树 → AI 上下文 */
export function buildExistingGoalContext(
  goal: Goal,
  milestones: readonly Milestone[],
  tasksOf: (milestoneId: string) => Task[],
  _cycles: readonly Cycle[] = [],
): ExistingGoalContext {
  const goalExternalId = goal.externalId ?? slugify(goal.title)
  return {
    goal: {
      externalId: goalExternalId,
      title: goal.title,
      why: goal.why,
      successCriteria: goal.successCriteria,
      horizon: goal.horizon,
      startDate: goal.startDate,
      targetDate: goal.targetDate,
      status: goal.status,
    },
    milestones: [...milestones]
      .sort((a, b) => a.order - b.order)
      .map((m) => ({
        externalId: m.externalId ?? `${goalExternalId}-${slugify(m.title)}`,
        title: m.title,
        acceptance: m.acceptance,
        targetDate: m.targetDate,
        status: m.status,
        tasks: projectTasks(tasksOf(m.id), m.id).map((task) => ({
          ...task,
          externalId:
            task.externalId ?? `${goalExternalId}-${slugify(m.title)}-task-${slugify(task.title)}`,
        })),
      })),
  }
}

/**
 * 打开「AI 再梳理」时调用：为目标树里缺 externalId 的实体补齐 ID 并落库。
 * 仅补缺口，不改变任何已有 ID 或状态。
 */
export async function ensureGoalExternalIds(goalId: string): Promise<void> {
  const goal = await goalsTable().get(goalId)
  if (!goal) return
  const goalExternalId = goal.externalId ?? slugify(goal.title)
  const milestoneRows = await milestonesTable().where('goalId').equals(goalId).toArray()
  const milestoneIds = new Set(milestoneRows.map((m) => m.id))
  const taskRows = (await tasksTable().toArray()).filter((t) => milestoneIds.has(t.milestoneId))

  const goalUpdates: Goal[] = goal.externalId ? [] : [{ ...goal, externalId: goalExternalId }]
  // 标题可能重复，追加序号保证 externalId 全局唯一
  const milestonesByOrder = [...milestoneRows].sort((a, b) => a.order - b.order)
  const milestoneUpdates: Milestone[] = milestonesByOrder
    .map((m, index) => ({ m, index }))
    .filter(({ m }) => !m.externalId)
    .map(({ m, index }) => ({
      ...m,
      externalId: `${goalExternalId}-${slugify(m.title)}-${index}`,
    }))
  const externalIdByMilestone = new Map(milestoneRows.map((m) => [m.id, m.externalId]))
  for (const m of milestoneUpdates) externalIdByMilestone.set(m.id, m.externalId!)

  const taskUpdates: Task[] = []
  const taskCounter = new Map<string, number>()
  const tasksByPosition = [...taskRows].sort(
    (a, b) =>
      a.milestoneId.localeCompare(b.milestoneId) ||
      a.order - b.order ||
      a.id.localeCompare(b.id),
  )
  for (const task of tasksByPosition) {
    if (task.externalId) continue
    const milestoneSlug = externalIdByMilestone.get(task.milestoneId) ?? slugify(task.milestoneId)
    const index = taskCounter.get(task.milestoneId) ?? 0
    taskCounter.set(task.milestoneId, index + 1)
    taskUpdates.push({
      ...task,
      externalId: `${milestoneSlug}-task-${index}-${slugify(task.title)}`,
    })
  }

  await db.transaction('rw', [goalsTable(), milestonesTable(), tasksTable()], async () => {
    if (goalUpdates.length) await goalsTable().bulkPut(goalUpdates)
    if (milestoneUpdates.length) await milestonesTable().bulkPut(milestoneUpdates)
    if (taskUpdates.length) await tasksTable().bulkPut(taskUpdates)
  })
}
