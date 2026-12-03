/**
 * Automated checks for emotional-memory.
 *
 * Runs against the built `dist/` output (the artifact DSH loads) with Node's
 * built-in test runner and `node:sqlite`, so the real SQLite code paths and the
 * Host-facing tool definitions are exercised without DSH.
 *
 * Run: node test/memory.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  apply,
  approvalFromCounts,
  feedbackDelta,
  gateForChannel,
  intrusionProbability,
  match,
  recency,
  regressImportance,
  sha256Hex,
  softmaxBeta,
  summarizeQuadrants,
  suppression,
} from '../dist/index.js'

const scratch = mkdtempSync(join(tmpdir(), 'emotional-memory-test-'))
after(() => {
  try {
    rmSync(scratch, { recursive: true, force: true })
  } catch {
    // A leftover temp directory must not fail the suite.
  }
})

/** Build a fake Cordis context that records tool and command registrations. */
function createHarness(overrides = {}) {
  const tools = new Map()
  const commands = new Map()
  const disposers = []
  const warnings = []
  const sections = []
  const agents = []
  const listeners = []
  const logger = {
    info() {},
    warn(message, ...args) { warnings.push({ message, args }) },
    error() {},
    debug() {},
  }
  const log = (name) => logger
  Object.assign(log, logger)

  const systemPrompt = {
    section(definition) {
      sections.push(definition)
      return () => {}
    },
    getSectionOrder() { return 0 },
  }

  const makeAgent = (id) => {
    const agent = {
      id,
      ctx: {
        inject(_deps, callback) {
          callback({ ...ctx, systemPrompt })
          return { dispose() {} }
        },
      },
    }
    agents.push(agent)
    return agent
  }

  const ctx = {
    logger: log,
    systemPrompt,
    agents: {
      list: () => agents,
      get: id => agents.find(agent => agent.id === id),
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => commands.delete(definition.name)
      },
    },
    tools: {
      register(definition, options) {
        tools.set(definition.name, { definition, options })
        return () => tools.delete(definition.name)
      },
    },
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    inject(_deps, callback) {
      callback(ctx)
    },
  }

  const dbPath = join(scratch, `memory-${Math.random().toString(16).slice(2)}.db`)
  apply(ctx, { db_path: dbPath, ...overrides })
  const db = new DatabaseSync(dbPath)
  return {
    tools,
    commands,
    warnings,
    sections,
    agents,
    makeAgent,
    emit(event, payload) {
      for (const entry of listeners) {
        if (entry.event === event) entry.listener(payload)
      }
    },
    dbPath,
    db,
    dispose() {
      for (const disposer of disposers.splice(0).reverse()) {
        try { disposer() } catch { /* unload must not throw */ }
      }
      db.close()
    },
  }
}

function isEnabled(harness, sessionId) {
  const tool = harness.tools.get('store_memory')
  assert.ok(tool, 'store_memory must be registered')
  assert.equal(typeof tool.options.when, 'function', 'the per-session condition must exist')
  return tool.options.when({ agent: { id: sessionId } })
}

function runCommand(harness, sessionId, rawInput) {
  const command = harness.commands.get('emotional-memory')
  assert.ok(command, 'the /emotional-memory command must be registered')
  return command.handler({ agent: { id: sessionId }, rawInput })
}

async function callTool(harness, name, args, sessionId) {
  const tool = harness.tools.get(name)
  assert.ok(tool, `${name} must be registered`)
  return tool.definition.execute(args, { agent: { id: sessionId }, signal: new AbortController().signal })
}

async function store(harness, sessionId, fields) {
  const value = await callTool(harness, 'store_memory', {
    content: 'placeholder',
    valence: 0,
    arousal: 0,
    importance: 0.5,
    ...fields,
  }, sessionId)
  return value.id
}

function plainRows(rows) {
  return rows.map(row => ({ ...row }))
}

/* ─────────────────────────── retrieval formulas ─────────────────────────── */

