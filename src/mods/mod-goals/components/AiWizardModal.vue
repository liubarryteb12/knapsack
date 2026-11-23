<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import {
  NAlert,
  NButton,
  NCheckbox,
  NInput,
  NModal,
  NPopconfirm,
  NTag,
  NTooltip,
  useMessage,
} from 'naive-ui'
import PackPreview from './PackPreview.vue'
import {
  AiDecomposeError,
  PROMPT_VERSION,
  decomposeFromDialogue,
  requestAssistantTurn,
} from '../services/aiDecompose'
import {
  appendAssistantTurn,
  appendUserTurn,
  buildDialogueMessages,
  canFinalizeDialogue,
  createDialogueSession,
  createPayloadValidator,
  getCurrentAnswers,
  getCurrentQuestions,
  migrateLegacyDraft,
  parseDraft,
  serializeDraft,
  validateBatchAnswers,
  type AiWizardDraftV2,
} from '../services/aiDialogue'
import {
  buildImportPlan,
  commitImport,
  findPreviousImport,
  loadLocalSnapshot,
  type ImportPlan,
  type ImportRecord,
} from '../services/parseGoalPack'
import { buildExistingGoalContext, ensureGoalExternalIds } from '../services/goalContext'
import { loadAiConfigWithKey } from '../../../utils/aiConfig'
import { useGoalsStore } from '../store'
import type { Goal, Idea } from '../schema'
import type {
  DialogueAnswer,
  DialogueMode,
  DialogueQuestion,
  DialogueSession,
  ExistingGoalContext,
} from '../prompts'

const props = defineProps<{
  show: boolean
  idea?: Idea | null
  goal?: Goal | null
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  imported: [plan: ImportPlan]
}>()

const store = useGoalsStore()
const message = useMessage()

const BASE_DRAFT_KEY = 'knapsack.goals.ai-draft.v1'
/** 按来源分槽：旧想法单槽保持兼容，目标续聊各目标独立草稿 */
const DRAFT_KEY = computed(() =>
  props.goal ? `${BASE_DRAFT_KEY}.goal.${props.goal.id}` : BASE_DRAFT_KEY,
)

const visible = computed({
  get: () => props.show,
  set: (value: boolean) => emit('update:show', value),
})

type WizardStep = 'input' | 'dialogue' | 'converged' | 'preview'

interface AnswerDraft {
  selectedOptions: string[]
  customText: string
  skipped: boolean
  skipReason?: 'skipped' | 'unknown'
  adoptedRecommendation: boolean
}

interface ModeCard {
  key: DialogueMode
  title: string
  subtitle: string
  fit: string
  pros: string[]
  cons: string[]
  goalNote: string
}

const MODE_CARDS: ModeCard[] = [
  {
    key: 'brainstorm',
    title: '发散共创',
    subtitle: 'brainstorm',
    fit: '想法还模糊，只想找方向',
    pros: [
      '每轮打开多个选项',
      '每题给 2 到 4 个快捷选项',
      '可自由补充',
      '适合从一句话开始',
    ],
    cons: ['反问较多', '需要自己取舍', '没有固定结束点'],
    goalNote: '会围绕现有成果展开多个可能方向，不会建议删除已有里程碑。',
  },
  {
    key: 'grill',
    title: '严格追问',
    subtitle: 'grill me',
    fit: '已有方案，想压实漏洞',
    pros: [
      '每轮 5 到 7 个反问',
      '每题给快捷选项和推荐答案',
      '可自由补充',
      '适合检查成功标准与验收口径',
    ],
    cons: ['问题比较尖锐', '不适合纯找灵感', '需要逐题判断'],
    goalNote: '会用多道反问逐条追问调整依据、验收口径变化与现有进度的冲突。',
  },
]

const step = ref<WizardStep>('input')
const mode = ref<DialogueMode | null>(null)
const session = ref<DialogueSession | null>(null)
const draftAnswers = reactive<Record<string, AnswerDraft>>({})
const invalidQuestionIds = ref<string[]>([])
const showCapture = ref(false)

const ideaText = ref('')
const plan = ref<ImportPlan | null>(null)
const previous = ref<ImportRecord | null>(null)
const force = ref(false)
const error = ref('')
const busy = ref(false)
const busyLabel = ref('')
const noKey = ref(false)
const controller = ref<AbortController | null>(null)
const existing = ref<ExistingGoalContext | null>(null)

const currentQuestions = computed(() => getCurrentQuestions(session.value))
const questionById = computed(
  () => new Map<string, DialogueQuestion>(currentQuestions.value.map((question) => [question.id, question])),
)
const transcriptTurns = computed(() => session.value?.turns ?? [])
const modeLabel = computed(() => {
  if (mode.value === 'grill') return '严格追问'
  if (mode.value === 'brainstorm') return '发散共创'
  return ''
})
const roundEnough = computed(() => canFinalizeDialogue(session.value))
const canStart = computed(
  () => mode.value !== null && ideaText.value.trim().length > 0 && !noKey.value && !busy.value,
)
const canCancel = computed(() => busy.value && controller.value !== null)
const generating = computed(() => busy.value && busyLabel.value.startsWith('正在生成拆解包'))

