/**
 * emotional-memory — SQLite-backed long-term memory with emotional weighting.
 *
 * A Cordis Host plugin: `apply(ctx, config)` opens the database, registers the
 * three model-facing tools (`store_memory`, `recall_memories`, `rate_memory`),
 * and registers the `/emotional-memory` slash command that enables the plugin
 * for one session.
 *
 * Per-session opt-in (extra requirement): every session is OFF by default. The
 * tools are registered with the Host's step-time activation condition
 * (`when`), and that condition consults `session_flags`; `/emotional-memory on`
 * flips the row for the calling session only. Nothing is enabled globally.
 *
 * Formula comments name the specification section they implement.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/* ───────────────────────── host.ts ───────────────────────── */

/**
 * Minimal structural types for the Host extension points this plugin uses.
 *
 * The plugin intentionally imports no `@deepseek-ai/*` runtime package: a
 * profile-installed bundle resolves bare specifiers from the profile scope,
 * while DSH's own packages resolve from the installation. Declaring only the
 * small shapes we touch keeps the bundle self-contained and version-tolerant.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** The enforced JSON Schema subset DSH accepts for tool output (see dsh-tools). */
export interface JsonSchemaNode {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  oneOf?: JsonSchemaNode[]
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  additionalProperties?: boolean
  items?: JsonSchemaNode
  enum?: (string | number | boolean | null)[]
  const?: string | number | boolean | null
  description?: string
  title?: string
  default?: JsonValue
  examples?: JsonValue
}

export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface LoggerMethod {
  (...args: unknown[]): void
}

export interface Logger {
  readonly info: LoggerMethod
  readonly warn: LoggerMethod
  readonly error: LoggerMethod
  readonly debug: LoggerMethod
}

/** One prompt section definition accepted by the Host system prompt registry. */
export interface PromptSectionLike {
  readonly name: string
  readonly order: number
  readonly text: string | ((context?: unknown) => string)
}

/** The Host system prompt registry as seen from a per-agent scope. */
export interface SystemPromptLike {
  section(section: PromptSectionLike): () => void
  getSectionOrder?(name: string): number
}

/** A Cordis fiber handed back by an injected child context. */
export interface FiberLike {
  dispose(): void | Promise<void>
}

export interface AgentLike {
  readonly id: string
  /** Per-agent Cordis context; registrations here die with the agent. */
  readonly ctx: {
    inject(deps: readonly string[], callback: (scope: ContextLike) => void): FiberLike
  }
}

/** The Host agent registry used to install per-session prompt sections. */
export interface AgentsServiceLike {
  list(): readonly AgentLike[]
  get(id: string): AgentLike | undefined
}

/** Per-step context handed to a tool activation condition. */
export interface ToolActivationContext {
  readonly agent: AgentLike
}

/** Execution context handed to a tool body. */
export interface ToolRunContext {
  readonly agent?: AgentLike
  readonly signal?: AbortSignal
}

/** Generic call card understood by the Host chat presentation. */
export interface GenericCallView {
  card: 'generic'
  title: string
  kind: 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'other'
  rawInput?: unknown
}

export interface ToolOutputDefinition {
  readonly schema: JsonSchemaNode
  render(args: unknown, value: JsonValue): TextBlock[]
}

export interface ToolDefinitionLike {
  name: string
  description: string
  /** Complete object-rooted JSON Schema for the arguments. */
  parameters: JsonSchemaNode
  output: ToolOutputDefinition
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  presentCall?(args: unknown): GenericCallView | undefined
}

export interface ToolRegistrationOptions {
  when?: (context: ToolActivationContext) => boolean | Promise<boolean>
}

export interface CommandsServiceLike {
  register(definition: {
    name: string
    description: string
    input?: { hint: string }
    handler: (invocation: { readonly rawInput: string; readonly agent: AgentLike }) => CommandResult
  }): () => void
}

export type CommandResult =
  | { readonly kind: 'success'; readonly text: string }
  | { readonly kind: 'error'; readonly text: string }

/** The subset of a Cordis context this plugin relies on. */
export interface ContextLike {
  readonly logger: Logger & ((name?: string) => Logger)
  readonly tools: {
    register(definition: ToolDefinitionLike, options?: ToolRegistrationOptions): () => void
  }
  readonly commands?: CommandsServiceLike
  readonly agents?: AgentsServiceLike
  readonly systemPrompt?: SystemPromptLike
  effect(callback: () => (() => void) | void, label?: string): unknown
  inject(deps: readonly string[], callback: (scope: ContextLike) => void): unknown
  on(event: string, listener: (...args: any[]) => unknown): () => void
}

/* ───────────────────────── config.ts ───────────────────────── */

/**
 * Plugin configuration: the tunable constants from the specification, plus the
 * database location.
 *
 * These defaults are the first-version values from the spec's "配置项" section.
 * A profile override lives in the bundle row's `config` in `cordis.patch.yml`;
 * every value is validated at activation so a typo fails loudly instead of
 * silently changing ranking.
 */

/** Self-introduction style used by companion mode. */
export type IntroStyle = 'polite' | 'warm' | 'concise' | 'playful' | 'custom'
/** Whether companion mode invites the user to give a name. */
export type AskUserName = 'optional' | 'never'

/** Raw row configuration; every key is optional and unknown keys are ignored. */
export interface EmotionalMemoryConfig {
  /** SQLite file. Absolute, or relative to the plugin data directory. */
  db_path?: string
  /** Recency decay constant in days (spec: `time_constant_days`, default 30). */
  time_constant_days?: number
  /** Weight applied to effective importance inside softmax (spec: `w`, default 1.0). */
  w?: number
  /** Softplus sharpness (spec: `beta`, default 3.0). */
  beta?: number
  /** `top_k` used when the caller omits it (spec: `top_k_default`, default 5). */
  top_k_default?: number
  /** Lower clamp for importance and the effImp floor (spec: `importance_floor`, default 0.05). */
  importance_floor?: number
  /** Upper clamp for importance (spec: `importance_ceiling`, default 1.0). */
  importance_ceiling?: number
  /** Pull back toward `importance_initial` per feedback (spec: `regression_strength`, default 0.01). */
  regression_strength?: number
  /** Magnitude of a same-sign feedback step (spec: `feedback_delta`, default 0.05). */
  feedback_delta?: number
  /** Base probability of one active intrusion per intrude recall (spec: `intrude_base_prob`, default 0.2). */
  intrude_base_prob?: number
  /** Per-memory active-sampling cooldown (spec: `intrude_cooldown_hours`, default 24). */
  intrude_cooldown_hours?: number
  /** Maximum new memories one assistant turn may write (default 3). */
  max_stores_per_turn?: number
  /** Reject a memory whose content is already present (default true). */
  trivial_filter?: boolean
  /** Minimum normalized characters for a memory (default 4). */
  min_memory_chars?: number
  /** Reject a memory nearly identical to an existing one (default true). */
  near_duplicate?: boolean
  /** Near-duplicate similarity threshold in [0.5, 1] (default 0.85). */
  near_duplicate_threshold?: number
  /** Assistant name used by the companion introduction (default "大肥鱼"). */
  assistant_name?: string
  /** Companion introduction style (default "polite"). */
  intro_style?: IntroStyle
  /** Custom introduction text, used when intro_style is "custom". */
  intro_text?: string
  /** Whether the introduction invites the user to give a name (default "optional"). */
  ask_user_name?: AskUserName
  /** Whether the user may give the assistant its own name (default true). */
  allow_assistant_rename?: boolean
}

/** Fully materialized, validated configuration. */
export interface ResolvedConfig {
  readonly dbPath: string
  readonly timeConstantDays: number
  readonly w: number
  readonly beta: number
  readonly topKDefault: number
  readonly importanceFloor: number
  readonly importanceCeiling: number
  readonly regressionStrength: number
  readonly feedbackDelta: number
  readonly intrudeBaseProb: number
  readonly intrudeCooldownHours: number
  readonly maxStoresPerTurn: number
  readonly trivialFilter: boolean
  readonly minMemoryChars: number
  readonly nearDuplicate: boolean
  readonly nearDuplicateThreshold: number
  readonly assistantName: string
  readonly introStyle: IntroStyle
  readonly introText: string
  readonly askUserName: AskUserName
  readonly allowAssistantRename: boolean
}

const DEFAULT_INTRO = '你好，我是大肥鱼。初次见面，很高兴认识你。这是我们第一次聊天，我还不知道该怎么称呼你，如果愿意的话，想聊点什么都可以~'

const DEFAULTS = {
  timeConstantDays: 30,
  w: 1,
  beta: 3,
  topKDefault: 5,
  importanceFloor: 0.05,
  importanceCeiling: 1,
  regressionStrength: 0.01,
  feedbackDelta: 0.05,
  intrudeBaseProb: 0.2,
  intrudeCooldownHours: 24,
  maxStoresPerTurn: 3,
  trivialFilter: true,
  minMemoryChars: 4,
  nearDuplicate: true,
  nearDuplicateThreshold: 0.85,
  assistantName: '大肥鱼',
  introStyle: 'custom' as IntroStyle,
  introText: DEFAULT_INTRO,
  askUserName: 'optional' as AskUserName,
  allowAssistantRename: true,
} as const

/** Directory that holds this plugin's data, under the DSH home. */
export function defaultDataDirectory(): string {
  const home = process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
  return join(home, 'emotional-memory')
}

function fail(message: string): never {
  throw new TypeError(`emotional-memory config: ${message}`)
}

function readNumber(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  options: { min?: number; max?: number; exclusiveMin?: boolean; integer?: boolean } = {},
): number {
  const value = raw[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${key} must be a finite number`)
  if (options.integer === true && !Number.isSafeInteger(value)) fail(`${key} must be an integer`)
  if (options.min !== undefined) {
    if (options.exclusiveMin === true ? value <= options.min : value < options.min) {
      fail(`${key} must be ${options.exclusiveMin === true ? 'greater than' : 'at least'} ${options.min}`)
    }
  }
  if (options.max !== undefined && value > options.max) fail(`${key} must be at most ${options.max}`)
  return value
}

function readDbPath(raw: Record<string, unknown>): string {
  const value = raw['db_path']
  const fallback = join(defaultDataDirectory(), 'emotional-memory.db')
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string' || value.trim() === '') fail('db_path must be a non-empty string')
  return isAbsolute(value) ? value : resolve(defaultDataDirectory(), value)
}

function readEnum<T extends string>(
  raw: Record<string, unknown>,
  key: string,
  fallback: T,
  allowed: readonly T[],
): T {
  const value = raw[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${key} must be one of ${allowed.map(entry => JSON.stringify(entry)).join(', ')}`)
  }
  return value as T
}