test('match: spec formula, including a negative value for an opposite memory', () => {
  assert.equal(match({ valence: 0.5, arousal: 0.5 }, { valence: 0.5, arousal: 0.5 }), 1)
  assert.equal(match({ valence: 0.5, arousal: 0.5 }, { valence: -1, arousal: 0.5 }), 0.25)
  assert.equal(match({ valence: 1, arousal: 1 }, { valence: -1, arousal: 0 }), -0.5)
})

test('recency: exp(-t / time_constant_days)', () => {
  const now = 100 * 86_400_000
  assert.ok(Math.abs(recency(now, now, 30) - 1) < 1e-12)
  assert.ok(Math.abs(recency(now - 30 * 86_400_000, now, 30) - Math.exp(-1)) < 1e-12)
  assert.ok(Math.abs(recency(now - 60 * 86_400_000, now, 30) - Math.exp(-2)) < 1e-12)
  assert.equal(recency(now + 86_400_000, now, 30), 1)
})

test('softmax_beta: log-sum-exp equals the literal formula and stays finite', () => {
  const beta = 3
  const expected = (1 / beta) * Math.log(Math.exp(beta * 0.5) + Math.exp(beta * 0.8))
  assert.ok(Math.abs(softmaxBeta(0.5, 0.8, beta) - expected) < 1e-12)
  assert.ok(Number.isFinite(softmaxBeta(1e6, 1e6, 3)))
  assert.ok(Number.isFinite(softmaxBeta(1000, 1001, 1000)))
})

test('gate: hard suppression for intrude, soft down-weight for cue', () => {
  const q = { valence: -1, arousal: 0.5 }
  const s = suppression(q, 0.4)
  assert.ok(Math.abs(s - 0.7) < 1e-12)
  assert.ok(Math.abs(gateForChannel('intrude', s) - 0.3) < 1e-12)
  assert.ok(Math.abs(gateForChannel('cue', s) - 0.79) < 1e-12)
  // Positive queries never take the negative-valence term.
  assert.equal(suppression({ valence: 0.9, arousal: 0 }, 0), 0)
  assert.equal(gateForChannel('intrude', 2), 0)
  assert.equal(gateForChannel('cue', -1), 1)
})

test('intrusion probability is base * gate, clamped', () => {
  assert.ok(Math.abs(intrusionProbability(0.2, 0.5) - 0.1) < 1e-12)
  assert.equal(intrusionProbability(0.2, 0), 0)
  assert.equal(intrusionProbability(0.8, 2), 1)
})

/* ─────────────────────────── feedback formulas ──────────────────────────── */

test('feedback delta: only same-sign pairs move; "uncomfortable but useful" is neutral', () => {
  assert.equal(feedbackDelta(-1, -1, 0.05), -0.05)
  assert.equal(feedbackDelta(1, 1, 0.05), 0.05)
  assert.equal(feedbackDelta(-1, 1, 0.05), 0)
  assert.equal(feedbackDelta(1, -1, 0.05), 0)
  assert.equal(feedbackDelta(0, 0, 0.05), 0)
  assert.equal(feedbackDelta(-1, 0, 0.05), 0)
})

test('feedback regression: anchor toward initial importance and clamp', () => {
  const base = { importance: 0.5, importanceInitial: 0.5, delta: 0.05, regressionStrength: 0.01, floor: 0.05, ceiling: 1 }
  assert.ok(Math.abs(regressImportance(base) - 0.5495) < 1e-12)
  const floor = regressImportance({ ...base, importance: 0.05, importanceInitial: 0.05, delta: -0.05 })
  assert.equal(floor, 0.05)
  const ceiling = regressImportance({ ...base, importance: 1, importanceInitial: 1, delta: 0.05 })
  assert.equal(ceiling, 1)
  assert.ok(Math.abs(regressImportance({ ...base, importance: 0.5, importanceInitial: 0.7, delta: 0 }) - (0.5 * 0.99 + 0.7 * 0.01)) < 1e-12)
})

test('quadrant diagnostics divide by all recorded feedback entries', () => {
  const shares = summarizeQuadrants([
    { felt: -1, useful: -1, count: 2 },
    { felt: 1, useful: 1, count: 1 },
    { felt: 0, useful: 0, count: 1 },
  ])
  assert.equal(shares.length, 4)
  assert.equal(shares[0].count, 2)
  assert.equal(shares[0].share, 0.5)
  assert.equal(shares[1].count, 0)
  assert.equal(shares[3].count, 1)
})