const captureSections = computed(() => {
  const capture = session.value?.capture
  return [
    { key: 'decisions', label: '已确认 decisions', items: capture?.decisions ?? [] },
    { key: 'assumptions', label: '可能为假设 assumptions', items: capture?.assumptions ?? [] },
    { key: 'openQuestions', label: '待定 openQuestions', items: capture?.openQuestions ?? [] },
    { key: 'frontier', label: '未决 frontier', items: capture?.frontier ?? [] },
  ]
})
const captureTotal = computed(() =>
  captureSections.value.reduce((sum, section) => sum + section.items.length, 0),
)

watch(
  () => props.show,
  async (show) => {
    if (!show) {
      cancelActiveRequest()
      if (step.value !== 'preview') saveDraft()
      return
    }
    reset()
    const config = await loadAiConfigWithKey()
    noKey.value = !config.apiKey
    const idea = props.idea
    if (idea) ideaText.value = idea.raw ? `${idea.title}\n\n${idea.raw}` : idea.title

    let goalReady = true
    const goalRef = props.goal
    if (goalRef) {
      try {
        await ensureGoalExternalIds(goalRef.id)
        await store.loadAll()
      } catch (err) {
        goalReady = false
        error.value = messageOf(err)
      }
    }
    const goal = goalRef ? store.goalById(goalRef.id) : null
    existing.value = goal
      ? buildExistingGoalContext(
          goal,
          store.milestonesOf(goal.id),
          store.tasksOf,
          store.cyclesOf(goal.id),
        )
      : null
    if (goalReady) restoreDraftCompat()
  },
)

watch(
  currentQuestions,
  (questions) => {
    for (const question of questions) {
      if (!draftAnswers[question.id]) draftAnswers[question.id] = emptyAnswer()
    }
  },
  { immediate: true },
)

function emptyAnswer(): AnswerDraft {
  return {
    selectedOptions: [],
    customText: '',
    skipped: false,
    adoptedRecommendation: false,
  }
}

function clearDraftAnswers() {
  Object.keys(draftAnswers).forEach((key) => delete draftAnswers[key])
}

function ensureAnswer(id: string): AnswerDraft {
  const current = draftAnswers[id]
  if (current) return current
  const created = emptyAnswer()
  draftAnswers[id] = created
  return created
}

function reset() {
  step.value = 'input'
  mode.value = null
  session.value = null
  clearDraftAnswers()
  invalidQuestionIds.value = []
  showCapture.value = false
  ideaText.value = ''
  plan.value = null
  previous.value = null
  force.value = false
  error.value = ''
  busy.value = false
  busyLabel.value = ''
  existing.value = null
  controller.value = null
}

function persistedStep(): AiWizardDraftV2['step'] {
  if (step.value === 'preview') {
    return session.value?.phase === 'decision' ? 'converged' : 'dialogue'
  }
  return step.value
}

function saveDraft() {
  try {
    const draft: AiWizardDraftV2 = {
      schemaVersion: 2,
      step: persistedStep(),
      ideaText: ideaText.value,
      ...(mode.value ? { mode: mode.value } : {}),
      ...(session.value ? { session: session.value } : {}),
      updatedAt: new Date().toISOString(),
    }
    localStorage.setItem(DRAFT_KEY.value, serializeDraft(draft))
  } catch {
    /* 草稿保存失败不影响主流程 */
  }
}

function restoreAnswersFromSession() {
  clearDraftAnswers()
  const current = session.value
  if (!current) return
  const answers = new Map(getCurrentAnswers(current).map((answer) => [answer.questionId, answer]))
  for (const question of getCurrentQuestions(current)) {
    const answer = answers.get(question.id)
    draftAnswers[question.id] = answer
      ? {
          selectedOptions: [...answer.selectedOptions],
          customText: answer.customText ?? '',
          skipped: answer.skipped,
          ...(answer.skipReason ? { skipReason: answer.skipReason } : {}),
          adoptedRecommendation: answer.adoptedRecommendation === true,
        }
      : emptyAnswer()
  }
}