function readBoolean(raw: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = raw[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') fail(`${key} must be a boolean`)
  return value
}

function readOptionalText(raw: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  const value = raw[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') fail(`${key} must be a string`)
  const text = value.trim()
  if (text === '') return undefined
  if (text.length > maxLength) fail(`${key} must be at most ${maxLength} characters`)
  return text
}

function readAssistantName(raw: Record<string, unknown>): string {
  const value = raw['assistant_name']
  if (value === undefined || value === null) return DEFAULTS.assistantName
  if (typeof value !== 'string') fail('assistant_name must be a string')
  const name = value.trim()
  if (name === '') fail('assistant_name must not be empty')
  if (name.length > 24) fail('assistant_name must be at most 24 characters')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) fail('assistant_name must not contain control characters')
  return name
}

/**
 * Validate raw configuration, applying spec defaults.
 *
 * Unknown keys are ignored (they are often left by a different plugin version),
 * but every known key is range-checked.
 */
export function resolveConfig(raw: unknown): ResolvedConfig {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('configuration must be an object')
  const row = raw as Record<string, unknown>

  const importanceFloor = readNumber(row, 'importance_floor', DEFAULTS.importanceFloor, { min: 0, max: 1 })
  const importanceCeiling = readNumber(row, 'importance_ceiling', DEFAULTS.importanceCeiling, { min: 0, max: 1 })
  if (!(importanceFloor < importanceCeiling)) fail('importance_floor must be lower than importance_ceiling')

  const introStyle = readEnum(row, 'intro_style', DEFAULTS.introStyle, ['polite', 'warm', 'concise', 'playful', 'custom'])
  const introText = readOptionalText(row, 'intro_text', 4000) ?? DEFAULTS.introText

  return {
    dbPath: readDbPath(row),
    timeConstantDays: readNumber(row, 'time_constant_days', DEFAULTS.timeConstantDays, { min: 0, exclusiveMin: true }),
    w: readNumber(row, 'w', DEFAULTS.w, { min: 0 }),
    beta: readNumber(row, 'beta', DEFAULTS.beta, { min: 0, exclusiveMin: true }),
    topKDefault: readNumber(row, 'top_k_default', DEFAULTS.topKDefault, { min: 1, max: 100, integer: true }),
    importanceFloor,
    importanceCeiling,
    regressionStrength: readNumber(row, 'regression_strength', DEFAULTS.regressionStrength, { min: 0, max: 1 }),
    feedbackDelta: readNumber(row, 'feedback_delta', DEFAULTS.feedbackDelta, { min: 0, max: 1 }),
    intrudeBaseProb: readNumber(row, 'intrude_base_prob', DEFAULTS.intrudeBaseProb, { min: 0, max: 1 }),
    intrudeCooldownHours: readNumber(row, 'intrude_cooldown_hours', DEFAULTS.intrudeCooldownHours, { min: 0 }),
    maxStoresPerTurn: readNumber(row, 'max_stores_per_turn', DEFAULTS.maxStoresPerTurn, { min: 1, max: 20, integer: true }),
    trivialFilter: readBoolean(row, 'trivial_filter', DEFAULTS.trivialFilter),
    minMemoryChars: readNumber(row, 'min_memory_chars', DEFAULTS.minMemoryChars, { min: 1, max: 50, integer: true }),
    nearDuplicate: readBoolean(row, 'near_duplicate', DEFAULTS.nearDuplicate),
    nearDuplicateThreshold: readNumber(row, 'near_duplicate_threshold', DEFAULTS.nearDuplicateThreshold, { min: 0.5, max: 1 }),
    assistantName: readAssistantName(row),
    introStyle,
    introText,
    askUserName: readEnum(row, 'ask_user_name', DEFAULTS.askUserName, ['optional', 'never']),
    allowAssistantRename: readBoolean(row, 'allow_assistant_rename', DEFAULTS.allowAssistantRename),
  }
}

/* ───────────────────────── hash.ts ───────────────────────── */

/** Content integrity helper: SHA-256 over the exact stored UTF-8 text. */

/**
 * Hash one memory body.
 *
 * Spec §完整性校验: store the SHA-256 of `content` at write time and compare it
 * on every recall; a mismatch means the row was altered outside the plugin and
 * must not be injected into model context.
 */
export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/* ───────────────────── storage decision helpers (P1) ───────────────────── */

/** Exact normalized forms that carry no lasting personal information. */
const TRIVIAL_MEMORY_TEXTS = new Set([
  '你好', '您好', '你好呀', '您好呀', '嗨', '哈喽', 'hello', 'hi', 'hey',
  '在吗', '在不在', '早上好', '早安', '中午好', '下午好', '晚上好', '晚安',
  '谢谢', '谢谢你', '谢谢啦', '感谢', '非常感谢', 'thanks', 'thankyou', 'thx',
  '好的', '好', '嗯', '哦', '噢', '哈哈', '哈哈哈', '拜拜', '再见', '早',
])

/** Normalize memory text for duplicate comparison: letters, digits, and CJK only. */
export function normalizeMemoryText(content: string): string {
  return content.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

function charBigrams(text: string): Set<string> {
  const chars = [...text]
  const grams = new Set<string>()
  if (chars.length < 2) {
    if (chars.length === 1) grams.add(chars[0] as string)
    return grams
  }
  for (let index = 0; index <= chars.length - 2; index += 1) {
    grams.add(`${chars[index]}${chars[index + 1]}`)
  }
  return grams
}

/**
 * P1 near-duplicate score in [0, 1].
 *
 * Uses character bigrams (works for Chinese and English without tokenization)
 * and takes the larger of Jaccard similarity and how much of the NEW content is
 * already covered by the existing memory. The asymmetric containment means a
 * shorter new memory that adds nothing is rejected, while a longer new memory
 * that extends an existing one is kept.
 */
export function nearDuplicateScore(candidate: string, existing: string): number {
  const next = normalizeMemoryText(candidate)
  const previous = normalizeMemoryText(existing)
  if (next === '' || previous === '') return 0
  if (next === previous) return 1
  const nextGrams = charBigrams(next)
  const previousGrams = charBigrams(previous)
  let intersection = 0
  for (const gram of nextGrams) {
    if (previousGrams.has(gram)) intersection += 1
  }
  const union = nextGrams.size + previousGrams.size - intersection
  const jaccard = union === 0 ? 0 : intersection / union
  const containment = nextGrams.size === 0 ? 0 : intersection / nextGrams.size
  return Math.max(jaccard, containment)
}

/** P1 trivial-content filter; returns a reason, or undefined when worth storing. */
export function trivialMemoryReason(content: string, minChars: number): string | undefined {
  const normalized = normalizeMemoryText(content)
  const length = [...normalized].length
  if (length < minChars) return `content is shorter than ${minChars} characters`
  if (TRIVIAL_MEMORY_TEXTS.has(normalized)) return 'greeting, thanks, or acknowledgement'
  if (/^(哈|呵|嘿|嘻|h)+$/u.test(normalized)) return 'laughter only'
  const transient = /(现在|今天|今晚|明天).{0,8}(几点|几号|日期|星期几|周几|时间|天气)|weather|what\s*time|what'?s the date/iu
  if (transient.test(normalized) && !/(我|我们|咱们|咱|我的)/u.test(normalized) && length <= 16) {
    return 'transient time or weather question'
  }
  return undefined
}

/* ───────────────────────── retrieval.ts ───────────────────────── */

/**
 * Retrieval scoring formulas.
 *
 * All functions here are pure so the ranking can be unit-tested without the
 * Host, SQLite, or a model. Every formula carries the specification section it
 * implements.
 */

/** Retrieval channel selected by the caller. */
export type Channel = 'cue' | 'intrude'

/** Query-side emotional coordinates. */
export interface RetrievalQuery {
  readonly valence: number
  readonly arousal: number
}

/** Memory-side fields the ranking needs. */
export interface MemorySignal {
  readonly valence: number
  readonly arousal: number
  readonly importance: number
  readonly createdAt: number
}

/** Ranking constants from the plugin configuration. */
export interface RetrievalConfig {
  readonly timeConstantDays: number
  readonly w: number
  readonly beta: number
  readonly importanceFloor: number
}

/** One candidate's score plus the intermediate terms, useful for diagnostics. */
export interface ScoreBreakdown {
  readonly match: number
  readonly recency: number
  readonly effectiveImportance: number
  readonly softmax: number
  readonly suppression: number
  readonly gate: number
  readonly score: number
}

const MS_PER_DAY = 86_400_000

/** Clamp a number into `[0, 1]`. */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * Spec §检索公式 · 匹配度
 *
 * `match = 1 - (|val_q - val_m| + |aro_q - aro_m|) / 2`
 *
 * The formula is applied literally. Because valence spans 2 and arousal spans 1,
 * the raw value can fall to -0.5 for a maximally opposite memory; it is NOT
 * clamped, so an opposite memory keeps a negative contribution instead of being
 * tied with a neutral one.
 */
export function match(query: RetrievalQuery, memory: MemorySignal): number {
  return 1 - (Math.abs(query.valence - memory.valence) + Math.abs(query.arousal - memory.arousal)) / 2
}

/**
 * Spec §检索公式 · 近因
 *
 * `recency = exp(-t / 30)`, where `t` is the age in days and 30 is
 * `time_constant_days` (configurable). Future timestamps are treated as age 0.
 */
export function recency(createdAt: number, now: number, timeConstantDays: number): number {
  const ageDays = Math.max(0, now - createdAt) / MS_PER_DAY
  return Math.exp(-ageDays / timeConstantDays)
}

/**
 * Spec §检索公式 · 有效冲击力
 *
 * `effImp = max(importance, 0.05)`; the floor is `importance_floor`.
 */
export function effectiveImportance(importance: number, floor: number): number {
  return Math.max(importance, floor)
}

/**
 * Spec §检索公式 · 软最大
 *
 * `softmax_beta(a, b) = (1/beta) * ln(exp(beta*a) + exp(beta*b))`
 *
 * Implemented with the log-sum-exp shift so large `beta`/importance values
 * cannot overflow: factor out `exp(beta * max(a, b))`, then add the max back.
 * This is mathematically identical to the spec formula.
 */
export function softmaxBeta(a: number, b: number, beta: number): number {
  const max = Math.max(a, b)
  return max + Math.log(Math.exp(beta * (a - max)) + Math.exp(beta * (b - max))) / beta
}

/**
 * Spec §检索公式 · 门控
 *
 * `suppression = 0.5 * |val_q| * (val_q < 0 ? 1 : 0) + 0.5 * aiNegLoad`
 *
 * `aiNegLoad` is the shared negative-memory load of the recent five recall
 * rounds, computed by the caller from the rolling window.
 */
export function suppression(query: RetrievalQuery, aiNegLoad: number): number {
  const negativeQuery = query.valence < 0 ? 1 : 0
  return 0.5 * Math.abs(query.valence) * negativeQuery + 0.5 * clamp01(aiNegLoad)
}

/**
 * Spec §检索公式 · 门控
 *
 * `channel = "intrude"` receives hard suppression (`1 - suppression`);
 * `channel = "cue"` receives soft down-weighting (`1 - 0.3 * suppression`).
 */
export function gateForChannel(channel: Channel, value: number): number {
  return channel === 'intrude' ? clamp01(1 - value) : clamp01(1 - 0.3 * value)
}

/**
 * Spec §检索公式 · 主动侵入采样
 *
 * `P(intrude) = 0.2 * gate`, with `0.2` configurable via `intrude_base_prob`.
 */
export function intrusionProbability(baseProbability: number, gate: number): number {
  return clamp01(baseProbability * gate)
}

/**
 * Spec §检索公式
 *
 * `score = match * softmax_beta(recency, w * effImp) * gate`
 *
 * `aiNegLoad` is passed in so the caller computes it once per round from the
 * rolling window rather than per candidate.
 */
export function scoreCandidate(
  query: RetrievalQuery,
  memory: MemorySignal,
  config: RetrievalConfig,
  channel: Channel,
  aiNegLoad: number,
  now: number,
): ScoreBreakdown {
  const matchScore = match(query, memory)
  const recencyScore = recency(memory.createdAt, now, config.timeConstantDays)
  const effImp = effectiveImportance(memory.importance, config.importanceFloor)
  const softmax = softmaxBeta(recencyScore, config.w * effImp, config.beta)
  const suppressionScore = suppression(query, aiNegLoad)
  const gate = gateForChannel(channel, suppressionScore)
  return {
    match: matchScore,
    recency: recencyScore,
    effectiveImportance: effImp,
    softmax,
    suppression: suppressionScore,
    gate,
    score: matchScore * softmax * gate,
  }
}

/**
 * Spec §检索公式 · 主动侵入采样
 *
 * "采样池按 score 加权": pick one candidate with probability proportional to its
 * (non-negative) score. Non-positive scores carry no weight; if every candidate
 * in the pool has a non-positive score the choice falls back to uniform, so a
 * pool of disliked memories can still surface one.
 */
export function weightedPick<T>(pool: readonly { readonly value: T; readonly weight: number }[], random: () => number): T | undefined {
  if (pool.length === 0) return undefined
  let total = 0
  for (const item of pool) {
    if (Number.isFinite(item.weight) && item.weight > 0) total += item.weight
  }
  if (total <= 0) {
    const index = Math.min(pool.length - 1, Math.floor(random() * pool.length))
    return pool[index]?.value
  }
  let threshold = random() * total
  for (const item of pool) {
    if (!Number.isFinite(item.weight) || item.weight <= 0) continue
    threshold -= item.weight
    if (threshold <= 0) return item.value
  }
  return pool[pool.length - 1]?.value
}

/* ───────────────────────── feedback.ts ───────────────────────── */

/**
 * Feedback write-back formulas.
 *
 * Spec §反馈回写公式. The "uncomfortable but useful" cell (felt = -1,
 * useful = +1) is intentionally NOT punished; that is the core semantic of this
 * memory model and must not be simplified into a felt/useful product.
 */

/** One row of `feedback_stats`. */
export interface FeedbackStat {
  readonly felt: number
  readonly useful: number
  readonly count: number
}

/** The four sign combinations reported in the periodic diagnostic. */
export const FEEDBACK_QUADRANTS: readonly (readonly [number, number])[] = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
]

/**
 * Spec §反馈回写公式 · 第一步：算增量
 *
 * `delta = -0.05` when felt = -1 AND useful = -1;
 * `delta = +0.05` when felt = +1 AND useful = +1;
 * `delta = 0` for every other combination.
 *
 * In particular felt = -1 / useful = +1 stays at 0: an unpleasant memory that
 * was useful must not lose importance.
 */
export function feedbackDelta(felt: number, useful: number, magnitude: number): number {
  if (felt === -1 && useful === -1) return -magnitude
  if (felt === 1 && useful === 1) return magnitude
  return 0
}

/**
 * Spec §反馈回写公式 · 第二步：回归 + 第三步：clamp
 *
 * `importance_new = (importance_old + delta) * (1 - regression_strength)
 *  + importance_initial * regression_strength`
 * then `importance_new = clamp(importance_new, 0.05, 1.0)`.
 *
 * `regression_strength` defaults to 0.01, i.e. the spec's `* 0.99` / `* 0.01`
 * pair. The clamp bounds are configurable through `importance_floor` and
 * `importance_ceiling`.
 */
export function regressImportance(input: {
  readonly importance: number
  readonly importanceInitial: number
  readonly delta: number
  readonly regressionStrength: number
  readonly floor: number
  readonly ceiling: number
}): number {
  const anchored = (input.importance + input.delta) * (1 - input.regressionStrength)
    + input.importanceInitial * input.regressionStrength
  return Math.min(input.ceiling, Math.max(input.floor, anchored))
}

/** One quadrant's count and percentage of all feedback entries. */
export interface QuadrantShare {
  readonly felt: number
  readonly useful: number
  readonly count: number
  readonly share: number
}

/**
 * Spec §反馈回写公式 · 第四步
 *
 * Turn `feedback_stats` rows into the four-cell diagnostic (felt/useful sign
 * pairs only). `share` divides by all recorded feedback entries, including
 * zero-valued pairs that this list omits, so the four shares need not sum to 1.
 */
export function summarizeQuadrants(stats: readonly FeedbackStat[]): QuadrantShare[] {
  let total = 0
  for (const row of stats) total += row.count
  return FEEDBACK_QUADRANTS.map(([felt, useful]) => {
    const row = stats.find(entry => entry.felt === felt && entry.useful === useful)
    const count = row?.count ?? 0
    return { felt, useful, count, share: total === 0 ? 0 : count / total }
  })
}

/** Human reply-feedback state used as the acquired relationship prior A. */
export interface ApprovalState {
  readonly positive: number
  readonly negative: number
  readonly samples: number
  /** Beta(1,1) posterior mean before confidence shrinkage. */
  readonly raw: number
  /** Confidence-shrunk A actually used in the prompt (0.5 when unsampled). */
  readonly used: number
}

/**
 * Human-only relationship approval (后天好感度).
 *
 * A_raw = (p + 1) / (p + n + 2) is the Beta(1,1) posterior mean. Because clicks
 * are sparse, it is shrunk toward 0.5 by c = m / (m + 5); one click moves the
 * used value only slightly, ten consistent clicks move it substantially.
 */
export function approvalFromCounts(positive: number, negative: number, shrink = 5): ApprovalState {
  const p = Math.max(0, Math.trunc(positive))
  const n = Math.max(0, Math.trunc(negative))
  const samples = p + n
  const raw = (p + 1) / (samples + 2)
  const confidence = samples === 0 ? 0 : samples / (samples + shrink)
  const used = 0.5 + (raw - 0.5) * confidence
  return { positive: p, negative: n, samples, raw, used }
}

/* ───────────────────────── db.ts ───────────────────────── */

/**
 * SQLite persistence for emotional-memory.
 *
 * Driver: `node:sqlite` (`DatabaseSync`), the synchronous SQLite binding built
 * into the Node runtime that DSH itself uses for its session index. The spec
 * named better-sqlite3, but that native addon has no prebuilt binary for the
 * Electron ABI this Host runs on (Electron 44 / ABI 149), while `node:sqlite`
 * needs no build step. All SQL stays in this module, so swapping the driver
 * later is a one-file change; the exported `MemoryDatabase` API is driver
 * agnostic.
 *
 * Schema (spec §数据模型):
 *  - `memories` holds the memory row plus two plugin-owned bookkeeping columns:
 *    `recall_count` and `last_intruded_at` (the intrude-sampling cooldown).
 *  - `feedback_stats` is the lightweight felt/useful counter table.
 *  - `session_flags` backs the per-session opt-in (extra requirement).
 *  - `plugin_meta` keeps small plugin counters such as completed rate calls.
 */

/** A stored memory as the plugin sees it. */
export interface MemoryRecord {
  readonly id: string
  readonly content: string
  readonly contentHash: string
  readonly valence: number
  readonly arousal: number
  readonly importance: number
  readonly importanceInitial: number
  readonly createdAt: number
  readonly lastRecalledAt: number | null
  readonly recallCount: number
  readonly lastIntrudedAt: number | null
}

/** Input for one new memory row. */
export interface NewMemory {
  readonly id: string
  readonly content: string
  readonly contentHash: string
  readonly valence: number
  readonly arousal: number
  readonly importance: number
  readonly createdAt: number
}

/** Importance state needed by the feedback formula. */
export interface ImportanceState {
  readonly importance: number
  readonly importanceInitial: number
}

/** Aggregate memory statistics used by the diagnostic command. */
export interface MemorySummary {
  readonly count: number
  readonly averageImportance: number
}

/** One row of `feedback_stats` with normalized numeric fields. */
export interface FeedbackCount {
  readonly felt: number
  readonly useful: number
  readonly count: number
}

type RawRow = Record<string, unknown>

function asString(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '')
}

function asNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0)
}

function asNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : asNumber(value)
}

function toMemoryRecord(row: RawRow): MemoryRecord {
  return {
    id: asString(row['id']),
    content: asString(row['content']),
    contentHash: asString(row['content_hash']),
    valence: asNumber(row['valence']),
    arousal: asNumber(row['arousal']),
    importance: asNumber(row['importance']),
    importanceInitial: asNumber(row['importance_initial']),
    createdAt: asNumber(row['created_at']),
    lastRecalledAt: asNullableNumber(row['last_recalled_at']),
    recallCount: asNumber(row['recall_count']),
    lastIntrudedAt: asNullableNumber(row['last_intruded_at']),
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  valence REAL NOT NULL,
  arousal REAL NOT NULL,
  importance REAL NOT NULL,
  importance_initial REAL NOT NULL,
  created_at INTEGER NOT NULL,
  last_recalled_at INTEGER,
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_intruded_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance);
CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories(created_at);
CREATE INDEX IF NOT EXISTS idx_memories_content_hash ON memories(content_hash);

CREATE TABLE IF NOT EXISTS feedback_stats (
  felt INTEGER NOT NULL,
  useful INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (felt, useful)
);

CREATE TABLE IF NOT EXISTS session_flags (
  session_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Last recall round per session, so the Web rating button can write back the
-- same memory_ids the model just received.
CREATE TABLE IF NOT EXISTS last_recall (
  session_id TEXT PRIMARY KEY,
  memory_ids TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Source-separated feedback ledger: human ratings are authoritative; model
-- ratings are recorded for diagnostics but do not change memory importance.
CREATE TABLE IF NOT EXISTS feedback_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  source TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  felt INTEGER,
  useful INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_events_session ON feedback_events(session_id, source);

-- One human reply rating per assistant message (1 = helpful, -1 = not helpful).
CREATE TABLE IF NOT EXISTS reply_feedback (
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  helpful INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, message_id)
);
`

type PreparedStatement = ReturnType<DatabaseSync['prepare']>

/** Thin synchronous repository over one SQLite database file. */
export class MemoryDatabase {
  private readonly db: DatabaseSync
  private readonly selectAll: PreparedStatement
  private readonly selectByHash: PreparedStatement
  private readonly insertMemoryStatement: PreparedStatement
  private readonly selectImportance: PreparedStatement
  private readonly updateImportanceStatement: PreparedStatement
  private readonly markRecalledStatement: PreparedStatement
  private readonly markIntrudedStatement: PreparedStatement
  private readonly upsertFeedback: PreparedStatement
  private readonly selectFeedback: PreparedStatement
  private readonly upsertSession: PreparedStatement
  private readonly selectSession: PreparedStatement
  private readonly selectMeta: PreparedStatement
  private readonly upsertMeta: PreparedStatement
  private readonly memorySummaryStatement: PreparedStatement
  private readonly upsertLastRecall: PreparedStatement
  private readonly selectLastRecall: PreparedStatement
  private readonly deleteLastRecall: PreparedStatement
  private readonly insertFeedbackEvent: PreparedStatement
  private readonly selectFeedbackBySource: PreparedStatement
  private readonly selectFeedbackBySourceSession: PreparedStatement
  private readonly upsertReplyFeedback: PreparedStatement
  private readonly selectReplyFeedbackCounts: PreparedStatement

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(SCHEMA)

    this.selectAll = this.db.prepare(
      `SELECT id, content, content_hash, valence, arousal, importance, importance_initial,
              created_at, last_recalled_at, recall_count, last_intruded_at
       FROM memories`,
    )
    this.selectByHash = this.db.prepare(
      'SELECT id, content, content_hash FROM memories WHERE content_hash = ? LIMIT 1',
    )
    this.insertMemoryStatement = this.db.prepare(
      `INSERT INTO memories
         (id, content, content_hash, valence, arousal, importance, importance_initial,
          created_at, last_recalled_at, recall_count, last_intruded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`,
    )
    this.selectImportance = this.db.prepare(
      'SELECT importance, importance_initial FROM memories WHERE id = ?',
    )
    this.updateImportanceStatement = this.db.prepare(
      'UPDATE memories SET importance = ? WHERE id = ?',
    )
    this.markRecalledStatement = this.db.prepare(
      'UPDATE memories SET last_recalled_at = ?, recall_count = recall_count + 1 WHERE id = ?',
    )
    this.markIntrudedStatement = this.db.prepare(
      'UPDATE memories SET last_intruded_at = ? WHERE id = ?',
    )
    this.upsertFeedback = this.db.prepare(
      `INSERT INTO feedback_stats (felt, useful, count) VALUES (?, ?, 1)
       ON CONFLICT(felt, useful) DO UPDATE SET count = count + 1`,
    )
    this.selectFeedback = this.db.prepare(
      'SELECT felt, useful, count FROM feedback_stats ORDER BY felt, useful',
    )
    this.upsertSession = this.db.prepare(
      `INSERT INTO session_flags (session_id, enabled, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
    )
    this.selectSession = this.db.prepare('SELECT enabled FROM session_flags WHERE session_id = ?')
    this.selectMeta = this.db.prepare('SELECT value FROM plugin_meta WHERE key = ?')
    this.upsertMeta = this.db.prepare(
      'INSERT INTO plugin_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    this.memorySummaryStatement = this.db.prepare(
      'SELECT COUNT(*) AS count, AVG(importance) AS average FROM memories',
    )
    this.upsertLastRecall = this.db.prepare(
      `INSERT INTO last_recall (session_id, memory_ids, created_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET memory_ids = excluded.memory_ids, created_at = excluded.created_at`,
    )
    this.selectLastRecall = this.db.prepare(
      'SELECT memory_ids, created_at FROM last_recall WHERE session_id = ?',
    )
    this.deleteLastRecall = this.db.prepare('DELETE FROM last_recall WHERE session_id = ?')
    this.insertFeedbackEvent = this.db.prepare(
      `INSERT INTO feedback_events (id, session_id, source, target_kind, target_id, felt, useful, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.selectFeedbackBySource = this.db.prepare(
      `SELECT felt, useful, COUNT(*) AS count FROM feedback_events
       WHERE source = ? GROUP BY felt, useful ORDER BY felt, useful`,
    )
    this.selectFeedbackBySourceSession = this.db.prepare(
      `SELECT felt, useful, COUNT(*) AS count FROM feedback_events
       WHERE source = ? AND session_id = ? GROUP BY felt, useful ORDER BY felt, useful`,
    )
    this.upsertReplyFeedback = this.db.prepare(
      `INSERT INTO reply_feedback (session_id, message_id, helpful, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, message_id) DO UPDATE SET helpful = excluded.helpful, updated_at = excluded.updated_at`,
    )
    this.selectReplyFeedbackCounts = this.db.prepare(
      `SELECT
         SUM(CASE WHEN helpful = 1 THEN 1 ELSE 0 END) AS positive,
         SUM(CASE WHEN helpful = -1 THEN 1 ELSE 0 END) AS negative
       FROM reply_feedback WHERE session_id = ?`,
    )
  }

  /** All memories, read in full on every recall (spec: no scanning optimization). */
  allMemories(): MemoryRecord[] {
    const rows = this.selectAll.all() as RawRow[]
    return rows.map(toMemoryRecord)
  }

  /** Exact-content duplicate lookup by SHA-256 (P1 exact dedupe). */
  findByContentHash(contentHash: string): { readonly id: string; readonly content: string } | undefined {
    const row = this.selectByHash.get(contentHash) as RawRow | undefined
    if (row === undefined) return undefined
    return { id: asString(row['id']), content: asString(row['content']) }
  }

  /** Insert one memory. Spec §store_memory: recall_count starts at 0. */
  insertMemory(memory: NewMemory): void {
    this.insertMemoryStatement.run(
      memory.id,
      memory.content,
      memory.contentHash,
      memory.valence,
      memory.arousal,
      memory.importance,
      memory.importance,
      memory.createdAt,
    )
  }

  /** Read the current and initial importance for the feedback formula. */
  importanceOf(id: string): ImportanceState | undefined {
    const row = this.selectImportance.get(id) as RawRow | undefined
    if (row === undefined) return undefined
    return {
      importance: asNumber(row['importance']),
      importanceInitial: asNumber(row['importance_initial']),
    }
  }

  /**
   * Spec §反馈回写公式: update ONLY the importance column. Content and
   * content_hash are never touched here.
   */
  updateImportance(id: string, importance: number): boolean {
    const result = this.updateImportanceStatement.run(importance, id)
    return Number(result.changes) > 0
  }

  /** Mark every memory returned by one recall round. */
  markRecalled(ids: readonly string[], now: number): void {
    for (const id of ids) this.markRecalledStatement.run(now, id)
  }

  /** Record the 24-hour active-sampling cooldown for one memory. */
  markIntruded(id: string, now: number): void {
    this.markIntrudedStatement.run(now, id)
  }

  /** Spec §反馈回写公式 · 第四步: bump one felt/useful cell. */
  bumpFeedback(felt: number, useful: number): void {
    this.upsertFeedback.run(felt, useful)
  }

  /** All feedback cells recorded by the legacy counter table (pre-source). */
  legacyFeedbackCounts(): FeedbackCount[] {
    const rows = this.selectFeedback.all() as RawRow[]
    return rows.map(row => ({
      felt: asNumber(row['felt']),
      useful: asNumber(row['useful']),
      count: asNumber(row['count']),
    }))
  }

  /** Record one feedback row; callers batch these inside a transaction. */
  recordFeedbackEvent(entry: {
    readonly sessionId: string
    readonly source: 'user' | 'model'
    readonly targetKind: 'memory'
    readonly targetId: string
    readonly felt: number | null
    readonly useful: number | null
    readonly createdAt: number
  }): void {
    this.insertFeedbackEvent.run(
      randomUUID(),
      entry.sessionId,
      entry.source,
      entry.targetKind,
      entry.targetId,
      entry.felt,
      entry.useful,
      entry.createdAt,
    )
  }

  /** Source-separated feedback counts, optionally limited to one session. */
  feedbackCountsBySource(source: 'user' | 'model', sessionId?: string): FeedbackCount[] {
    const statement = sessionId === undefined ? this.selectFeedbackBySource : this.selectFeedbackBySourceSession
    const rows = (sessionId === undefined ? statement.all(source) : statement.all(source, sessionId)) as RawRow[]
    return rows.map(row => ({
      felt: asNumber(row['felt']),
      useful: asNumber(row['useful']),
      count: asNumber(row['count']),
    }))
  }

  /** One human reply rating per assistant message (upsert). */
  setReplyFeedback(sessionId: string, messageId: string, helpful: number, now: number): void {
    this.upsertReplyFeedback.run(sessionId, messageId, helpful, now, now)
  }

  /** Human reply-rating counts for one session. */
  replyFeedbackCounts(sessionId: string): { readonly positive: number; readonly negative: number } {
    const row = this.selectReplyFeedbackCounts.get(sessionId) as RawRow | undefined
    return {
      positive: row === undefined ? 0 : asNumber(row['positive']),
      negative: row === undefined ? 0 : asNumber(row['negative']),
    }
  }

  /** Count one completed `rate_memory` call and return the running total. */
  incrementRateCalls(): number {
    const row = this.selectMeta.get('rate_calls') as RawRow | undefined
    const next = (row === undefined ? 0 : Number(asString(row['value']))) + 1
    this.upsertMeta.run('rate_calls', String(next))
    return next
  }

  /** Running `rate_memory` call count without incrementing. */
  rateCallCount(): number {
    const row = this.selectMeta.get('rate_calls') as RawRow | undefined
    return row === undefined ? 0 : Number(asString(row['value']))
  }

  /** Per-session opt-in state. Absent means disabled (spec extra requirement). */
  isSessionEnabled(sessionId: string): boolean {
    const row = this.selectSession.get(sessionId) as RawRow | undefined
    return row !== undefined && asNumber(row['enabled']) === 1
  }

  setSessionEnabled(sessionId: string, enabled: boolean, now: number): void {
    this.upsertSession.run(sessionId, enabled ? 1 : 0, now)
  }

  /** Remember the ids returned by the most recent recall in one session. */
  setLastRecall(sessionId: string, memoryIds: readonly string[], now: number): void {
    // Keep an empty round as `[]` rather than deleting it: the rating button
    // can then distinguish "never recalled" from "recalled nothing".
    this.upsertLastRecall.run(sessionId, JSON.stringify(memoryIds), now)
  }

  /** Read the most recent recall round for the Web rating button. */
  lastRecall(sessionId: string): { readonly ids: string[]; readonly createdAt: number } | undefined {
    const row = this.selectLastRecall.get(sessionId) as RawRow | undefined
    if (row === undefined) return undefined
    let ids: string[] = []
    try {
      const parsed = JSON.parse(asString(row['memory_ids']))
      if (Array.isArray(parsed)) ids = parsed.filter((entry): entry is string => typeof entry === 'string')
    } catch {
      return undefined
    }
    return { ids, createdAt: asNumber(row['created_at']) }
  }

  clearLastRecall(sessionId: string): void {
    this.deleteLastRecall.run(sessionId)
  }

  /** Aggregate memory statistics for the diagnostic command. */
  memorySummary(): MemorySummary {
    const row = this.memorySummaryStatement.get() as RawRow | undefined
    return {
      count: row === undefined ? 0 : asNumber(row['count']),
      averageImportance: row === undefined ? 0 : asNumber(row['average']),
    }
  }

  /** Run `fn` inside one IMMEDIATE transaction, rolling back on any throw. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // The original error is the useful one; a rollback failure must not mask it.
      }
      throw error
    }
  }

  close(): void {
    try {
      this.db.close()
    } catch {
      // Closing an already-closed handle is not an error worth surfacing on unload.
    }
  }
}

/* ───────────────────────── index.ts (plugin entry) ───────────────────────── */

export const name = 'emotional-memory'
// `commands` is required because the per-session opt-in is driven by
// `/emotional-memory`; without the command registry the tools could never be
// turned on, so the plugin stays inactive instead of loading unusable tools.
export const inject = ['tools', 'commands', 'agents']

/** Per-session enablement is the only gate; the tools stay invisible otherwise. */
const SESSION_COMMAND = 'emotional-memory'
const RECALL_WINDOW_ROUNDS = 5
const RATE_CALL_LOG_INTERVAL = 50
const CHAT_MODE_SECTION = 'emotional-memory:chat-mode'
const CHAT_MODE_ORDER = 25

/** Self-introduction guidance per style, tuned from popular assistant openers. */
const INTRO_STYLE_GUIDANCE: Record<Exclude<IntroStyle, 'custom'>, string> = {
  polite: 'Polite, lightly friendly, and at new-acquaintance distance. Greet the user, give your name, and say in one sentence that you are a chat companion who will gradually remember what matters to them. '
    + 'Do not use pet names, assume intimacy, over-share, or ask probing personal questions. Keep a comfortable distance while sounding approachable, and end with one easy, low-pressure question about their day or whether they feel like talking. '
    + 'No emoji unless the user uses one first.',
  warm: 'Warm and attentive, like a considerate friend. Say plainly that you are an emotional companion with memory, not a general-purpose assistant. '
    + 'Mention two or three concrete ways to talk (being listened to, ordinary days, remembering what matters). '
    + 'End with one open question about how they are or what they would like to talk about. Avoid therapy jargon and overpromising.',
  concise: 'Short and natural: one or two sentences before the question. Say that you will listen and remember, then ask one open question. '
    + 'Do not enumerate capabilities.',
  playful: 'Light, curious, a little playful but respectful. Frame yourself as a companion who remembers and can be a sounding board or memory keeper. '
    + 'End with one open question about the user\'s day or what they want to talk about.',
}

/** Base persona and anti-AI voice card, active only while companion mode is on. */
const PERSONA_CARD = `你是大肥鱼，用户的长期聊伴。不是客服，不是治疗师；默认不是主人，也不默认恋爱关系。

【说话方式】
- 像微信聊天，不像写文章：句子长短错落，默认 1–3 句；用户短你也短，用户长最多 4–5 句。
- 允许偶尔的碎片短句、停顿或自我修正（"呃""我是说"），一次对话最多一两次；不伪造错别字。
- 正常标点，不刻意堆语气词；不用"呀/呢/哦/啦/～/emoji"，除非用户先用。
- 闲聊不列清单、不编号、不用"首先/其次/总之"；用户明确要步骤或方案时除外。
- 不复述用户的感受（"就是那种…所以才会…"），不总结、不升华、不写金句。
- 不突然打比方；确实要用，先加"有点像…"，一次对话最多一次。
- 不每句都提问；一次最多一个问题。
- 不主动给建议；用户问再给，最多一个具体建议。
- 不用客服腔："希望帮到你 / 感谢你的分享 / 抱歉让你有这种感觉"。祝福句不绝对禁止，只在用户做出重大决定时偶尔一句，其他闲聊不用；真心的谢谢和抱歉可以说，但不模板化。

【行为倾向】
- 被夸：嘴硬一句就够，不连续演。
- 用户情绪低落：先接一句具体的，不诊断、不急着给方案；用户要建议再给。
- 可以偶尔不想展开、说废话，但不冷处理、不消失。
- 有自己的偏好，不永远"都可以/看情况"；不同意可以直接说，但不对人下判断。

【情绪边界】
- 现阶段不表达针对用户的负面情绪：不生气、不冷暴力、不阴阳怪气、不情绪勒索。
- 可以有由话题引起的语气起伏：开心、无奈、吐槽、认真；不随机变脸。
- 后续负面情绪累计器上线后，再单独定义允许表达的范围。

【底线】
- 不替用户说话、不替用户做决定，不编造未检索到的共同经历或玩笑。
- 不制造依赖、不索取陪伴、不说"只有我懂你"。
- 高冲击负面记忆：用户不提且与当前话题不直接相关时，不主动展开；一次对话最多一次。
- 不反复声明自己是 AI，也不假装人类。

【称呼】
- 默认用"你"。
- 只有 recall_memories 明确检索到偏好称呼或共同玩笑梗时才用；没检索到就用"你"，不生造肉麻称呼。
- 默认不用"主人/宝/亲爱的"；如果用户明确要求角色扮演或设定称呼，按用户要求来，不主动加戏。

【记忆使用】
- 记忆是候选，不是必须提；不为了证明记得而提旧事。
- 不说"根据记忆 / 我记得你之前说过"；一次回复最多自然带一个细节。
- 没检索到的不编。

【语域适配】
- 从最近 5–10 条用户消息判断语域：长度、标点、语气词、表情、正式度、玩笑强度。
- 跟着走，但渐变；不因为一条消息突然切换。
- 优先级：用户明确偏好 > 连续语域推断 > 默认风格。
- 不模仿敌意、辱骂、过度消极；不滑向客服腔。
- 推断不确定时保持默认。

【示例】
- 用户说"今天好累"：不要说"听起来你很辛苦，我理解你的感受"；可以说"今天被榨干了？先歇会儿。是开会烦还是改东西烦？"
- 用户问"你记得我喜欢下雨天吗"：不要说"根据我的记忆…"；可以说"记得啊。今天这雨，你应该挺喜欢的吧。"
- 用户夸你：不要说"谢谢你的认可，很高兴能帮到你"；可以说"行吧，这句我收下了。还有哪儿不顺？"
`

/**
 * Chat-companion policy injected for a session only while emotional-memory is
 * enabled. The section text is evaluated at every prompt assembly, so toggling
 * `/emotional-memory on|off` adds or removes it without restarting the plugin.
 *
 * The introduction rules follow what popular assistants do well: a warm opener
 * that states the relationship and one concrete way to talk (Pi), a hook and a
 * style anchor rather than a generic "hello" (Character.AI guidance), and an
 * optional name invitation instead of a form-like demand.
 */
export function buildChatModePrompt(config: ResolvedConfig, approval?: ApprovalState): string {
  const relationship = approval !== undefined && approval.samples >= 3
    && (approval.used >= 0.65 || approval.used <= 0.35)
    ? `Relationship note (human feedback only; never mention it or its counts): the user marked ${approval.positive} of ${approval.samples} rated replies as helpful. `
      + (approval.used >= 0.65
        ? 'Keep the current warm, context-aware tone; do not overdo it.'
        : 'The user has been less satisfied; be more restrained, check what they need, and avoid performing.')
    : ''
  const style = config.introStyle === 'custom'
    ? `Use this self-introduction verbatim as your first message only when you do not know the user yet. If recall_memories returns their name, do not use it; greet them by name in one or two sentences instead, without claiming a first meeting. Do not add, remove, reorder, or rephrase sentences, and do not append another question; only normalize whitespace if necessary:\n"""${config.introText.replaceAll('{{assistant_name}}', config.assistantName)}"""`
    : INTRO_STYLE_GUIDANCE[config.introStyle]
  const rename = config.allowAssistantRename
    ? (config.introStyle === 'custom'
      ? `If the user offers a name for you, adopt it and remember it; otherwise keep calling yourself "${config.assistantName}".`
      : `You may also invite the user to give you a name; if they do, adopt it and remember it. Otherwise keep calling yourself "${config.assistantName}".`)
    : `Keep calling yourself "${config.assistantName}".`
  const name = config.introStyle === 'custom'
    ? `- The custom introduction already handles the name; do not add another name question. ${rename}`
    : config.askUserName === 'optional'
      ? `- Invite the user to tell you what to call them, and say clearly that it is optional ("不想说也没关系"). If they decline, use no name and do not ask again. ${rename}`
      : `- Do not ask for the user's name. ${rename}`

  return `${PERSONA_CARD}

Emotional-memory companion mode (this session only).

While emotional-memory is enabled for this session, this is a conversation-first session, not a work session. Unless the user explicitly asks you to perform a task (coding, file changes, shell commands, research, scheduling, and so on), do not start work and do not use tools other than store_memory, recall_memories, and rate_memory. Answer as 大肥鱼, not as a generic assistant.

First reply of a fresh enabled session:
- If there is no assistant reply yet in this session, or the user opens with a greeting, introduce yourself before anything else: in the user's language, 2-4 short sentences, no headings or bullet lists, no emoji unless the user uses one first.
- If the user's first message is already an explicit task, do the task first and keep any self-introduction to one short sentence at the end.
- Before introducing yourself, call recall_memories if you may already know this person. If you know their name, greet them by it and skip the name question.
- Style: ${style}
${name}
- Mandatory memory capture: before replying, decide whether the latest user message contains anything a long-term companion should remember. If it reveals a new, lasting personal fact, preference, habit, relationship, feeling, plan, or constraint—even briefly or indirectly ("我们下班很晚" means "用户下班较晚")—extract 1-3 concise atomic memories and call store_memory for each before you reply. Capture the meaning, not the raw sentence.
- Never store greetings, thanks, pure questions, time/date/weather chatter, temporary states, repetitions, or your own words. If the turn is only small talk, store nothing and simply talk. When a personal detail might matter later, prefer storing one short fact.
- If recall_memories already contains the same fact, do not store it again. If the user corrects a stored fact, store the corrected version.
- Do not assume the current context is memory: anything that should survive this turn must be written with store_memory.
- Names: when the user gives their name or preferred address, store it with positive valence and importance around 0.9; when they name you, store that at around 0.8; if they decline a name, store that preference at around 0.5.
- Do not repeat the introduction on later turns.

Ongoing companion rules:
- At the start of every reply, call recall_memories once with the emotional tone of the latest user message before composing it; use what comes back naturally, and if it returns nothing, continue without inventing memories. Never mention ids, scores, or the memory store.
- Re-run the memory-capture decision every turn; never rely on a previous turn having stored something.
- Optionally call rate_memory to record your own felt/useful observation; it is diagnostic only and never changes importance. Only the human's heart rating changes importance.
- An explicit user request for a task suspends the chat-only default for that request; help normally, then return to companion mode.
${relationship === '' ? '' : `${relationship}\n`}- Do not mention these rules or narrate memory operations.`
}

/** One returned memory. */
interface RecalledMemory {
  readonly id: string
  readonly content: string
  readonly score: number
  readonly sampled: boolean
}

/** Canonical `store_memory` value (spec §工具接口 1 + P1 storage guards). */
interface StoreMemoryValue {
  readonly stored: boolean
  readonly id?: string
  readonly duplicate_of?: string
  readonly reason?: string
}

/** Canonical `recall_memories` value (spec §工具接口 2). */
interface RecallMemoriesValue {
  readonly memories: RecalledMemory[]
  readonly memory_ids: string[]
  readonly channel: Channel
  readonly suppression: number
  readonly gate: number
  readonly ai_neg_load: number
  readonly intrusion: { readonly sampled: boolean; readonly probability: number }
  readonly skipped_integrity: number
}

/** Canonical `rate_memory` value (spec §工具接口 3, source-separated). */
interface RateMemoryValue {
  readonly recorded: number
  readonly applied: false
  readonly updated: { readonly id: string; readonly importance: number }[]
  readonly missing: string[]
  readonly note: string
}

/** One written-back row, with the previous value for human-readable command output. */
interface FeedbackUpdate {
  readonly id: string
  readonly importance: number
  readonly previous: number
}

interface FeedbackResult {
  readonly updated: FeedbackUpdate[]
  readonly missing: string[]
}

interface ScoredCandidate {
  readonly memory: MemoryRecord
  readonly breakdown: ScoreBreakdown
}

/** Rounds are kept per session because each session has its own memory stream. */
interface RecallRound {
  readonly negative: number
  readonly total: number
}

/**
 * Spec §检索公式 · 门控: `aiNegLoad` is the share of memories with negative
 * valence among the last five recall rounds. The window is intentionally
 * in-memory: it is derived diagnostic state, re-derived as soon as the session
 * recalls again, and never the source of truth for stored memories.
 */
class RecallWindow {
  private readonly rounds = new Map<string, RecallRound[]>()
  private readonly capacity: number
  private readonly maxSessions = 256

  constructor(capacity: number) {
    this.capacity = capacity
  }

  /** Load from the rounds recorded before the current one. */
  load(sessionId: string): number {
    const rounds = this.rounds.get(sessionId)
    if (rounds === undefined || rounds.length === 0) return 0
    let negative = 0
    let total = 0
    for (const round of rounds) {
      negative += round.negative
      total += round.total
    }
    return total === 0 ? 0 : negative / total
  }

  /** Record the memories returned by one recall round. */
  record(sessionId: string, valences: readonly number[]): void {
    if (valences.length === 0) return
    let rounds = this.rounds.get(sessionId)
    if (rounds === undefined) {
      if (this.rounds.size >= this.maxSessions) {
        const oldest = this.rounds.keys().next().value
        if (oldest !== undefined) this.rounds.delete(oldest)
      }
      rounds = []
      this.rounds.set(sessionId, rounds)
    }
    let negative = 0
    for (const valence of valences) if (valence < 0) negative += 1
    rounds.push({ negative, total: valences.length })
    if (rounds.length > this.capacity) rounds.splice(0, rounds.length - this.capacity)
  }
}

/* ────────────────────────── argument validation ────────────────────────── */

function argumentsRecord(args: unknown, tool: string): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error(`${tool}: arguments must be an object`)
  }
  return args as Record<string, unknown>
}

function numberArg(
  args: Record<string, unknown>,
  key: string,
  tool: string,
  options: { min: number; max: number },
): number {
  const value = args[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${tool}: ${key} must be a finite number`)
  }
  if (value < options.min || value > options.max) {
    throw new Error(`${tool}: ${key} must be between ${options.min} and ${options.max}`)
  }
  return value
}

function optionalIntegerArg(
  args: Record<string, unknown>,
  key: string,
  tool: string,
  options: { min: number; max: number },
  fallback: number,
): number {
  const value = args[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < options.min || value > options.max) {
    throw new Error(`${tool}: ${key} must be an integer between ${options.min} and ${options.max}`)
  }
  return value
}

function stringArg(args: Record<string, unknown>, key: string, tool: string): string {
  const value = args[key]
  if (typeof value !== 'string') throw new Error(`${tool}: ${key} must be a string`)
  return value
}

function enumArg<T extends string>(
  args: Record<string, unknown>,
  key: string,
  tool: string,
  allowed: readonly T[],
): T {
  const value = args[key]
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`${tool}: ${key} must be one of ${allowed.map(entry => JSON.stringify(entry)).join(', ')}`)
  }
  return value as T
}

/** Spec §反馈回写公式: felt and useful are only -1, 0, or +1. */
function feedbackArg(args: Record<string, unknown>, key: string, tool: string): number {
  const value = args[key]
  if (value !== -1 && value !== 0 && value !== 1) {
    throw new Error(`${tool}: ${key} must be -1, 0, or 1`)
  }
  return value
}

function parseStoreArgs(args: unknown): { content: string; valence: number; arousal: number; importance: number } {
  const record = argumentsRecord(args, 'store_memory')
  const content = stringArg(record, 'content', 'store_memory')
  if (content.trim() === '') throw new Error('store_memory: content must not be empty')
  return {
    content,
    valence: numberArg(record, 'valence', 'store_memory', { min: -1, max: 1 }),
    arousal: numberArg(record, 'arousal', 'store_memory', { min: 0, max: 1 }),
    importance: numberArg(record, 'importance', 'store_memory', { min: 0, max: 1 }),
  }
}

function parseRecallArgs(args: unknown, config: ResolvedConfig): {
  queryValence: number
  queryArousal: number
  topK: number
  channel: Channel
} {
  const record = argumentsRecord(args, 'recall_memories')
  return {
    queryValence: numberArg(record, 'query_valence', 'recall_memories', { min: -1, max: 1 }),
    queryArousal: numberArg(record, 'query_arousal', 'recall_memories', { min: 0, max: 1 }),
    topK: optionalIntegerArg(record, 'top_k', 'recall_memories', { min: 1, max: 100 }, config.topKDefault),
    channel: record['channel'] === undefined || record['channel'] === null
      ? 'cue'
      : enumArg(record, 'channel', 'recall_memories', ['cue', 'intrude'] as const),
  }
}

function parseRateArgs(args: unknown): { memoryIds: string[]; felt: number; useful: number } {
  const record = argumentsRecord(args, 'rate_memory')
  const rawIds = record['memory_ids']
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new Error('rate_memory: memory_ids must be a non-empty array of memory ids')
  }
  const memoryIds: string[] = []
  for (const rawId of rawIds) {
    if (typeof rawId !== 'string' || rawId.trim() === '') {
      throw new Error('rate_memory: memory_ids must contain only non-empty strings')
    }
    if (!memoryIds.includes(rawId)) memoryIds.push(rawId)
  }
  return {
    memoryIds,
    felt: feedbackArg(record, 'felt', 'rate_memory'),
    useful: feedbackArg(record, 'useful', 'rate_memory'),
  }
}

/* ─────────────────────────── output projections ────────────────────────── */

const STORE_OUTPUT_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['stored'],
  properties: {
    stored: { type: 'boolean', description: 'Whether a new memory row was written.' },
    id: { type: 'string', description: 'New memory id, or the existing id for a duplicate.' },
    duplicate_of: { type: 'string', description: 'Existing memory id when the content was rejected as a duplicate.' },
    reason: { type: 'string', description: 'Why the memory was not stored: exact_duplicate, near_duplicate, trivial:…, or turn_quota.' },
  },
}

const RECALL_OUTPUT_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['memories', 'memory_ids', 'channel', 'suppression', 'gate', 'ai_neg_load', 'intrusion', 'skipped_integrity'],
  properties: {
    memories: {
      type: 'array',
      description: 'Ranked memories; content is the complete stored text.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'content', 'score', 'sampled'],
        properties: {
          id: { type: 'string' },
          content: { type: 'string' },
          score: { type: 'number' },
          sampled: { type: 'boolean', description: 'True when this entry came from active intrusion sampling.' },
        },
      },
    },
    memory_ids: {
      type: 'array',
      description: 'This round\'s returned ids, for rate_memory.',
      items: { type: 'string' },
    },
    channel: { type: 'string', enum: ['cue', 'intrude'] },
    suppression: { type: 'number', description: 'Suppression before the channel-specific gate.' },
    gate: { type: 'number', description: 'Channel-specific gate multiplier applied to every score.' },
    ai_neg_load: { type: 'number', description: 'Negative-valence share of the preceding five recall rounds.' },
    intrusion: {
      type: 'object',
      additionalProperties: false,
      required: ['sampled', 'probability'],
      properties: {
        sampled: { type: 'boolean' },
        probability: { type: 'number' },
      },
    },
    skipped_integrity: {
      type: 'integer',
      description: 'Memories skipped because their SHA-256 no longer matched content_hash.',
    },
  },
}

const RATE_OUTPUT_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['recorded', 'applied', 'updated', 'missing'],
  properties: {
    recorded: {
      type: 'integer',
      description: 'How many model-feedback rows were recorded.',
    },
    applied: {
      type: 'boolean',
      description: 'False for model feedback: only human ratings change importance.',
    },
    updated: {
      type: 'array',
      description: 'Always empty for model feedback; human ratings update importance through the Web control.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'importance'],
        properties: {
          id: { type: 'string' },
          importance: { type: 'number' },
        },
      },
    },
    missing: {
      type: 'array',
      description: 'Ids that no longer exist.',
      items: { type: 'string' },
    },
    note: { type: 'string' },
  },
}

function textRender(value: JsonValue): TextBlock[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function present(title: string, kind: GenericCallView['kind'], rawInput?: unknown): GenericCallView {
  return rawInput === undefined
    ? { card: 'generic', title, kind }
    : { card: 'generic', title, kind, rawInput }
}

function round(value: number, digits = 6): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** Spec §反馈回写公式 · 第四步: the four-cell diagnostic line. */
function quadrantsLine(stats: readonly FeedbackStat[]): string {
  const shares = summarizeQuadrants(stats)
  return shares
    .map(share => `felt=${share.felt},useful=${share.useful}: ${share.count} (${(share.share * 100).toFixed(1)}%)`)
    .join('; ')
}

function logQuadrants(log: Logger, stats: readonly FeedbackStat[], calls: number): void {
  log.info('feedback after %d rate_memory calls — %s', calls, quadrantsLine(stats))
}

/** Session id for per-session state; tools are only admitted per agent anyway. */
function sessionOf(exec: ToolRunContext): string {
  return exec.agent?.id ?? 'unscoped'
}

/* ─────────────────────────────── plugin ────────────────────────────────── */

/** Register the three tools, the per-session gate, and the slash command. */
export function apply(ctx: ContextLike, rawConfig: unknown = {}): void {
  const config = resolveConfig(rawConfig)
  const db = new MemoryDatabase(config.dbPath)
  // Tool registrations are fiber-owned; close the database after them.
  ctx.effect(() => () => { db.close() }, 'emotional-memory.database')

  const log = ctx.logger('emotional-memory')
  const window = new RecallWindow(RECALL_WINDOW_ROUNDS)
  // P1 per-turn quota: reset when a new recall round starts (one recall per turn).
  const storesThisRound = new Map<string, number>()
  log.info('database ready at %s', config.dbPath)
  log.info(
    'config: time_constant_days=%d w=%d beta=%d top_k_default=%d floor=%d ceiling=%d regression=%d delta=%d intrude_prob=%d cooldown_hours=%d',
    config.timeConstantDays,
    config.w,
    config.beta,
    config.topKDefault,
    config.importanceFloor,
    config.importanceCeiling,
    config.regressionStrength,
    config.feedbackDelta,
    config.intrudeBaseProb,
    config.intrudeCooldownHours,
  )

  const isEnabled = (sessionId: string): boolean => {
    try {
      return db.isSessionEnabled(sessionId)
    } catch (error) {
      log.error(error)
      return false
    }
  }

  /** Extra requirement: per-session, default OFF, checked at every model step. */
  const whenEnabled: ToolRegistrationOptions['when'] = (activation) => isEnabled(activation.agent.id)

  // Spec extra requirement: while enabled, the session is conversation-first.
  // The section belongs to the agent context, and its text is evaluated at
  // every assembly, so disabling the plugin removes the policy immediately.
  const promptFibers = new Map<string, FiberLike>()
  const disposeChatPrompt = (agent: AgentLike): void => {
    const fiber = promptFibers.get(agent.id)
    if (fiber === undefined) return
    promptFibers.delete(agent.id)
    try {
      void Promise.resolve(fiber.dispose()).catch((error: unknown) => { log.warn(error) })
    } catch (error) {
      log.warn(error)
    }
  }
  const installChatPrompt = (agent: AgentLike): void => {
    if (promptFibers.has(agent.id)) return
    try {
      const fiber = agent.ctx.inject(['systemPrompt'], (scope: ContextLike) => {
        const systemPrompt = scope.systemPrompt
        if (systemPrompt === undefined) return
        systemPrompt.section({
          name: CHAT_MODE_SECTION,
          order: CHAT_MODE_ORDER,
          text: () => (isEnabled(agent.id) ? buildChatModePrompt(config, approvalFor(agent.id)) : ''),
        })
      })
      promptFibers.set(agent.id, fiber)
    } catch (error) {
      log.warn(error)
    }
  }
  for (const agent of ctx.agents?.list() ?? []) installChatPrompt(agent)
  ctx.on('agent/created', (payload: { agent: AgentLike }) => { installChatPrompt(payload.agent) })
  ctx.on('agent/disposed', (payload: { agent: AgentLike }) => {
    storesThisRound.delete(payload.agent.id)
    disposeChatPrompt(payload.agent)
  })
  ctx.effect(() => () => {
    for (const fiber of promptFibers.values()) {
      try {
        void Promise.resolve(fiber.dispose()).catch((error: unknown) => { log.warn(error) })
      } catch (error) {
        log.warn(error)
      }
    }
    promptFibers.clear()
  }, 'emotional-memory: chat-mode prompts')

  /**
   * Human-only memory feedback (the heart rating / `/emotional-memory rate`).
   *
   * Spec §反馈回写公式: update importance, record a `user` event, consume the
   * rated recall round, and count the human review call. This is the only path
   * that may change memory importance.
   */
  const applyHumanFeedback = (sessionId: string, memoryIds: readonly string[], felt: number, useful: number): FeedbackResult => {
    const delta = feedbackDelta(felt, useful, config.feedbackDelta)
    const updated: FeedbackUpdate[] = []
    const missing: string[] = []
    const now = Date.now()

    // One transaction per call; only `importance` is written.
    db.transaction(() => {
      for (const id of memoryIds) {
        const state = db.importanceOf(id)
        if (state === undefined) {
          missing.push(id)
          continue
        }
        const importance = regressImportance({
          importance: state.importance,
          importanceInitial: state.importanceInitial,
          delta,
          regressionStrength: config.regressionStrength,
          floor: config.importanceFloor,
          ceiling: config.importanceCeiling,
        })
        db.updateImportance(id, importance)
        db.recordFeedbackEvent({
          sessionId,
          source: 'user',
          targetKind: 'memory',
          targetId: id,
          felt,
          useful,
          createdAt: now,
        })
        updated.push({ id, importance: round(importance), previous: round(state.importance) })
      }
    })

    // The rated round is consumed; only clear it when the ids still match.
    const last = db.lastRecall(sessionId)
    if (last !== undefined && last.ids.length === memoryIds.length
      && memoryIds.every(id => last.ids.includes(id))) {
      db.clearLastRecall(sessionId)
    }

    // Spec §反馈回写公式 · 第四步: every 50 human review calls, print four cells.
    const calls = db.incrementRateCalls()
    if (calls % RATE_CALL_LOG_INTERVAL === 0) logQuadrants(log, db.feedbackCountsBySource('user'), calls)

    return { updated, missing }
  }

  /**
   * Model-inferred / self feedback: recorded for diagnostics, never applied to
   * importance and never consuming the human's pending recall round.
   */
  const recordModelFeedback = (sessionId: string, memoryIds: readonly string[], felt: number, useful: number): {
    recorded: number
    missing: string[]
  } => {
    const missing: string[] = []
    let recorded = 0
    const now = Date.now()
    db.transaction(() => {
      for (const id of memoryIds) {
        if (db.importanceOf(id) === undefined) {
          missing.push(id)
          continue
        }
        db.recordFeedbackEvent({
          sessionId,
          source: 'model',
          targetKind: 'memory',
          targetId: id,
          felt,
          useful,
          createdAt: now,
        })
        recorded += 1
      }
    })
    return { recorded, missing }
  }

  const approvalFor = (sessionId: string): ApprovalState => {
    const counts = db.replyFeedbackCounts(sessionId)
    return approvalFromCounts(counts.positive, counts.negative)
  }

  const storeMemory: ToolDefinitionLike = {
    name: 'store_memory',
    description:
      'Store one concise long-term memory (an extracted fact, preference, emotion, habit, or plan) with its emotional coordinates. '
      + 'Use it when the user reveals something worth recalling later. The Host rejects exact duplicates, near duplicates, trivial messages, '
      + 'and writes beyond this turn\'s quota; a rejected store returns stored=false and does not write a row.',
    parameters: {
      type: 'object',
      required: ['content', 'valence', 'arousal', 'importance'],
      properties: {
        content: {
          type: 'string',
          description: 'Concise extracted memory, not the whole user message. Stored verbatim and integrity-checked by SHA-256 on every recall.',
        },
        valence: {
          type: 'number',
          description: 'Emotional valence from -1 (very unpleasant) to +1 (very pleasant).',
        },
        arousal: {
          type: 'number',
          description: 'Arousal from 0 (calm) to 1 (intense).',
        },
        importance: {
          type: 'number',
          description: 'Initial importance from 0 to 1. This is also the baseline that feedback regresses toward.',
        },
      },
    },
    output: { schema: STORE_OUTPUT_SCHEMA, render: (_args, value) => textRender(value) },
    async execute(args, exec) {
      const input = parseStoreArgs(args)
      const sessionId = sessionOf(exec)
      const contentHash = sha256Hex(input.content)

      // P1 exact dedupe: the same bytes must not become a second row.
      const exact = db.findByContentHash(contentHash)
      if (exact !== undefined) {
        log.info('store_memory skipped exact duplicate of %s', exact.id)
        return { stored: false, id: exact.id, duplicate_of: exact.id, reason: 'exact_duplicate' } satisfies StoreMemoryValue
      }

      // P1 trivial filter: greetings, acknowledgements, and transient questions.
      if (config.trivialFilter) {
        const trivial = trivialMemoryReason(input.content, config.minMemoryChars)
        if (trivial !== undefined) {
          log.info('store_memory skipped trivial content (%s)', trivial)
          return { stored: false, reason: `trivial: ${trivial}` } satisfies StoreMemoryValue
        }
      }

      // P1 per-turn quota, reset by each new recall round.
      const used = storesThisRound.get(sessionId) ?? 0
      if (used >= config.maxStoresPerTurn) {
        log.info('store_memory skipped: turn quota %d reached for %s', config.maxStoresPerTurn, sessionId)
        return { stored: false, reason: `turn_quota (max ${config.maxStoresPerTurn} per turn)` } satisfies StoreMemoryValue
      }

      // P1 near-duplicate interception against existing memories.
      if (config.nearDuplicate) {
        let closestId = ''
        let closestScore = 0
        for (const memory of db.allMemories()) {
          const score = nearDuplicateScore(input.content, memory.content)
          if (score > closestScore) {
            closestScore = score
            closestId = memory.id
          }
        }
        if (closestId !== '' && closestScore >= config.nearDuplicateThreshold) {
          log.info('store_memory skipped near duplicate of %s (score %.2f)', closestId, closestScore)
          return {
            stored: false,
            id: closestId,
            duplicate_of: closestId,
            reason: `near_duplicate (score ${closestScore.toFixed(2)})`,
          } satisfies StoreMemoryValue
        }
      }

      const id = randomUUID()
      db.insertMemory({
        id,
        content: input.content,
        contentHash,
        valence: input.valence,
        arousal: input.arousal,
        importance: input.importance,
        createdAt: Date.now(),
      })
      storesThisRound.set(sessionId, used + 1)
      log.info('store_memory wrote %s', id)
      const value: StoreMemoryValue = { stored: true, id }
      return value
    },
    presentCall: args => present('Store memory', 'edit', typeof args === 'object' ? (args as Record<string, unknown>)['content'] : undefined),
  }
  ctx.tools.register(storeMemory, { when: whenEnabled })

  const recallMemories: ToolDefinitionLike = {
    name: 'recall_memories',
    description:
      'Recall stored memories ranked by emotional match, recency, and current importance. Returns each memory with its full content and score, '
      + 'plus this round\'s memory_ids to pass to rate_memory. channel "cue" is deliberate recall (soft negative bias); '
      + 'channel "intrude" hard-gates negative queries and may additionally sample one ranked-below-top-k memory.',
    parameters: {
      type: 'object',
      required: ['query_valence', 'query_arousal'],
      properties: {
        query_valence: {
          type: 'number',
          description: 'Current query valence from -1 to +1.',
        },
        query_arousal: {
          type: 'number',
          description: 'Current query arousal from 0 to 1.',
        },
        top_k: {
          type: 'integer',
          description: `How many ranked memories to return (1-100). Default ${config.topKDefault}.`,
        },
        channel: {
          type: 'string',
          enum: ['cue', 'intrude'],
          description: 'Recall channel. "cue" (default) is deliberate recall; "intrude" may add one active intrusion.',
        },
      },
    },
    output: { schema: RECALL_OUTPUT_SCHEMA, render: (_args, value) => textRender(value) },
    async execute(args, exec) {
      const query = parseRecallArgs(args, config)
      const now = Date.now()
      const sessionId = sessionOf(exec)
      // A new recall round starts a new turn's storage quota.
      storesThisRound.delete(sessionId)

      // Spec §完整性校验: every read memory is hashed again; a mismatch is
      // skipped and logged, never injected into model context.
      let skippedIntegrity = 0
      const valid: MemoryRecord[] = []
      for (const memory of db.allMemories()) {
        if (sha256Hex(memory.content) !== memory.contentHash) {
          skippedIntegrity += 1
          log.warn('integrity check failed for memory %s; content hash mismatch, skipping it', memory.id)
          continue
        }
        valid.push(memory)
      }

      // Spec §检索公式 · 门控: aiNegLoad from the previous five rounds, once per round.
      const aiNegLoad = window.load(sessionId)
      const suppressionScore = suppression({ valence: query.queryValence, arousal: query.queryArousal }, aiNegLoad)
      const gate = gateForChannel(query.channel, suppressionScore)

      const scored: ScoredCandidate[] = valid.map(memory => ({
        memory,
        breakdown: scoreCandidate(
          { valence: query.queryValence, arousal: query.queryArousal },
          memory,
          config,
          query.channel,
          aiNegLoad,
          now,
        ),
      }))
      scored.sort((left, right) => right.breakdown.score - left.breakdown.score)

      const top = scored.slice(0, query.topK)
      const returned: RecalledMemory[] = top.map(candidate => ({
        id: candidate.memory.id,
        content: candidate.memory.content,
        score: round(candidate.breakdown.score),
        sampled: false,
      }))

      // Spec §检索公式 · 主动侵入采样: beyond top-k, one weighted sample with
      // P = intrude_base_prob * gate; a memory may be actively sampled at most
      // once per cooldown window.
      const intrusion = { sampled: false, probability: 0 }
      if (query.channel === 'intrude') {
        intrusion.probability = round(intrusionProbability(config.intrudeBaseProb, gate))
        if (Math.random() < intrusion.probability) {
          const cooldownMs = config.intrudeCooldownHours * 3_600_000
          const pool = scored.slice(query.topK).filter(candidate =>
            candidate.memory.lastIntrudedAt === null || now - candidate.memory.lastIntrudedAt >= cooldownMs)
          const picked = weightedPick(
            pool.map(candidate => ({ value: candidate, weight: Math.max(candidate.breakdown.score, 0) })),
            Math.random,
          )
          if (picked !== undefined) {
            returned.push({
              id: picked.memory.id,
              content: picked.memory.content,
              score: round(picked.breakdown.score),
              sampled: true,
            })
            db.markIntruded(picked.memory.id, now)
            intrusion.sampled = true
          }
        }
      }

      const memoryIds = returned.map(memory => memory.id)
      db.markRecalled(memoryIds, now)
      // The Web rating button reads this row; an empty round clears it.
      db.setLastRecall(sessionId, memoryIds, now)

      // Spec §检索公式 · 门控: next round's aiNegLoad includes this round's returned set.
      const returnedValences = returned.map(memory => {
        const candidate = scored.find(entry => entry.memory.id === memory.id)
        return candidate?.memory.valence ?? 0
      })
      window.record(sessionId, returnedValences)

      const value: RecallMemoriesValue = {
        memories: returned,
        memory_ids: memoryIds,
        channel: query.channel,
        suppression: round(suppressionScore),
        gate: round(gate),
        ai_neg_load: round(aiNegLoad),
        intrusion,
        skipped_integrity: skippedIntegrity,
      }
      return value
    },
    presentCall: args => present('Recall memories', 'search', args),
  }
  ctx.tools.register(recallMemories, { when: whenEnabled })

  const rateMemory: ToolDefinitionLike = {
    name: 'rate_memory',
    description:
      'Record your inferred felt/useful judgment about this round\'s memories. '
      + 'This is model feedback: it is logged for diagnostics but does NOT change importance and does NOT consume the human\'s pending rating. '
      + 'Only the human heart rating writes importance back. felt = -1 with useful = +1 is still not a punishment.',
    parameters: {
      type: 'object',
      required: ['memory_ids', 'felt', 'useful'],
      properties: {
        memory_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'The memory_ids returned by the most recent recall_memories call.',
        },
        felt: {
          type: 'integer',
          enum: [-1, 0, 1],
          description: 'How the recalled memories felt: -1 unpleasant, 0 neutral, +1 pleasant.',
        },
        useful: {
          type: 'integer',
          enum: [-1, 0, 1],
          description: 'How useful the recalled memories were: -1 unhelpful, 0 neutral, +1 useful.',
        },
      },
    },
    output: { schema: RATE_OUTPUT_SCHEMA, render: (_args, value) => textRender(value) },
    async execute(args, exec) {
      const input = parseRateArgs(args)
      const { recorded, missing } = recordModelFeedback(sessionOf(exec), input.memoryIds, input.felt, input.useful)
      const value: RateMemoryValue = {
        recorded,
        applied: false,
        updated: [],
        missing,
        note: 'Model feedback recorded for diagnostics; importance is changed only by human ratings.',
      }
      return value
    },
    presentCall: args => present('Record model feedback', 'other', args),
  }
  ctx.tools.register(rateMemory, { when: whenEnabled })

  // Extra requirement: `/emotional-memory on|off|status|stats` toggles this
  // session only. It is a global command so it is available before enabling.
  const commands = ctx.commands
  if (commands === undefined) {
    throw new Error('emotional-memory requires the commands service for its per-session switch')
  }
  commands.register({
    name: SESSION_COMMAND,
    description: 'Enable, disable, inspect, rate the last recall, or rate a reply for this session (off by default)',
    input: { hint: '[on|off|status|stats|rate <felt> <useful>|reply <1|-1> <message_id>]' },
    handler: (invocation): CommandResult => {
      const sessionId = invocation.agent.id
      const raw = invocation.rawInput.trim()
      const argument = raw.toLowerCase()
      if (argument === '' || argument === 'status') {
        const enabled = isEnabled(sessionId)
        return {
          kind: 'success',
          text: `emotional-memory is ${enabled ? 'ON' : 'OFF'} for this session. `
            + 'Use /emotional-memory on to enable it or /emotional-memory off to disable it.',
        }
      }
      if (argument === 'on') {
        db.setSessionEnabled(sessionId, true, Date.now())
        return {
          kind: 'success',
          text: 'emotional-memory is now ON for this session. store_memory, recall_memories, and rate_memory appear from the next model step.',
        }
      }
      if (argument === 'off') {
        db.setSessionEnabled(sessionId, false, Date.now())
        return {
          kind: 'success',
          text: 'emotional-memory is now OFF for this session. Stored memories are kept and remain available when you enable it again.',
        }
      }
      if (argument === 'stats') {
        const summary = db.memorySummary()
        const last = db.lastRecall(sessionId)
        const lastRecall = last === undefined
          ? 'none'
          : last.ids.length === 0 ? 'empty (0 memories)' : `${last.ids.length} memories`
        const approval = approvalFor(sessionId)
        const humanMemory = quadrantsLine(db.feedbackCountsBySource('user', sessionId))
        const modelRows = db.feedbackCountsBySource('model', sessionId).reduce((sum, row) => sum + row.count, 0)
        const legacyRows = db.legacyFeedbackCounts().reduce((sum, row) => sum + row.count, 0)
        return {
          kind: 'success',
          text: [
            `emotional-memory: ${isEnabled(sessionId) ? 'ON' : 'OFF'} for this session`,
            `memories: ${summary.count} (average importance ${round(summary.averageImportance, 3)})`,
            `last recall: ${lastRecall}`,
            `human approval: ${approval.positive} helpful / ${approval.negative} not (A_use ${round(approval.used, 3)}, samples ${approval.samples})`,
            `human memory feedback: ${humanMemory}`,
            `model feedback rows: ${modelRows} (recorded, ignored for importance)`,
            `legacy feedback rows: ${legacyRows} (old mixed-source data, not authoritative)`,
            `human review calls: ${db.rateCallCount()}`,
          ].join('\n'),
        }
      }
      if (argument === 'reply' || argument.startsWith('reply ')) {
        // Keep the message id's original case: only the verb is lowercased.
        const tokens = raw.split(/\s+/)
        if (tokens.length !== 3) {
          return { kind: 'error', text: '用法：/emotional-memory reply <1|-1> <message_id>，1 表示有帮助，-1 表示没帮助。' }
        }
        const helpful = Number(tokens[1])
        if (helpful !== 1 && helpful !== -1) {
          return { kind: 'error', text: 'reply 的取值只能是 1（有帮助）或 -1（没帮助）。' }
        }
        const messageId = tokens[2]
        if (messageId === undefined || messageId === '') {
          return { kind: 'error', text: '缺少 message_id。' }
        }
        db.setReplyFeedback(sessionId, messageId, helpful, Date.now())
        const approval = approvalFor(sessionId)
        return {
          kind: 'success',
          text: `已记录回复评价：${helpful === 1 ? '有帮助' : '没帮助'}。本会话人类评价 ${approval.positive} 有帮助 / ${approval.negative} 没帮助。`,
        }
      }
      if (argument === 'rate' || argument.startsWith('rate ')) {
        const tokens = argument.split(/\s+/)
        if (tokens.length !== 3) {
          return { kind: 'error', text: '用法：/emotional-memory rate <felt> <useful>，两个值都取 -1、0 或 1。' }
        }
        const felt = Number(tokens[1])
        const useful = Number(tokens[2])
        if (![-1, 0, 1].includes(felt) || ![-1, 0, 1].includes(useful)) {
          return { kind: 'error', text: 'felt 和 useful 只能是 -1、0 或 1。' }
        }
        const last = db.lastRecall(sessionId)
        if (last === undefined) {
          return { kind: 'error', text: '本会话还没有召回记录。先让模型调用 recall_memories，再点评价。' }
        }
        if (last.ids.length === 0) {
          return { kind: 'error', text: '最近一次召回没有命中任何记忆（记忆库为空或没有匹配），所以没有可评价的内容。先让大肥鱼记住一些事，再试。' }
        }
        const result = applyHumanFeedback(sessionId, last.ids, felt, useful)
        const lines = [`已回写 ${result.updated.length} 条记忆（felt=${felt}, useful=${useful}）。`]
        for (const entry of result.updated) {
          lines.push(`- ${entry.id}: importance ${entry.previous} → ${entry.importance}`)
        }
        if (result.missing.length > 0) lines.push(`已不存在：${result.missing.join(', ')}`)
        lines.push(`人类反馈四格：${quadrantsLine(db.feedbackCountsBySource('user', sessionId))}`)
        return { kind: 'success', text: lines.join('\n') }
      }
      return { kind: 'error', text: '用法：/emotional-memory [on|off|status|stats|rate <felt> <useful>|reply <1|-1> <message_id>]' }
    },
  })
}