/* ─────────────────────────── per-session opt-in ─────────────────────────── */

test('tools are off by default and the command enables one session only', () => {
  const harness = createHarness()
  try {
    assert.equal(isEnabled(harness, 'session-a'), false)
    assert.equal(harness.commands.has('emotional-memory'), true)

    const status = runCommand(harness, 'session-a', ' status ')
    assert.equal(status.kind, 'success')
    assert.match(status.text, /OFF/)

    const on = runCommand(harness, 'session-a', 'on')
    assert.equal(on.kind, 'success')
    assert.equal(isEnabled(harness, 'session-a'), true)
    assert.equal(isEnabled(harness, 'session-b'), false)

    const off = runCommand(harness, 'session-a', 'off')
    assert.equal(off.kind, 'success')
    assert.equal(isEnabled(harness, 'session-a'), false)

    runCommand(harness, 'session-a', 'on')
    const stats = runCommand(harness, 'session-a', 'stats')
    assert.equal(stats.kind, 'success')
    assert.match(stats.text, /memories: 0/)
    assert.match(stats.text, /ON/)

    assert.equal(runCommand(harness, 'session-a', 'nonsense').kind, 'error')
  } finally {
    harness.dispose()
  }
})

test('companion-mode prompt applies only while the session is enabled', () => {
  const harness = createHarness()
  try {
    const agent = harness.makeAgent('session-chat')
    harness.emit('agent/created', { agent })
    const section = harness.sections.find(entry => entry.name === 'emotional-memory:chat-mode')
    assert.ok(section, 'a per-agent chat-mode section must be installed')
    assert.equal(section.order, 25)
    assert.equal(section.text(), '')

    runCommand(harness, 'session-chat', 'on')
    assert.match(section.text(), /conversation-first session/)
    assert.match(section.text(), /像微信聊天/)
    assert.match(section.text(), /最近 5–10 条用户消息/)
    assert.match(section.text(), /不突然打比方/)
    assert.match(section.text(), /不表达针对用户的负面情绪/)
    assert.match(section.text(), /主人\/宝\/亲爱的/)
    assert.match(section.text(), /这是我们第一次聊天/)
    assert.match(section.text(), /如果愿意的话，想聊点什么都可以~/)
    assert.match(section.text(), /Use this self-introduction verbatim/)
    assert.match(section.text(), /do not add another name question/)
    assert.match(section.text(), /大肥鱼/)
    assert.match(section.text(), /store_memory/)
    assert.match(section.text(), /Mandatory memory capture/)
    assert.match(section.text(), /1-3 concise atomic memories/)
    assert.match(section.text(), /Never store greetings/)
    assert.match(section.text(), /Err on the side of remembering|prefer storing one short fact/)
    assert.match(section.text(), /explicitly asks/)
    assert.equal(section.text().includes('session-chat'), false, 'prompt text must not leak the session id')

    // A different session keeps its own empty policy.
    const other = harness.makeAgent('session-other')
    harness.emit('agent/created', { agent: other })
    const otherSection = harness.sections.find(entry => entry.name === 'emotional-memory:chat-mode'
      && entry !== section)
    assert.ok(otherSection)
    assert.equal(otherSection.text(), '')

    runCommand(harness, 'session-chat', 'off')
    assert.equal(section.text(), '')
  } finally {
    harness.dispose()
  }
})