function restoreDraftCompat() {
  let rawText: string | null = null
  try {
    rawText = localStorage.getItem(DRAFT_KEY.value)
  } catch {
    return
  }
  if (!rawText) return

  let raw: unknown
  try {
    raw = JSON.parse(rawText)
  } catch {
    return
  }

  let draft = parseDraft(raw)
  if (!draft) {
    const migrated = migrateLegacyDraft(raw)
    if (!migrated) return
    draft = migrated.draft
    try {
      localStorage.setItem(DRAFT_KEY.value, serializeDraft(draft))
    } catch {
      /* 迁移写回失败不影响本次恢复 */
    }
  }

  if (draft.ideaText && !ideaText.value.trim()) ideaText.value = draft.ideaText
  if (draft.mode) mode.value = draft.mode
  if (draft.session) {
    session.value = draft.session
    mode.value = draft.session.mode
    restoreAnswersFromSession()
  }
  if (!session.value) {
    step.value = 'input'
    return
  }
  if (draft.step === 'converged') {
    step.value = 'converged'
  } else if (session.value.phase === 'decision') {
    step.value = 'converged'
  } else {
    step.value = 'dialogue'
  }
}

function clearDraft() {
  try {
    localStorage.removeItem(DRAFT_KEY.value)
  } catch {
    /* ignore */
  }
}

function messageOf(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  if (/接口返回 (401|403)/.test(text)) return `API Key 无效或没有权限（${text}）`
  if (/接口返回 5\d\d/.test(text)) return `AI 接口出错：${text}`
  if (text === '网络不通或请求超时') return '网络不通或请求超时，上一批内容已保留'
  if (err instanceof AiDecomposeError) return text
  return text
}

function hasAssistantTurn(): boolean {
  return (session.value?.turns ?? []).some((turn) => turn.speaker === 'assistant')
}

function isAnsweredTurn(index: number): boolean {
  const next = transcriptTurns.value[index + 1]
  return next?.speaker === 'user'
}

function chooseMode(next: DialogueMode) {
  if (busy.value) return
  if (step.value !== 'input' && hasAssistantTurn()) {
    message.warning('对话已开始，请先重新开始')
    return
  }
  mode.value = next
  saveDraft()
  if (ideaText.value.trim()) startDialogue()
}

function startDialogue() {
  if (busy.value) return
  if (noKey.value) {
    message.warning('请先在「设置」里配置 AI 接口')
    return
  }
  if (!mode.value) {
    message.warning('先选一种对话方式')
    return
  }
  if (!ideaText.value.trim()) {
    message.warning('先写一段想法')
    return
  }

  const goal = props.goal
  const idea = props.idea
  let source: DialogueSession['source']
  if (goal) source = { kind: 'goal', id: goal.id }
  else if (idea) source = { kind: 'idea', id: idea.id }
  else source = { kind: 'freeform' }

  session.value = createDialogueSession({
    mode: mode.value,
    seed: ideaText.value.trim(),
    source,
  })
  clearDraftAnswers()
  invalidQuestionIds.value = []
  error.value = ''
  step.value = 'dialogue'
  saveDraft()
  void requestNextBatch()
}

async function requestNextBatch() {
  if (busy.value) return
  const current = session.value
  if (!current) return
  const config = await loadAiConfigWithKey()
  if (!config.apiKey) {
    noKey.value = true
    return
  }

  const ctrl = new AbortController()
  controller.value = ctrl
  busy.value = true
  busyLabel.value = '正在生成下一批反问…'
  error.value = ''
  try {
    const messages = buildDialogueMessages({
      session: current,
      existing: existing.value ?? undefined,
    })
    const payload = await requestAssistantTurn(
      config,
      {
        mode: current.mode,
        messages,
        validatePayload: createPayloadValidator(current, current.mode),
      },
      ctrl.signal,
    )
    if (ctrl.signal.aborted) return
    session.value = appendAssistantTurn(current, payload)
    clearDraftAnswers()
    invalidQuestionIds.value = []
    step.value = 'dialogue'
    saveDraft()
  } catch (err) {
    if (!ctrl.signal.aborted) error.value = messageOf(err)
  } finally {
    if (controller.value === ctrl) controller.value = null
    busy.value = false
    busyLabel.value = ''
  }
}

function buildAnswers(): DialogueAnswer[] {
  return currentQuestions.value.map((question) => {
    const draft = draftAnswers[question.id] ?? emptyAnswer()
    if (draft.skipped) {
      return {
        questionId: question.id,
        questionText: question.text,
        selectedOptions: [],
        skipped: true,
        skipReason: draft.skipReason ?? 'skipped',
      }
    }
    const selectedOptions = [...draft.selectedOptions]
    const customText = draft.customText.trim()
    const adopted =
      mode.value === 'grill' &&
      draft.adoptedRecommendation &&
      !!question.recommendation &&
      selectedOptions.includes(question.recommendation)
    return {
      questionId: question.id,
      questionText: question.text,
      selectedOptions,
      ...(customText ? { customText } : {}),
      skipped: false,
      ...(adopted ? { adoptedRecommendation: true } : {}),
    }
  })
}