test('intro style, assistant name, and name choices are configurable', () => {
  const harness = createHarness({
    intro_style: 'playful',
    assistant_name: '阿记',
    ask_user_name: 'never',
    allow_assistant_rename: false,
  })
  try {
    const agent = harness.makeAgent('session-style')
    harness.emit('agent/created', { agent })
    runCommand(harness, 'session-style', 'on')
    const section = harness.sections.find(entry => entry.name === 'emotional-memory:chat-mode')
    assert.ok(section)
    const text = section.text()
    assert.match(text, /a little playful/)
    assert.match(text, /阿记/)
    assert.match(text, /Do not ask for the user's name/)
    assert.equal(text.includes('Invite the user to tell you what to call them'), false)
    assert.equal(text.includes('give you a name'), false)
  } finally {
    harness.dispose()
  }
})

test('custom intro text replaces the built-in style guidance', () => {
  const harness = createHarness({
    intro_style: 'custom',
    intro_text: '嗨，我是自定义开场白，先陪你聊聊再谈别的。',
  })
  try {
    const agent = harness.makeAgent('session-custom')
    harness.emit('agent/created', { agent })
    runCommand(harness, 'session-custom', 'on')
    const section = harness.sections.find(entry => entry.name === 'emotional-memory:chat-mode')
    assert.ok(section)
    assert.match(section.text(), /嗨，我是自定义开场白/)
    assert.doesNotMatch(section.text(), /Warm and attentive, like a considerate friend/)
  } finally {
    harness.dispose()
  }
})

test('exact duplicate is rejected and returns the existing id', async () => {
  const harness = createHarness()
  try {
    const content = '用户喜欢喝咖啡'
    const first = await callTool(harness, 'store_memory', { content, valence: 0.5, arousal: 0.3, importance: 0.6 }, 's1')
    const second = await callTool(harness, 'store_memory', { content, valence: 0.5, arousal: 0.3, importance: 0.6 }, 's1')
    assert.equal(first.stored, true)
    assert.equal(second.stored, false)
    assert.equal(second.reason, 'exact_duplicate')
    assert.equal(second.id, first.id)
    assert.equal(second.duplicate_of, first.id)
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 1)
  } finally {
    harness.dispose()
  }
})

test('near duplicate is rejected against an existing longer memory', async () => {
  const harness = createHarness()
  try {
    const first = await callTool(harness, 'store_memory', {
      content: '用户喜欢喝咖啡，尤其是早上',
      valence: 0.5,
      arousal: 0.3,
      importance: 0.6,
    }, 's1')
    const second = await callTool(harness, 'store_memory', {
      content: '用户喜欢喝咖啡',
      valence: 0.5,
      arousal: 0.3,
      importance: 0.6,
    }, 's1')
    assert.equal(first.stored, true)
    assert.equal(second.stored, false)
    assert.match(second.reason, /^near_duplicate/)
    assert.equal(second.duplicate_of, first.id)
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 1)
  } finally {
    harness.dispose()
  }
})

test('near duplicate can be disabled with configuration', async () => {
  const harness = createHarness({ near_duplicate: false })
  try {
    const first = await callTool(harness, 'store_memory', { content: '用户喜欢喝咖啡，尤其是早上', valence: 0.5, arousal: 0.3, importance: 0.6 }, 's1')
    const second = await callTool(harness, 'store_memory', { content: '用户喜欢喝咖啡', valence: 0.5, arousal: 0.3, importance: 0.6 }, 's1')
    assert.equal(first.stored, true)
    assert.equal(second.stored, true)
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 2)
  } finally {
    harness.dispose()
  }
})

test('trivial greetings and transient questions are not stored', async () => {
  const harness = createHarness()
  try {
    const greeting = await callTool(harness, 'store_memory', { content: '你好', valence: 0.5, arousal: 0.5, importance: 0.5 }, 's1')
    assert.equal(greeting.stored, false)
    assert.match(greeting.reason, /^trivial/)

    const timeQuestion = await callTool(harness, 'store_memory', { content: '现在几点了？', valence: 0, arousal: 0, importance: 0.5 }, 's1')
    assert.equal(timeQuestion.stored, false)
    assert.match(timeQuestion.reason, /^trivial/)

    const fact = await callTool(harness, 'store_memory', { content: '我们下班很晚', valence: 0, arousal: 0, importance: 0.6 }, 's1')
    assert.equal(fact.stored, true)
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 1)
  } finally {
    harness.dispose()
  }
})

test('the per-turn quota resets when a new recall round starts', async () => {
  const harness = createHarness({ max_stores_per_turn: 2 })
  try {
    const storeFact = content => callTool(harness, 'store_memory', { content, valence: 0, arousal: 0, importance: 0.5 }, 's1')
    assert.equal((await storeFact('用户喜欢喝咖啡')).stored, true)
    assert.equal((await storeFact('用户喜欢跑步')).stored, true)
    const blocked = await storeFact('用户喜欢旅行')
    assert.equal(blocked.stored, false)
    assert.match(blocked.reason, /^turn_quota/)

    await callTool(harness, 'recall_memories', { query_valence: 0, query_arousal: 0 }, 's1')
    const afterRecall = await storeFact('用户喜欢看电影')
    assert.equal(afterRecall.stored, true)
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 3)
  } finally {
    harness.dispose()
  }
})

test('invalid configuration and arguments fail loudly', async () => {
  assert.throws(() => createHarness({ top_k_default: 0 }), /top_k_default/)
  assert.throws(() => createHarness({ importance_floor: 0.9, importance_ceiling: 0.5 }), /importance_floor/)
  assert.throws(() => createHarness({ intro_style: 'shy' }), /intro_style/)
  assert.throws(() => createHarness({ assistant_name: '' }), /assistant_name/)
  assert.throws(() => createHarness({ ask_user_name: 'always' }), /ask_user_name/)
  assert.throws(() => createHarness({ max_stores_per_turn: 0 }), /max_stores_per_turn/)
  assert.throws(() => createHarness({ min_memory_chars: 0 }), /min_memory_chars/)
  assert.throws(() => createHarness({ near_duplicate_threshold: 0.1 }), /near_duplicate_threshold/)
  const harness = createHarness()
  try {
    await assert.rejects(
      callTool(harness, 'store_memory', { content: 'x', valence: 2, arousal: 0.5, importance: 0.5 }, 's'),
      /valence/,
    )
    await assert.rejects(
      callTool(harness, 'rate_memory', { memory_ids: ['x'], felt: 2, useful: 0 }, 's'),
      /felt/,
    )
  } finally {
    harness.dispose()
  }
})

/* ─────────────────────────────── storage ───────────────────────────────── */

test('store_memory persists a complete row with a SHA-256 content hash', async () => {
  const harness = createHarness()
  try {
    const content = '用户喜欢在雨天散步，但讨厌潮湿的鞋子。'
    const id = await store(harness, 's1', { content, valence: -0.4, arousal: 0.6, importance: 0.7 })
    const row = harness.db.prepare('SELECT * FROM memories WHERE id = ?').get(id)
    assert.equal(row.content, content)
    assert.equal(row.content_hash, sha256Hex(content))
    assert.equal(row.importance, 0.7)
    assert.equal(row.importance_initial, 0.7)
    assert.equal(row.recall_count, 0)
    assert.equal(row.last_recalled_at, null)
    assert.equal(row.last_intruded_at, null)
  } finally {
    harness.dispose()
  }
})

test('recall ranks by score, returns memory_ids, and refreshes recall bookkeeping', async () => {
  const harness = createHarness()
  try {
    const positive = await store(harness, 's1', { content: '今天心情很好', valence: 0.9, arousal: 0.8, importance: 0.9 })
    const negative = await store(harness, 's1', { content: '今天心情很差', valence: -0.9, arousal: 0.2, importance: 0.4 })
    const result = await callTool(harness, 'recall_memories', {
      query_valence: 0.9,
      query_arousal: 0.7,
      top_k: 2,
      channel: 'cue',
    }, 's1')

    assert.equal(result.channel, 'cue')
    assert.equal(result.memories.length, 2)
    assert.equal(result.memories[0].id, positive)
    assert.equal(result.memories[1].id, negative)
    assert.equal(result.memories[0].content, '今天心情很好')
    assert.deepEqual(result.memory_ids, [positive, negative])
    assert.equal(result.skipped_integrity, 0)
    assert.equal(result.intrusion.sampled, false)
    assert.ok(result.memories[0].score > result.memories[1].score)

    const rows = plainRows(harness.db.prepare('SELECT id, recall_count, last_recalled_at FROM memories ORDER BY id').all())
    for (const row of rows) {
      assert.equal(row.recall_count, 1)
      assert.ok(typeof row.last_recalled_at === 'number')
    }
  } finally {
    harness.dispose()
  }
})