function submitBatch() {
  if (busy.value) return
  const current = session.value
  const questions = currentQuestions.value
  if (!current || questions.length === 0) return

  const answers = buildAnswers()
  const missing = questions.filter((_question, index) => {
    const answer = answers[index]
    if (!answer) return true
    return !answer.skipped && answer.selectedOptions.length === 0 && !answer.customText?.trim()
  })
  invalidQuestionIds.value = missing.map((question) => question.id)
  if (missing.length) {
    error.value = '每题至少点选一个快捷选项或填写自定义补充，也可以跳过或选不知道'
    return
  }

  const errors = validateBatchAnswers(questions, answers)
  if (errors.length) {
    error.value = `本批回答未通过校验：${errors.join('；')}`
    return
  }

  try {
    session.value = appendUserTurn(current, questions, answers)
    error.value = ''
    step.value = 'converged'
    saveDraft()
  } catch (err) {
    error.value = messageOf(err)
  }
}

function continueDeepening() {
  if (busy.value || step.value !== 'converged') return
  saveDraft()
  void requestNextBatch()
}

async function endDialogue() {
  if (busy.value) return
  const current = session.value
  if (!current || !canFinalizeDialogue(current)) return
  const config = await loadAiConfigWithKey()
  if (!config.apiKey) {
    noKey.value = true
    return
  }

  const ctrl = new AbortController()
  controller.value = ctrl
  busy.value = true
  busyLabel.value = '正在生成拆解包，约需一分半钟…'
  error.value = ''
  try {
    const { pack } = await decomposeFromDialogue(
      config,
      {
        seed: current.seed || ideaText.value.trim(),
        mode: current.mode,
        capture: current.capture,
        turns: current.turns,
        existing: existing.value ?? undefined,
      },
      ctrl.signal,
    )
    if (ctrl.signal.aborted) return
    const local = await loadLocalSnapshot()
    plan.value = await buildImportPlan(pack, local)
    previous.value = (await findPreviousImport(plan.value.idempotencyKey)) ?? null
    force.value = false
    step.value = 'preview'
    saveDraft()
  } catch (err) {
    if (!ctrl.signal.aborted) {
      step.value = 'converged'
      error.value = messageOf(err)
    }
  } finally {
    if (controller.value === ctrl) controller.value = null
    busy.value = false
    busyLabel.value = ''
  }
}

function backToDecision() {
  step.value = 'converged'
  plan.value = null
  previous.value = null
  force.value = false
  error.value = ''
  saveDraft()
}

function restartDialogue() {
  session.value = null
  mode.value = null
  clearDraftAnswers()
  invalidQuestionIds.value = []
  plan.value = null
  previous.value = null
  force.value = false
  error.value = ''
  showCapture.value = false
  step.value = 'input'
  saveDraft()
}

function backToInput() {
  session.value = null
  clearDraftAnswers()
  invalidQuestionIds.value = []
  plan.value = null
  previous.value = null
  force.value = false
  error.value = ''
  step.value = 'input'
  saveDraft()
}

async function confirmImport() {
  if (!plan.value) return
  if (previous.value && !force.value) {
    force.value = true
    return
  }
  busy.value = true
  try {
    await commitImport(plan.value, { promptVersion: PROMPT_VERSION })
    await store.loadAll()
    if (props.idea) {
      const matchedIdea = plan.value.pack.ideas.find((item) => item.title === props.idea?.title)
      const goalExternalId = matchedIdea?.goalExternalId ?? plan.value.pack.goals[0]?.externalId
      const goal = plan.value.goals.find((item) => item.externalId === goalExternalId)
      await store.updateIdea(props.idea.id, { status: 'clarified', goalId: goal?.id })
    }
    clearDraft()
    message.success('拆解结果已入库')
    emit('imported', plan.value)
    visible.value = false
  } catch (err) {
    error.value = messageOf(err)
  } finally {
    busy.value = false
  }
}

function cancelActiveRequest() {
  controller.value?.abort()
  controller.value = null
  busy.value = false
  busyLabel.value = ''
}

function handleClose() {
  if (canCancel.value) {
    cancelActiveRequest()
    return
  }
  visible.value = false
}

function isSelected(questionId: string, option: string): boolean {
  return draftAnswers[questionId]?.selectedOptions.includes(option) ?? false
}

function isSkipped(questionId: string): boolean {
  return draftAnswers[questionId]?.skipped === true
}

function skipReasonOf(questionId: string): 'skipped' | 'unknown' | undefined {
  const draft = draftAnswers[questionId]
  return draft?.skipped ? draft.skipReason : undefined
}

function isAdopting(questionId: string): boolean {
  return draftAnswers[questionId]?.adoptedRecommendation === true
}

function customTextOf(questionId: string): string {
  return draftAnswers[questionId]?.customText ?? ''
}

function clearInvalid(questionId: string) {
  invalidQuestionIds.value = invalidQuestionIds.value.filter((item) => item !== questionId)
}