test('integrity check skips a tampered row and logs a warning', async () => {
  const harness = createHarness()
  try {
    const id = await store(harness, 's1', { content: 'original', valence: 0.5, arousal: 0.5, importance: 0.8 })
    harness.db.prepare('UPDATE memories SET content = ? WHERE id = ?').run('tampered', id)

    const result = await callTool(harness, 'recall_memories', { query_valence: 0.5, query_arousal: 0.5 }, 's1')
    assert.equal(result.skipped_integrity, 1)
    assert.equal(result.memories.length, 0)
    assert.equal(result.memory_ids.length, 0)
    assert.equal(harness.warnings.length, 1)
    assert.match(harness.warnings[0].message, /integrity check failed/)
    assert.match(String(harness.warnings[0].args[0]), new RegExp(id))

    // The tampered row must not have been counted as recalled.
    const row = harness.db.prepare('SELECT recall_count FROM memories WHERE id = ?').get(id)
    assert.equal(row.recall_count, 0)
  } finally {
    harness.dispose()
  }
})

test('active intrusion samples one below-top-k memory and honors the cooldown', async () => {
  const harness = createHarness({ top_k_default: 1, intrude_base_prob: 1 })
  const originalRandom = Math.random
  try {
    const first = await store(harness, 's1', { content: 'first', valence: 0.5, arousal: 0.5, importance: 0.9 })
    const second = await store(harness, 's1', { content: 'second', valence: 0.5, arousal: 0.5, importance: 0.5 })

    Math.random = () => 0 // force the probability check and the weighted pick
    const round1 = await callTool(harness, 'recall_memories', {
      query_valence: 0.5,
      query_arousal: 0.5,
      top_k: 1,
      channel: 'intrude',
    }, 's1')
    assert.equal(round1.memories.length, 2)
    assert.equal(round1.memories[0].sampled, false)
    assert.equal(round1.memories[1].sampled, true)
    assert.equal(round1.intrusion.sampled, true)
    assert.ok(round1.intrusion.probability > 0)
    assert.deepEqual(new Set(round1.memory_ids), new Set([first, second]))

    const sampledId = round1.memories[1].id
    const cooldown = harness.db.prepare('SELECT last_intruded_at FROM memories WHERE id = ?').get(sampledId)
    assert.ok(typeof cooldown.last_intruded_at === 'number')

    const round2 = await callTool(harness, 'recall_memories', {
      query_valence: 0.5,
      query_arousal: 0.5,
      top_k: 1,
      channel: 'intrude',
    }, 's1')
    assert.equal(round2.memories.length, 1)
    assert.equal(round2.intrusion.sampled, false)
  } finally {
    Math.random = originalRandom
    harness.dispose()
  }
})

test('human rating rewrites only importance and records user-source feedback', async () => {
  const harness = createHarness()
  try {
    const id = await store(harness, 's1', { content: 'keep me', valence: 0.2, arousal: 0.3, importance: 0.5 })

    // "Uncomfortable but useful" must not move importance.
    await callTool(harness, 'recall_memories', { query_valence: 0.2, query_arousal: 0.3 }, 's1')
    const neutral = runCommand(harness, 's1', 'rate -1 1')
    assert.equal(neutral.kind, 'success')
    let row = harness.db.prepare('SELECT content, content_hash, importance FROM memories WHERE id = ?').get(id)
    assert.equal(row.importance, 0.5)

    await callTool(harness, 'recall_memories', { query_valence: 0.2, query_arousal: 0.3 }, 's1')
    const punished = runCommand(harness, 's1', 'rate -1 -1')
    assert.equal(punished.kind, 'success')
    row = harness.db.prepare('SELECT content, content_hash, importance FROM memories WHERE id = ?').get(id)
    assert.equal(row.content, 'keep me')
    assert.equal(row.content_hash, sha256Hex('keep me'))
    assert.ok(Math.abs(row.importance - 0.4505) < 1e-6)

    const events = plainRows(harness.db.prepare(
      "SELECT felt, useful, COUNT(*) AS count FROM feedback_events WHERE source = 'user' GROUP BY felt, useful ORDER BY felt, useful",
    ).all())
    assert.deepEqual(events, [
      { felt: -1, useful: -1, count: 1 },
      { felt: -1, useful: 1, count: 1 },
    ])
    // The legacy mixed-source table is untouched by new human ratings.
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM feedback_stats').get().n, 0)
    const calls = harness.db.prepare("SELECT value FROM plugin_meta WHERE key = 'rate_calls'").get()
    assert.equal(calls.value, '2')
  } finally {
    harness.dispose()
  }
})