function toggleOption(questionId: string, option: string, checked: boolean) {
  const draft = ensureAnswer(questionId)
  if (draft.skipped) return
  const selected = new Set(draft.selectedOptions)
  if (checked) selected.add(option)
  else selected.delete(option)
  draft.selectedOptions = [...selected]
  const question = questionById.value.get(questionId)
  if (question?.recommendation && !selected.has(question.recommendation)) {
    draft.adoptedRecommendation = false
  }
  clearInvalid(questionId)
}

function setCustomText(questionId: string, value: string) {
  const draft = ensureAnswer(questionId)
  if (draft.skipped) return
  draft.customText = value
  clearInvalid(questionId)
}

function toggleSkip(questionId: string, reason: 'skipped' | 'unknown') {
  const draft = ensureAnswer(questionId)
  if (draft.skipped && draft.skipReason === reason) {
    draft.skipped = false
    draft.skipReason = undefined
  } else {
    draft.skipped = true
    draft.skipReason = reason
    draft.selectedOptions = []
    draft.customText = ''
    draft.adoptedRecommendation = false
  }
  clearInvalid(questionId)
}

function adoptRecommendation(questionId: string) {
  const question = questionById.value.get(questionId)
  if (!question?.recommendation) return
  const draft = ensureAnswer(questionId)
  draft.skipped = false
  draft.skipReason = undefined
  draft.adoptedRecommendation = true
  draft.selectedOptions = [...new Set([...draft.selectedOptions, question.recommendation])]
  clearInvalid(questionId)
}
</script>

<template>
  <n-modal
    v-model:show="visible"
    preset="card"
    :title="goal ? 'AI 再梳理' : 'AI 拆解'"
    style="max-width: 720px"
  >
    <div class="wizard-body">
      <n-alert v-if="goal" type="info" :bordered="false">
        基于目标「{{ goal.title }}」的现有 {{ existing?.milestones.length ?? 0 }} 个里程碑继续分析。现有内容与进度不会被覆盖。本轮对话会优先检查新方向与现有进度的冲突。
      </n-alert>
      <n-alert v-if="noKey" type="warning" :bordered="false">
        还没有配置 AI 接口。请到「设置」里填写 Base URL、模型和 API Key，再回来使用。
      </n-alert>
      <n-alert v-if="error" type="error" :bordered="false" class="wizard-error">{{ error }}</n-alert>

      <template v-if="step === 'input'">
        <section class="mode-section">
          <p class="wizard-hint">先选一种对话方式，选中后再开始。</p>
          <div class="mode-grid">
            <div
              v-for="card in MODE_CARDS"
              :key="card.key"
              class="mode-card"
              :class="{ 'is-selected': mode === card.key }"
            >
              <div class="mode-card-head">
                <span class="mode-card-title">{{ card.title }}</span>
                <n-tag size="tiny" :bordered="false">{{ card.subtitle }}</n-tag>
              </div>
              <p class="mode-card-fit">适合：{{ card.fit }}</p>
              <p class="mode-card-label">优点</p>
              <ul class="mode-card-list">
                <li v-for="item in card.pros" :key="item">{{ item }}</li>
              </ul>
              <p class="mode-card-label">缺点</p>
              <ul class="mode-card-list mode-card-cons">
                <li v-for="item in card.cons" :key="item">{{ item }}</li>
              </ul>
              <p v-if="goal" class="mode-card-goal">{{ card.goalNote }}</p>
              <n-button
                size="small"
                class="mode-card-button"
                :type="mode === card.key ? 'primary' : 'default'"
                :disabled="busy"
                @click="chooseMode(card.key)"
              >
                选它开始
              </n-button>
            </div>
          </div>
        </section>

        <section class="seed-section">
          <p class="wizard-hint">写下你的想法或调整方向</p>
          <n-input
            v-model:value="ideaText"
            type="textarea"
            :placeholder="goal
              ? '例如：我发现选题库一直没用起来，想把重点转到发布后的复盘…'
              : '例如：想把公众号稳定更新起来，但经常写完没人看，也不知道选题从哪来…'"
            :autosize="{ minRows: 6, maxRows: 12 }"
            :disabled="busy"
          />
        </section>
      </template>

      <template v-else-if="step === 'dialogue' || step === 'converged'">
        <div class="dialogue-top">
          <n-tag :bordered="false" type="info" size="small">{{ modeLabel }}</n-tag>
          <span class="dialogue-round">第 {{ session?.round ?? 0 }} 轮（提问轮数没有上限）</span>
          <span class="dialogue-actions">
            <n-popconfirm @positive-click="restartDialogue">
              <template #trigger>
                <n-button size="tiny" quaternary :disabled="busy">重新开始</n-button>
              </template>
              重新开始会清空当前对话记录，保留想法原文，需要重新选择模式。
            </n-popconfirm>
            <n-popconfirm @positive-click="backToInput">
              <template #trigger>
                <n-button size="tiny" quaternary :disabled="busy">返回上一步</n-button>
              </template>
              返回上一步会离开当前对话，再次开始时从新对话开始。
            </n-popconfirm>
          </span>
        </div>

        <div class="capture-block">
          <button type="button" class="capture-toggle" @click="showCapture = !showCapture">
            {{ showCapture ? '收起关键点' : '展开关键点' }}（{{ captureTotal }} 条）
          </button>
          <div v-if="showCapture" class="capture-panel">
            <div v-for="section in captureSections" :key="section.key" class="capture-section">
              <p class="capture-label">{{ section.label }}（{{ section.items.length }}）</p>
              <ul v-if="section.items.length" class="capture-list">
                <li v-for="(item, index) in section.items" :key="`${section.key}-${index}`">{{ item }}</li>
              </ul>
              <p v-else class="capture-empty">暂无</p>
            </div>
          </div>
        </div>

        <div class="transcript">
          <div
            v-for="(turn, turnIndex) in transcriptTurns"
            :key="turn.id"
            class="bubble"
            :class="turn.speaker === 'assistant' ? 'bubble-assistant' : 'bubble-user'"
          >
            <p class="bubble-text">{{ turn.text }}</p>
            <template v-if="turn.speaker === 'assistant' && isAnsweredTurn(turnIndex) && turn.questions?.length">
              <div v-for="(question, index) in turn.questions" :key="question.id" class="bubble-question">
                <p class="bubble-question-text">{{ index + 1 }}. {{ question.text }}</p>
                <p v-if="question.why" class="bubble-question-why">为什么问：{{ question.why }}</p>
                <div class="bubble-options">
                  <n-tag
                    v-for="option in question.options"
                    :key="option"
                    size="tiny"
                    :bordered="false"
                    :type="option === question.recommendation ? 'success' : 'default'"
                  >
                    {{ option }}
                  </n-tag>
                </div>
                <p v-if="question.recommendation" class="bubble-recommendation">
                  AI 建议：{{ question.recommendation }}
                </p>
              </div>
            </template>
          </div>
          <p v-if="!transcriptTurns.length" class="wizard-hint">还没有对话记录。</p>
        </div>

        <template v-if="step === 'dialogue'">
          <p v-if="busy" class="wizard-busy">{{ busyLabel }}</p>
          <template v-else-if="currentQuestions.length">
            <div class="batch-head">
              <span class="batch-title">
                第 {{ session?.round ?? 0 }} 轮反问（共 {{ currentQuestions.length }} 题）
              </span>
              <span class="batch-hint">
                每题至少点选一个快捷选项或填写自定义补充，也可以跳过或选不知道。
              </span>
            </div>

            <div
              v-for="(question, index) in currentQuestions"
              :key="question.id"
              class="q-card"
              :class="{ 'is-invalid': invalidQuestionIds.includes(question.id) }"
            >
              <div class="q-head">
                <span class="q-index">{{ index + 1 }}</span>
                <span class="q-text">{{ question.text }}</span>
              </div>
              <p v-if="question.why" class="q-why">为什么问：{{ question.why }}</p>
              <p v-if="question.recommendation" class="q-recommendation">
                AI 建议：{{ question.recommendation }}
              </p>

              <div class="q-block">
                <p class="q-block-title">快捷选项（可多选；也可以一个都不选）</p>
                <div class="q-options">
                  <label
                    v-for="option in question.options"
                    :key="option"
                    class="q-option"
                    :class="{ 'is-recommended': option === question.recommendation }"
                  >
                    <n-checkbox
                      :checked="isSelected(question.id, option)"
                      :disabled="busy || isSkipped(question.id)"
                      @update:checked="(checked: boolean) => toggleOption(question.id, option, checked)"
                    />
                    <span class="q-option-text">{{ option }}</span>
                    <n-tag
                      v-if="option === question.recommendation"
                      size="tiny"
                      type="success"
                      :bordered="false"
                    >
                      AI 建议
                    </n-tag>
                  </label>
                </div>
              </div>

              <div class="q-block">
                <p class="q-block-title">自定义补充（可不填）</p>
                <n-input
                  type="textarea"
                  size="small"
                  :value="customTextOf(question.id)"
                  :autosize="{ minRows: 2, maxRows: 4 }"
                  placeholder="可以完全自己写，也可以在上面选项之外补充"
                  :disabled="busy || isSkipped(question.id)"
                  @update:value="(value: string) => setCustomText(question.id, value)"
                />
              </div>

              <div class="q-block q-block-skip">
                <p class="q-block-title">跳过 / 不知道</p>
                <div class="q-skip-actions">
                  <n-button
                    size="tiny"
                    :type="skipReasonOf(question.id) === 'skipped' ? 'primary' : 'default'"
                    :disabled="busy"
                    @click="toggleSkip(question.id, 'skipped')"
                  >
                    跳过本题
                  </n-button>
                  <n-button
                    size="tiny"
                    :type="skipReasonOf(question.id) === 'unknown' ? 'primary' : 'default'"
                    :disabled="busy"
                    @click="toggleSkip(question.id, 'unknown')"
                  >
                    不知道
                  </n-button>
                  <n-button
                    v-if="mode === 'grill' && question.recommendation"
                    size="tiny"
                    :type="isAdopting(question.id) ? 'success' : 'default'"
                    :disabled="busy"
                    @click="adoptRecommendation(question.id)"
                  >
                    采用建议
                  </n-button>
                </div>
                <p v-if="skipReasonOf(question.id) === 'skipped'" class="q-status">
                  本题已跳过，将写入假设
                </p>
                <p v-else-if="skipReasonOf(question.id) === 'unknown'" class="q-status">
                  本题选了不知道，将写入假设
                </p>
              </div>

              <p v-if="invalidQuestionIds.includes(question.id)" class="q-invalid-hint">
                这题还没有作答。
              </p>
            </div>

            <div class="batch-actions">
              <n-button type="primary" :disabled="busy" @click="submitBatch">
                提交本轮全部回答
              </n-button>
            </div>
          </template>
          <template v-else>
            <p class="wizard-hint">这一批反问还没有生成。</p>
            <div class="batch-actions">
              <n-button type="primary" :disabled="busy || noKey" @click="requestNextBatch">
                生成反问
              </n-button>
            </div>
          </template>
        </template>

        <template v-else>
          <div class="decision-panel">
            <p class="decision-title">本轮已记录，下一步由你决定</p>
            <p class="decision-desc">
              选择继续深化，AI 才会提出下一批反问。选择结束并出包，才会生成拆解包。
            </p>
            <div class="decision-actions">
              <n-button :disabled="busy" :loading="busy && !generating" @click="continueDeepening">
                继续深化
              </n-button>
              <n-tooltip :disabled="roundEnough" trigger="hover">
                <template #trigger>
                  <span class="tooltip-wrap">
                    <n-button
                      type="primary"
                      :disabled="!roundEnough || busy"
                      :loading="generating"
                      @click="endDialogue"
                    >
                      结束并出包
                    </n-button>
                  </span>
                </template>
                至少完成 3 轮问答，AI 才能形成稳定拆解
              </n-tooltip>
            </div>
            <p v-if="!roundEnough" class="decision-hint">
              至少完成 3 轮问答，AI 才能形成稳定拆解。当前第 {{ session?.round ?? 0 }} 轮。
            </p>
          </div>
        </template>
      </template>

      <template v-else-if="step === 'preview' && plan">
        <n-alert v-if="previous" type="warning" :bordered="false">
          该包已于 {{ new Date(previous.importedAt).toLocaleString('zh-CN') }} 导入过。
          {{ force ? '再次确认将更新内容字段，不会覆盖本地状态。' : '如仍要导入，请再点一次确认。' }}
        </n-alert>
        <PackPreview :plan="plan" />
      </template>

      <p v-if="busy && busyLabel && step !== 'dialogue'" class="wizard-busy">{{ busyLabel }}</p>
    </div>

    <template #footer>
      <div class="wizard-footer">
        <n-button @click="handleClose">{{ canCancel ? '取消请求' : '关闭' }}</n-button>

        <template v-if="step === 'input'">
          <n-button type="primary" :loading="busy" :disabled="!canStart" @click="startDialogue">
            开始对话
          </n-button>
        </template>

        <template v-else-if="step === 'preview' && plan">
          <n-button @click="backToDecision">返回对话</n-button>
          <n-button type="primary" :loading="busy" :disabled="busy" @click="confirmImport">
            {{ previous && !force ? '仍然导入' : '确认导入' }}
          </n-button>
        </template>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.wizard-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
}