test('model rate_memory records ids once, reports missing ids, and never changes importance', async () => {
  const harness = createHarness()
  try {
    const id = await store(harness, 's1', { content: 'dedupe', valence: 0, arousal: 0, importance: 0.5 })
    const result = await callTool(harness, 'rate_memory', { memory_ids: [id, id, 'ghost'], felt: 1, useful: 1 }, 's1')
    assert.equal(result.applied, false)
    assert.equal(result.recorded, 1)
    assert.deepEqual(result.missing, ['ghost'])
    assert.equal(result.updated.length, 0)
    const row = harness.db.prepare('SELECT importance FROM memories WHERE id = ?').get(id)
    assert.equal(row.importance, 0.5)
    const events = harness.db.prepare("SELECT COUNT(*) AS n FROM feedback_events WHERE source = 'model'").get()
    assert.equal(events.n, 1)
  } finally {
    harness.dispose()
  }
})

test('approval shrinks sparse human feedback and has a neutral prior', () => {
  const empty = approvalFromCounts(0, 0)
  assert.equal(empty.samples, 0)
  assert.equal(empty.raw, 0.5)
  assert.equal(empty.used, 0.5)

  const one = approvalFromCounts(1, 0)
  assert.ok(Math.abs(one.raw - 2 / 3) < 1e-12)
  assert.ok(Math.abs(one.used - (0.5 + (2 / 3 - 0.5) * (1 / 6))) < 1e-12)

  const ten = approvalFromCounts(10, 0)
  assert.ok(Math.abs(ten.raw - 11 / 12) < 1e-12)
  assert.ok(Math.abs(ten.used - (0.5 + (11 / 12 - 0.5) * (10 / 15))) < 1e-12)

  const negative = approvalFromCounts(0, 3)
  assert.ok(Math.abs(negative.raw - 1 / 5) < 1e-12)
  assert.ok(negative.used < 0.5)
})

test('human reply feedback is one rating per message and drives approval', () => {
  const harness = createHarness()
  try {
    assert.equal(runCommand(harness, 's1', 'reply 1 msg-1').kind, 'success')
    assert.deepEqual(plainRows(harness.db.prepare(
      'SELECT helpful FROM reply_feedback WHERE session_id = ? ORDER BY message_id',
    ).all('s1')), [{ helpful: 1 }])

    // Re-rating the same message replaces its value instead of adding a row.
    assert.equal(runCommand(harness, 's1', 'reply -1 msg-1').kind, 'success')
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM reply_feedback').get().n, 1)
    assert.deepEqual(plainRows(harness.db.prepare(
      'SELECT helpful FROM reply_feedback WHERE session_id = ? ORDER BY message_id',
    ).all('s1')), [{ helpful: -1 }])

    assert.equal(runCommand(harness, 's1', 'reply 1 msg-2').kind, 'success')
    assert.equal(runCommand(harness, 's1', 'reply 1 msg-3').kind, 'success')
    const stats = runCommand(harness, 's1', 'stats')
    assert.equal(stats.kind, 'success')
    assert.match(stats.text, /human approval: 2 helpful \/ 1 not/)
    assert.match(stats.text, /samples 3/)
    assert.equal(runCommand(harness, 's1', 'reply 2 msg-4').kind, 'error')
    assert.equal(runCommand(harness, 's1', 'reply 1').kind, 'error')
  } finally {
    harness.dispose()
  }
})