.wizard-hint {
  color: var(--app-muted);
  font-size: var(--text-sm);
}

.wizard-error {
  white-space: pre-wrap;
}

.wizard-busy {
  color: var(--app-accent);
  font-size: var(--text-sm);
}

.wizard-footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-2);
}

/* ===== 输入态 ===== */
.mode-section,
.seed-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}

.mode-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: var(--space-3);
}

.mode-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--app-border);
  border-radius: var(--radius-md);
  background: var(--app-bg-soft);
  min-width: 0;
  transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
}

.mode-card.is-selected {
  border-color: var(--app-accent-border);
  background: var(--app-accent-surface);
}

.mode-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.mode-card-title {
  font-size: var(--text-md);
  font-weight: 600;
}

.mode-card-fit {
  color: var(--app-text-secondary);
  font-size: var(--text-sm);
}

.mode-card-label {
  color: var(--app-muted);
  font-size: var(--text-xs);
  font-weight: 600;
}

.mode-card-list {
  margin: 0;
  padding-left: 18px;
  color: var(--app-text-secondary);
  font-size: var(--text-xs);
  line-height: 1.6;
}

.mode-card-cons {
  color: var(--app-warning);
}

.mode-card-goal {
  color: var(--app-muted);
  font-size: var(--text-xs);
  line-height: 1.5;
}

.mode-card-button {
  align-self: flex-start;
  margin-top: auto;
}

/* ===== 对话态 ===== */
.dialogue-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.dialogue-round {
  color: var(--app-muted);
  font-size: var(--text-xs);
}

.dialogue-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin-left: auto;
}

.capture-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.capture-toggle {
  align-self: flex-start;
  border: none;
  background: none;
  padding: 0;
  color: var(--app-accent);
  font-size: var(--text-xs);
  cursor: pointer;
}

.capture-panel {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--app-border-soft);
  border-radius: var(--radius-md);
  background: var(--app-chip-bg);
}

.capture-section {
  min-width: 0;
}

.capture-label {
  color: var(--app-muted);
  font-size: var(--text-xs);
  font-weight: 600;
}

.capture-list {
  margin: var(--space-1) 0 0;
  padding-left: 16px;
  color: var(--app-text-secondary);
  font-size: var(--text-xs);
  line-height: 1.6;
  word-break: break-word;
}

.capture-empty {
  color: var(--app-faint);
  font-size: var(--text-xs);
}

.transcript {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  max-height: 40vh;
  overflow-y: auto;
  overflow-x: hidden;
  padding-right: var(--space-1);
}

.bubble {
  max-width: 100%;
  min-width: 0;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  line-height: 1.6;
  word-break: break-word;
}

.bubble-assistant {
  background: var(--app-chip-bg);
  border: 1px solid var(--app-border-soft);
}

.bubble-user {
  background: var(--app-accent-tint);
  border: 1px solid var(--app-accent-border);
  color: var(--app-text-secondary);
}

.bubble-text {
  white-space: pre-wrap;
}

.bubble-question {
  margin-top: var(--space-2);
  padding-top: var(--space-2);
  border-top: 1px dashed var(--app-border);
}

.bubble-question-text {
  font-size: var(--text-sm);
  font-weight: 600;
}

.bubble-question-why {
  color: var(--app-muted);
  font-size: var(--text-xs);
}

.bubble-options {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin-top: var(--space-1);
}

.bubble-recommendation {
  margin-top: var(--space-1);
  color: var(--app-success);
  font-size: var(--text-xs);
}

.batch-head {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.batch-title {
  font-size: var(--text-sm);
  font-weight: 600;
}

.batch-hint {
  color: var(--app-muted);
  font-size: var(--text-xs);
}

.batch-actions {
  display: flex;
  justify-content: flex-end;
}

/* ===== 问题卡片 ===== */
.q-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--app-border);
  border-radius: var(--radius-md);
  min-width: 0;
}

.q-card.is-invalid {
  border-color: var(--app-danger);
  background: var(--app-danger-soft);
}

.q-head {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  min-width: 0;
}

.q-index {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  border-radius: var(--radius-full);
  background: var(--app-accent-soft);
  color: var(--app-accent);
  font-size: var(--text-xs);
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
}

.q-text {
  font-size: var(--text-sm);
  font-weight: 600;
  word-break: break-word;
}

.q-why {
  color: var(--app-muted);
  font-size: var(--text-xs);
  word-break: break-word;
}

.q-recommendation {
  color: var(--app-success);
  font-size: var(--text-xs);
  word-break: break-word;
}

.q-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2);
  border: 1px solid var(--app-border-soft);
  border-radius: var(--radius-sm);
  background: var(--app-bg-soft);
  min-width: 0;
}

.q-block-title {
  color: var(--app-muted);
  font-size: var(--text-xs);
  font-weight: 600;
}

.q-options {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}

.q-option {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding: 4px 8px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  max-width: 100%;
  min-width: 0;
  cursor: pointer;
}

.q-option.is-recommended {
  border-color: var(--app-success);
  background: var(--app-success-soft);
}

.q-option-text {
  word-break: break-word;
}

.q-skip-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}

.q-status {
  color: var(--app-warning);
  font-size: var(--text-xs);
}

.q-invalid-hint {
  color: var(--app-danger);
  font-size: var(--text-xs);
}

/* ===== 决策点 ===== */
.decision-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4);
  border: 1px solid var(--app-accent-border);
  border-radius: var(--radius-md);
  background: var(--app-accent-surface);
}

.decision-title {
  font-size: var(--text-md);
  font-weight: 600;
}

.decision-desc {
  color: var(--app-text-secondary);
  font-size: var(--text-sm);
  line-height: 1.6;
}

.decision-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.decision-hint {
  color: var(--app-muted);
  font-size: var(--text-xs);
}

.tooltip-wrap {
  display: inline-flex;
}

@media (max-width: 720px) {
  .transcript {
    max-height: 32vh;
  }

  .dialogue-actions {
    margin-left: 0;
  }

  .decision-actions {
    flex-direction: column;
    align-items: stretch;
  }

  .tooltip-wrap {
    display: block;
  }
}
</style>