test('human approval is injected into the companion prompt only after three ratings', () => {
  const harness = createHarness()
  try {
    const agent = harness.makeAgent('session-approval')
    harness.emit('agent/created', { agent })
    runCommand(harness, 'session-approval', 'on')
    const section = harness.sections.find(entry => entry.name === 'emotional-memory:chat-mode')
    assert.ok(section)
    assert.equal(section.text().includes('Relationship note'), false)

    runCommand(harness, 'session-approval', 'reply 1 msg-a')
    runCommand(harness, 'session-approval', 'reply 1 msg-b')
    assert.equal(section.text().includes('Relationship note'), false)
    runCommand(harness, 'session-approval', 'reply 1 msg-c')
    assert.equal(section.text().includes('Relationship note'), false)

    for (const suffix of ['d', 'e', 'f', 'g', 'h', 'i', 'j']) {
      runCommand(harness, 'session-approval', `reply 1 msg-${suffix}`)
    }
    assert.match(section.text(), /10 of 10 rated replies as helpful/)
    assert.match(section.text(), /Keep the current warm/)
  } finally {
    harness.dispose()
  }
})

test('empty recall is reported distinctly from no recall at all', async () => {
  const harness = createHarness()
  try {
    const before = runCommand(harness, 's1', 'rate -1 1')
    assert.equal(before.kind, 'error')
    assert.match(before.text, /还没有召回记录/)

    const recall = await callTool(harness, 'recall_memories', { query_valence: 0, query_arousal: 0 }, 's1')
    assert.deepEqual(recall.memory_ids, [])
    const row = harness.db.prepare('SELECT memory_ids FROM last_recall WHERE session_id = ?').get('s1')
    assert.ok(row, 'an empty recall must still be recorded so the UI can explain it')
    assert.deepEqual(JSON.parse(row.memory_ids), [])

    const after = runCommand(harness, 's1', 'rate -1 1')
    assert.equal(after.kind, 'error')
    assert.match(after.text, /没有命中任何记忆/)
  } finally {
    harness.dispose()
  }
})

test('the rating command consumes the last recall round once', async () => {
  const harness = createHarness()
  try {
    const id = await store(harness, 's1', { content: 'rate me', valence: -0.4, arousal: 0.6, importance: 0.5 })
    const recall = await callTool(harness, 'recall_memories', {
      query_valence: -0.4,
      query_arousal: 0.6,
      top_k: 1,
      channel: 'cue',
    }, 's1')

    const last = harness.db.prepare('SELECT memory_ids FROM last_recall WHERE session_id = ?').get('s1')
    assert.ok(last, 'recall must persist the last round for the Web button')
    assert.deepEqual(JSON.parse(last.memory_ids), recall.memory_ids)

    const rated = runCommand(harness, 's1', 'rate -1 1')
    assert.equal(rated.kind, 'success')
    assert.match(rated.text, /已回写 1 条记忆/)
    const row = harness.db.prepare('SELECT importance FROM memories WHERE id = ?').get(id)
    assert.equal(row.importance, 0.5)

    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM last_recall').get().n, 0)
    const again = runCommand(harness, 's1', 'rate -1 1')
    assert.equal(again.kind, 'error')
    assert.match(again.text, /还没有召回记录/)

    assert.equal(runCommand(harness, 's1', 'rate 2 0').kind, 'error')
    assert.equal(runCommand(harness, 's1', 'rate -1').kind, 'error')
  } finally {
    harness.dispose()
  }
})

test('model rate_memory does not consume the pending human recall round', async () => {
  const harness = createHarness()
  try {
    const id = await store(harness, 's1', { content: 'tool rate', valence: 0.2, arousal: 0.2, importance: 0.5 })
    await callTool(harness, 'recall_memories', { query_valence: 0.2, query_arousal: 0.2, top_k: 1 }, 's1')
    await callTool(harness, 'rate_memory', { memory_ids: [id], felt: -1, useful: -1 }, 's1')
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM last_recall').get().n, 1)
    const row = harness.db.prepare('SELECT importance FROM memories WHERE id = ?').get(id)
    assert.equal(row.importance, 0.5)

    const human = runCommand(harness, 's1', 'rate -1 1')
    assert.equal(human.kind, 'success')
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS n FROM last_recall').get().n, 0)
  } finally {
    harness.dispose()
  }
})
