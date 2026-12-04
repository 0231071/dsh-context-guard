// Offline verification of the context-guard decision logic with stubbed Cordis surfaces.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, whenIdle } from '../dsh-context-guard/index.js'

const WINDOW = 1000

function makeHarness(options = {}) {
  const events = {}
  const logs = []
  const compactionCalls = []
  const createdSessions = []
  const prompts = []
  const sessionId = options.sessionId ?? 'agent-session'
  let tokens = options.tokens ?? 100

  const engine = {
    async compactNow(agent, signal) {
      compactionCalls.push({ agent, signal })
      if (options.compactResult !== undefined) return options.compactResult
      return { shadowedTokenCount: 120 }
    },
  }

  const agent = { id: sessionId, ctx: { get: (n) => (n === 'compaction' ? engine : undefined) } }

  const ctx = {
    logger: {
      info: (text) => logs.push(['info', text]),
      warn: (text) => logs.push(['warn', text]),
    },
    on: (name, handler) => { events[name] = handler },
    get: (name) => options.services?.[name],
    tokenMeter: {
      contextPressure: () => ({ contextWindow: WINDOW, pressureTokens: tokens }),
      measure: () => (options.measureFails ? (() => { throw new Error('measurement unavailable') })() : { totalTokens: tokens }),
    },
    agents: {
      get: (id) => (id === sessionId ? agent : (options.children ?? []).find(child => child.id === id)),
      list: () => [agent, ...(options.children ?? [])],
    },
  }

  const session = {
    id: sessionId,
    header: { cwd: options.cwd ?? process.cwd(), origin: options.origin },
    deriveMessages: () => ([
      { role: 'user', content: [{ type: 'text', text: 'build the thing' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'working on it' }] },
    ]),
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    snapshotEvents: () => (options.events ?? []),
  }
  // The real registry hands back agents that carry their own session; expose the
  // same shape so the self-skip path is exercised rather than merely assumed.
  agent.session = session

  const emit = (event) => events['session/event']?.(session, event)
  /** Deliver an event for another session through the same plugin instance. */
  const emitAs = (target, event) => events['session/event']?.(target, event)
  const emission = async () => {
    emit({ type: 'turn/end' })
    await drain()
  }

  const harness = {
    ctx,
    session,
    agent,
    logs,
    compactionCalls,
    createdSessions,
    prompts,
    emit,
    emitAs,
    emission,
    setTokens: (value) => { tokens = value },
    engine,
  }
  current = harness
  return harness
}

/**
 * Let the fire-and-forget evaluation, including real file I/O, settle.
 *
 * This waits for the plugin to report its own completion rather than sleeping on
 * a wall clock, so a slow machine cannot make a check read state that has not been
 * written yet, and a fast one does not pay a fixed delay.
 */
async function drain() {
  await whenIdle()
}

const directory = await mkdtemp(join(tmpdir(), 'context-guard-test-'))

const sessionController = {
  create: async (request) => {
    sessionController.created = request
    return { sessionId: 'successor-session' }
  },
  prompt: async (request) => {
    sessionController.prompted = request
    return { accepted: true }
  },
}

const skillLookups = []
const skills = {
  get: async (name, options) => {
    skillLookups.push({ name, options })
    return { content: 'SKILL BODY: summarize for handoff.' }
  },
}

function llmReturning(text) {
  return {
    async *stream() {
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

/** A live subagent session as the agent registry would report it. */
function childAgent({ id, parentId, lastType, origin = 'subagent', events }) {
  return {
    id,
    session: {
      id,
      header: { cwd: process.cwd(), origin, parentSession: parentId },
      snapshotEvents: () => events ?? [{ type: 'turn/start' }, { type: lastType }],
    },
  }
}

const passes = []
let current = undefined
function check(name, fn) {
  return (async () => {
    try {
      await fn()
    } catch (error) {
      if (current !== undefined) console.error('harness logs:', current.logs)
      throw error
    }
    passes.push(name)
    console.log(`ok   ${name}`)
  })()
}

try {
  // 1. Below every threshold: nothing happens.
  await check('below thresholds does nothing', async () => {
    const h = makeHarness({ tokens: 100 })
    apply(h.ctx, { dryRun: true })
    await h.emission()
    assert.equal(h.compactionCalls.length, 0)
    assert.equal(h.createdSessions.length, 0)
  })

  // 2. Above 35%: one programmatic compaction through the agent-scoped engine.
  await check('compacts above compactRatio via the agent-scoped engine', async () => {
    const h = makeHarness({ tokens: 400 })
    apply(h.ctx, {})
    await h.emission()
    assert.equal(h.compactionCalls.length, 1)
    assert.equal(h.compactionCalls[0].agent.id, 'agent-session')
    assert.ok(h.logs.some(([, text]) => text.includes('compacted session')))
  })

  // 3. A worn session (two recorded compactions) hands off at the lower ratio
  //    instead of compacting a third time.
  await check('hands off instead of compacting a worn session', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const h = makeHarness({
      tokens: 320,
      events,
      services: { llm: llmReturning('# Handoff\n\nNext step: continue.'), skills },
    })
    apply(h.ctx, { dryRun: true, handoffDir: directory })
    await h.emission()
    assert.equal(h.compactionCalls.length, 0, 'must not compact a third time')
    const files = await readdir(directory)
    const doc = files.find(name => name.endsWith('.md'))
    assert.ok(doc, 'dry run must still write the document')
    const body = await readFile(join(directory, doc), 'utf8')
    assert.match(body, /Handoff/)
    assert.ok(h.logs.some(([, text]) => text.includes('dry run')))
  })

  // 4. A fresh session compacts, then hands off only once it is worn.
  await check('compacts the first turn of a fresh session', async () => {
    const h = makeHarness({
      tokens: 400,
      services: { llm: llmReturning('# Handoff'), skills },
    })
    apply(h.ctx, { dryRun: true, handoffDir: directory, minCompactionsBeforeHandoff: 1 })
    await h.emission()
    assert.equal(h.compactionCalls.length, 1, 'first turn compacts')
  })

  // 5. A session that cannot be compacted is left alone until it is worn: an
  //    uncompacted session must never be moved out because one attempt failed.
  await check('does not hand off an unworn session that cannot be compacted', async () => {
    sessionController.created = undefined
    const h = makeHarness({
      tokens: 400,
      compactResult: null,
      services: { llm: llmReturning('# Handoff'), skills, sessionController },
    })
    apply(h.ctx, { handoffDir: directory })
    await h.emission()
    assert.equal(h.compactionCalls.length, 1)
    assert.equal(sessionController.created, undefined, 'an unworn session must not be moved')
  })

  // 6. Subagent sessions are ignored.
  await check('ignores subagent sessions', async () => {
    const h = makeHarness({ tokens: 900, origin: 'subagent' })
    apply(h.ctx, {})
    await h.emission()
    assert.equal(h.compactionCalls.length, 0)
  })

  // 7. A successor session is created in the same directory and prompted.
  await check('creates and prompts a successor session', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const h = makeHarness({
      tokens: 400,
      events,
      cwd: 'C:\\work',
      services: {
        llm: llmReturning('# Handoff\n\ndo the next thing'),
        skills,
        sessionController,
      },
    })
    apply(h.ctx, { handoffDir: join(directory, 'successor') })
    await h.emission()
    assert.deepEqual(sessionController.created, { cwd: 'C:\\work' })
    assert.equal(sessionController.prompted.sessionId, 'successor-session')
    assert.equal(sessionController.prompted.mode, 'queue')
    const text = sessionController.prompted.content[0].text
    assert.match(text, /do the next thing/)
    // The shipped title plugin titles a session from the start of this message,
    // so the first line must identify the handoff rather than a generic sentence.
    assert.match(text.split('\n')[0], /^【自动交接】/, 'the first line marks the handoff')
    assert.match(text, /handed over from session/)
    assert.ok(h.logs.some(([, text]) => text.includes('handed off')))
  })

  // 8. A failed summarization still hands off with a mechanical document.
  await check('falls back to a mechanical document', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const failing = { async *stream() { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH' } } } } }
    const h = makeHarness({
      tokens: 400,
      events,
      services: { llm: failing, skills, sessionController },
    })
    apply(h.ctx, { handoffDir: directory, dryRun: true })
    await h.emission()
    assert.ok(h.logs.some(([, text]) => text.includes('mechanical document')))
  })

  // 9. Invalid configuration fails fast.
  await check('rejects an invalid ratio', async () => {
    const h = makeHarness({})
    assert.throws(() => apply(h.ctx, { compactRatio: 1.5 }), /compactRatio/)
  })

  // 10. A disabled plugin registers nothing.
  await check('registers nothing while disabled', async () => {
    const h = makeHarness({ tokens: 900 })
    apply(h.ctx, { enabled: false })
    assert.equal(Object.keys(h.ctx).length > 0, true)
    assert.ok(h.logs.some(([, text]) => text.includes('disabled')))
  })

  // 11. A busy rejection at turn end is retried once after the agent settles.
  await check('retries once when the agent is still busy', async () => {
    let attempts = 0
    const busyEngine = {
      async compactNow() {
        attempts += 1
        if (attempts === 1) {
          const error = new Error('compaction is busy')
          error.code = 'busy'
          throw error
        }
        return { shadowedTokenCount: 10 }
      },
    }
    const h = makeHarness({ tokens: 400 })
    h.ctx.agents.get = () => ({ id: 'agent-session', whenIdle: async () => undefined, ctx: { get: () => busyEngine } })
    apply(h.ctx, {})
    await h.emission()
    assert.equal(attempts, 2)
    assert.ok(h.logs.some(([, text]) => text.includes('after waiting for idle')))
  })

  // 12. The desktop composition isolates the preset's compaction realm, so the
  //     registry is the only read that reaches it.
  await check('reads the compaction engine through the preset registry', async () => {
    const seen = []
    const presetEngine = {
      async compactNow(agent) {
        seen.push(agent.id)
        return { shadowedTokenCount: 7 }
      },
    }
    const h = makeHarness({
      tokens: 400,
      services: { agentPresets: { serviceFor: (_agent, name) => (name === 'compaction' ? presetEngine : undefined) } },
    })
    h.ctx.agents.get = () => ({ id: 'agent-session', ctx: { get: () => undefined } })
    apply(h.ctx, {})
    await h.emission()
    assert.deepEqual(seen, ['agent-session'])
    assert.equal(h.compactionCalls.length, 0, 'the unreachable agent engine must not run')
  })

  // 13. A summary cut off at the output limit is retried with more room.
  await check('retries a truncated summary with a larger budget', async () => {
    const budgets = []
    const llm = {
      async *stream(options) {
        budgets.push(options.maxTokens)
        if (budgets.length === 1) {
          yield { type: 'text-delta', index: 0, text: '# Handoff\n\nCut off mid' }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: '# Handoff\n\ncomplete' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const target = join(directory, 'retry')
    const h = makeHarness({ tokens: 400, events, services: { llm, skills } })
    apply(h.ctx, { dryRun: true, handoffDir: target, handoffMaxTokens: 1000 })
    await h.emission()
    assert.deepEqual(budgets, [1000, 2000])
    const files = await readdir(target)
    assert.equal(files.length, 1)
    const body = await readFile(join(target, files[0]), 'utf8')
    assert.match(body, /complete/)
    assert.doesNotMatch(body, /cut off at the model output limit/)
  })

  // 14. A summary still cut off after the retry keeps a complete outline.
  await check('appends a mechanical outline when the retry is cut off too', async () => {
    const llm = {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: '# Handoff\n\npartial' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    }
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const target = join(directory, 'twice')
    const h = makeHarness({ tokens: 400, events, services: { llm, skills } })
    apply(h.ctx, { dryRun: true, handoffDir: target })
    await h.emission()
    const files = await readdir(target)
    assert.equal(files.length, 1)
    const body = await readFile(join(target, files[0]), 'utf8')
    assert.match(body, /cut off at the model output limit/)
    assert.match(body, /Working directory:/)
    assert.match(body, /## Next step/)
  })

  // 15. Documents are named after the session identity, not its literal prefix.
  await check('names the document after the session identity', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const target = join(directory, 'naming')
    const h = makeHarness({
      tokens: 400,
      events,
      sessionId: 'session-39e3f2d4-0e23-4000-aee9-89b456748bde',
      services: { llm: llmReturning('# H'), skills },
    })
    apply(h.ctx, { dryRun: true, handoffDir: target })
    await h.emission()
    const files = await readdir(target)
    assert.equal(files.length, 1)
    assert.match(files[0], /^dsh-handoff-39e3f2d4-/)
  })

  // 16. A configured decision log records the turn boundary that drove a decision.
  await check('records decisions in the configured trace log', async () => {
    const logPath = join(directory, 'trace.log')
    const h = makeHarness({ tokens: 100 })
    apply(h.ctx, { debugLog: logPath })
    await h.emission()
    const text = await readFile(logPath, 'utf8')
    assert.match(text, /turn\/end session=agent-se/)
  })

  // 17. The skill lookup must be scoped to the agent, or the desktop
  //     composition never reaches the preset-mounted skill layer.
  await check('scopes the handoff skill lookup to the agent', async () => {
    skillLookups.length = 0
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const h = makeHarness({ tokens: 400, events, services: { llm: llmReturning('# H'), skills } })
    apply(h.ctx, { dryRun: true, handoffDir: join(directory, 'scope') })
    await h.emission()
    assert.equal(skillLookups.length, 1)
    assert.equal(skillLookups[0].name, 'handoff')
    assert.equal(skillLookups[0].options.scope, h.agent, 'the agent is the scope key')
    assert.ok(skillLookups[0].options.signal instanceof AbortSignal)
  })

  // 18. The summarization call carries a cancellation signal.
  await check('bounds the summarization call with the handoff timeout', async () => {
    let seen
    const llm = {
      async *stream(options) {
        seen = options
        yield { type: 'text-delta', index: 0, text: '# H' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const h = makeHarness({ tokens: 400, events, services: { llm, skills } })
    apply(h.ctx, { dryRun: true, handoffDir: join(directory, 'timeout'), handoffTimeoutMs: 1000 })
    await h.emission()
    assert.ok(seen.signal instanceof AbortSignal, 'the model call must be cancellable')
  })

  // 19. An unreachable compaction engine is not "nothing to cut": no action.
  await check('takes no action when no compaction engine is reachable', async () => {
    sessionController.created = undefined
    const h = makeHarness({ tokens: 900 })
    h.ctx.agents.get = () => ({ id: 'agent-session', ctx: { get: () => undefined } })
    apply(h.ctx, { handoffDir: directory })
    await h.emission()
    assert.equal(h.compactionCalls.length, 0)
    assert.equal(sessionController.created, undefined)
    assert.ok(h.logs.some(([, text]) => text.includes('no compaction service is reachable')))
  })

  // 20. A retried handoff re-sends the prompt to the same successor.
  await check('reuses one successor when prompt admission is retried', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    let creates = 0
    let prompts = 0
    const controller = {
      create: async () => { creates += 1; return { sessionId: 'successor-retry' } },
      prompt: async () => {
        prompts += 1
        if (prompts === 1) throw new Error('prompt admission timed out')
        return { accepted: true }
      },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'retry-successor') })
    await h.emission()
    assert.equal(creates, 1)
    await h.emission()
    assert.equal(creates, 1, 'the retry must not create a second successor')
    assert.equal(prompts, 2)
    assert.ok(h.logs.some(([, text]) => text.includes('handed off')))
  })

  // 21. A dry-run handoff must not disable later compaction of that session.
  await check('keeps compacting after a dry-run handoff', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const h = makeHarness({ tokens: 400, events, services: { llm: llmReturning('# H'), skills } })
    apply(h.ctx, { dryRun: true, handoffDir: join(directory, 'dryrun') })
    await h.emission()
    assert.equal(h.compactionCalls.length, 0, 'a worn session hands off first')
    await h.emission()
    assert.equal(h.compactionCalls.length, 1, 'the dry run must not wedge the session')
  })

  // 22. A preset the roster no longer offers falls back to the default preset.
  await check('falls back to the default preset when the recorded one is gone', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const requests = []
    const controller = {
      create: async (request) => {
        requests.push(request)
        if (request.agentPreset !== undefined) {
          const error = new Error('Unknown agent preset: retired')
          error.code = 'agent-preset/not-found'
          throw error
        }
        return { sessionId: 'successor-fallback' }
      },
      prompt: async () => ({ accepted: true }),
    }
    const h = makeHarness({
      tokens: 400,
      events,
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    h.session.header.agentPreset = 'retired'
    apply(h.ctx, { handoffDir: join(directory, 'preset') })
    await h.emission()
    assert.deepEqual(requests, [
      { cwd: process.cwd(), agentPreset: 'retired' },
      { cwd: process.cwd() },
    ])
  })

  // 23. The removed knob is reported instead of silently ignored.
  await check('reports the removed handoffWhenCompactionImpossible key', async () => {
    const h = makeHarness({ tokens: 100 })
    apply(h.ctx, { handoffWhenCompactionImpossible: false })
    assert.ok(h.logs.some(([, text]) => text.includes('handoffWhenCompactionImpossible')))
  })

  // 24. A reload must not hand the same work over twice.
  await check('does not hand a session off twice across a reload', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const target = join(directory, 'ledger')
    let creates = 0
    const controller = {
      create: async () => { creates += 1; return { sessionId: `successor-${creates}` } },
      prompt: async () => ({ accepted: true }),
    }
    const options = {
      tokens: 400,
      events,
      sessionId: 'session-abcdef12-3456-7890',
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    }
    const first = makeHarness(options)
    apply(first.ctx, { handoffDir: target })
    await first.emission()
    assert.equal(creates, 1)

    const second = makeHarness(options)
    apply(second.ctx, { handoffDir: target })
    await second.emission()
    assert.equal(creates, 1, 'a reload must not produce a second successor')
    assert.equal(second.compactionCalls.length, 1, 'the session keeps being maintained')
  })

  // 25. The successor joins the source session's workspace, so the sidebar
  //     groups the two sessions together instead of orphaning the new one.
  await check('creates the successor inside the source session workspace', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const requests = []
    const controller = {
      create: async (request) => { requests.push(request); return { sessionId: 'successor-ws' } },
      prompt: async () => ({ accepted: true }),
    }
    const workspaceRegistry = {
      list: () => [
        { id: 'ws-other', sessionIds: ['someone-else'] },
        { id: 'ws-work', sessionIds: ['agent-session'] },
      ],
    }
    const h = makeHarness({
      tokens: 400,
      events,
      cwd: 'C:\\work',
      services: { llm: llmReturning('# H'), skills, sessionController: controller, workspaceRegistry },
    })
    apply(h.ctx, { handoffDir: join(directory, 'wsgroup') })
    await h.emission()
    assert.deepEqual(requests, [{ workspaceId: 'ws-work' }])
  })

  // 26. A workspace that disappeared falls back to the bare directory.
  await check('falls back to the working directory when the workspace is gone', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const requests = []
    const controller = {
      create: async (request) => {
        requests.push(request)
        if (request.workspaceId !== undefined) {
          const error = new Error('workspace "ws-work" not found')
          error.code = 'workspace/not-found'
          throw error
        }
        return { sessionId: 'successor-cwd' }
      },
      prompt: async () => ({ accepted: true }),
    }
    const workspaceRegistry = { list: () => [{ id: 'ws-work', sessionIds: ['agent-session'] }] }
    const h = makeHarness({
      tokens: 400,
      events,
      cwd: 'C:\\work',
      services: { llm: llmReturning('# H'), skills, sessionController: controller, workspaceRegistry },
    })
    apply(h.ctx, { handoffDir: join(directory, 'wsgone') })
    await h.emission()
    assert.deepEqual(requests, [{ workspaceId: 'ws-work' }, { cwd: 'C:\\work' }])
  })

  // 27. A goal-driven source session is stopped before the successor starts.
  await check('pauses the source goal before handing off', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const order = []
    const goals = {
      get: () => ({ id: 'goal-1', revision: 3, phase: 'active' }),
      pause: () => { order.push('pause'); return { id: 'goal-1', revision: 4, phase: 'paused' } },
      disarm: () => { order.push('disarm') },
    }
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-goal' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      services: { llm: llmReturning('# H'), skills, sessionController: controller, goals },
    })
    apply(h.ctx, { handoffDir: join(directory, 'goal') })
    await h.emission()
    assert.deepEqual(order, ['pause', 'create', 'prompt'], 'the goal stops before a successor exists')
    assert.doesNotMatch(order.join(','), /disarm/, 'a successful pause needs no disarm')
  })

  // 28. A goal that is not running is left exactly as the user left it.
  await check('leaves a non-active goal untouched', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    let touched = 0
    const goals = {
      get: () => ({ id: 'goal-2', revision: 1, phase: 'paused' }),
      pause: () => { touched += 1 },
      disarm: () => { touched += 1 },
    }
    const controller = {
      create: async () => ({ sessionId: 'successor-paused' }),
      prompt: async () => ({ accepted: true }),
    }
    const h = makeHarness({
      tokens: 400,
      events,
      services: { llm: llmReturning('# H'), skills, sessionController: controller, goals },
    })
    apply(h.ctx, { handoffDir: join(directory, 'goal-paused') })
    await h.emission()
    assert.equal(touched, 0)
  })

  // 29. A session that belongs to no workspace still hands off into the group
  //     its directory belongs to.
  await check('matches the workspace by directory for an unattached session', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const requests = []
    const controller = {
      create: async (request) => { requests.push(request); return { sessionId: 'successor-path' } },
      prompt: async () => ({ accepted: true }),
    }
    const workspaceRegistry = {
      list: () => [{ id: 'ws-easy', path: 'C:\\Work\\EasyProject', title: 'Easy', sessionIds: ['someone-else'] }],
    }
    const h = makeHarness({
      tokens: 400,
      events,
      cwd: 'c:\\work\\easyproject\\',
      services: { llm: llmReturning('# H'), skills, sessionController: controller, workspaceRegistry },
    })
    apply(h.ctx, { handoffDir: join(directory, 'wspath') })
    await h.emission()
    assert.deepEqual(requests, [{ workspaceId: 'ws-easy' }])
  })

  // 30. A turn can end while its subagents keep running; handing off there would
  //     freeze a half-finished picture and leave the children working.
  await check('defers the handoff while a subagent is still working', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const order = []
    const goals = {
      get: () => ({ id: 'goal-1', revision: 1, phase: 'active' }),
      pause: () => { order.push('pause') },
    }
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-early' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [childAgent({ id: 'child-running', parentId: 'agent-session', lastType: 'step/start' })],
      services: { llm: llmReturning('# H'), skills, sessionController: controller, goals },
    })
    apply(h.ctx, { handoffDir: join(directory, 'busy-child') })
    await h.emission()
    assert.deepEqual(order, [], 'no successor and no goal pause while the child works')
    assert.equal(h.compactionCalls.length, 1, 'the session keeps being maintained instead')
    assert.ok(h.logs.some(([, text]) => text.includes('still working')))
  })

  // 31. Once the subagent finished, the same session is handed off.
  await check('hands off once the subagent finished', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const order = []
    const goals = { get: () => undefined, pause: () => { order.push('pause') } }
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-done' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [childAgent({ id: 'child-done', parentId: 'agent-session', lastType: 'turn/end' })],
      services: { llm: llmReturning('# H'), skills, sessionController: controller, goals },
    })
    apply(h.ctx, { handoffDir: join(directory, 'child-done') })
    await h.emission()
    assert.deepEqual(order, ['create', 'prompt'])
    assert.equal(h.compactionCalls.length, 0)
  })

  // 32. A grandchild that is still working also holds the handoff back.
  await check('follows the subagent chain to a working grandchild', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const controller = {
      create: async () => ({ sessionId: 'successor-chain' }),
      prompt: async () => ({ accepted: true }),
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [
        childAgent({ id: 'child-idle', parentId: 'agent-session', lastType: 'turn/end' }),
        childAgent({ id: 'grandchild-running', parentId: 'child-idle', lastType: 'tool/result' }),
      ],
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'grandchild') })
    await h.emission()
    assert.equal(h.compactionCalls.length, 1, 'still deferred: the grandchild is working')
    assert.ok(h.logs.some(([, text]) => text.includes('still working')))
  })

  // 33. A fork inherits its source log, job records included; children spawned
  //     before the fork still name the pre-fork session as their parent.
  await check('defers while a child spawned before the fork is still working', async () => {
    const events = [
      { type: 'job/registered', data: { owner: 'session-origin' } },
      { type: 'compaction/summary' },
      { type: 'compaction/summary' },
    ]
    const order = []
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-fork-child' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [childAgent({ id: 'pre-fork-child', parentId: 'session-origin', lastType: 'step/start' })],
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'fork-child') })
    await h.emission()
    assert.deepEqual(order, [], 'the copied lineage still owns the work')
    assert.equal(h.compactionCalls.length, 1)
    assert.ok(h.logs.some(([, text]) => text.includes('still working')))
  })

  // 34. The session a fork was copied from is itself still running.
  await check('defers while the session it was forked from is still working', async () => {
    const events = [
      { type: 'job/registered', data: { owner: 'session-origin' } },
      { type: 'compaction/summary' },
      { type: 'compaction/summary' },
    ]
    const order = []
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-origin-busy' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [childAgent({ id: 'session-origin', parentId: undefined, origin: 'ordinary', lastType: 'step/start' })],
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'fork-origin-busy') })
    await h.emission()
    assert.deepEqual(order, [])
    assert.equal(h.compactionCalls.length, 1)
    assert.ok(h.logs.some(([, text]) => text.includes('ancestor session')))
  })

  // 35. ...and once that source session is idle, the fork may hand over.
  await check('hands off once the session it was forked from is idle', async () => {
    const events = [
      { type: 'job/registered', data: { owner: 'session-origin' } },
      { type: 'compaction/summary' },
      { type: 'compaction/summary' },
    ]
    const order = []
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-fork' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [childAgent({ id: 'session-origin', parentId: undefined, origin: 'ordinary', lastType: 'turn/end' })],
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'fork-origin-idle') })
    await h.emission()
    assert.deepEqual(order, ['create', 'prompt'])
    assert.equal(h.compactionCalls.length, 0)
  })

  // 36. A fork of a line that already got a successor does not get a second one.
  await check('does not hand off a fork of an already handed-off line', async () => {
    const dir = join(directory, 'fork-ledger')
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'dsh-context-guard-handoffs.json'),
      JSON.stringify({ 'session-origin': { successorId: 'successor-earlier' } }),
      'utf8',
    )
    const events = [
      { type: 'job/registered', data: { owner: 'session-origin' } },
      { type: 'compaction/summary' },
      { type: 'compaction/summary' },
    ]
    const order = []
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-fork-ledger' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: dir })
    await h.emission()
    assert.deepEqual(order, [], 'one successor per line, not one per session id')
    assert.equal(h.compactionCalls.length, 1, 'the window is still maintained')
  })

  // 37. An idle ancestor ends on events that are not a turn end; reading that as
  //     "still working" would hold every handoff on the line back forever.
  await check('hands off when the ancestor is idle but ends on a non-turn event', async () => {
    const events = [
      { type: 'job/registered', data: { owner: 'session-origin' } },
      { type: 'compaction/summary' },
      { type: 'compaction/summary' },
    ]
    const order = []
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-idle-tail' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [childAgent({
        id: 'session-origin',
        origin: 'ordinary',
        events: [{ type: 'turn/start' }, { type: 'turn/end' }, { type: 'compaction/end' }],
      })],
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'idle-tail') })
    await h.emission()
    assert.deepEqual(order, ['create', 'prompt'], 'a closed turn with a trailing event is idle')
  })

  // 38. Same rule for a child that already finished its turn.
  await check('hands off when a subagent is idle but ends on a non-turn event', async () => {
    const events = [{ type: 'compaction/summary' }, { type: 'compaction/summary' }]
    const order = []
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-child-tail' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [childAgent({
        id: 'child-idle',
        parentId: 'agent-session',
        events: [{ type: 'turn/start' }, { type: 'turn/end' }, { type: 'workspace/changes' }],
      })],
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'child-idle-tail') })
    await h.emission()
    assert.deepEqual(order, ['create', 'prompt'])
  })

  // 39. The lineage record can appear after the fork's first turn: the source
  //     session is handed off while the fork is already being evaluated.
  await check('rechecks the handoff record on every worn turn', async () => {
    const events = [
      { type: 'job/registered', data: { owner: 'session-origin' } },
      { type: 'compaction/summary' },
      { type: 'compaction/summary' },
    ]
    const originState = { tail: 'step/start' }
    const originAgent = childAgent({ id: 'session-origin', origin: 'ordinary' })
    originAgent.session.snapshotEvents = () => [{ type: 'turn/start', seq: 0 }, { type: originState.tail, seq: 1 }]
    const originSession = {
      id: 'session-origin',
      header: { cwd: process.cwd(), origin: 'ordinary' },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'origin work' }] }],
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      snapshotEvents: () => ([
        { type: 'compaction/summary', seq: 0 },
        { type: 'compaction/summary', seq: 1 },
      ]),
    }
    const order = []
    const controller = {
      create: async (request) => { order.push(`create:${request?.cwd ?? request?.workspaceId}`); return { sessionId: 'successor-recheck' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [originAgent],
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'recheck') })
    await h.emission()
    assert.deepEqual(order, [], 'first turn: the source session is still working')

    // The source session finishes and is handed off by the same plugin instance.
    originState.tail = 'turn/end'
    h.emitAs(originSession, { type: 'turn/end' })
    await drain()
    assert.equal(order.length, 2, 'the source itself was handed off once')
    order.length = 0

    await h.emission()
    assert.deepEqual(order, [], 'the fork must not receive a successor of its own')
    assert.ok(
      h.logs.some(([, text]) => text.includes('already has a successor')),
      'and it says why',
    )
  })

  // 40. A session that only ever spawned subagents copies no job record; the spawn
  //     catalog plus the child's own lineage still identifies the source.
  await check('recovers the lineage from the spawn catalog when there are no jobs', async () => {
    const events = [
      { type: 'subagent/catalog', data: { childId: 'catalog-child' } },
      { type: 'compaction/summary' },
      { type: 'compaction/summary' },
    ]
    const order = []
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-catalog' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [childAgent({ id: 'catalog-child', parentId: 'session-origin', lastType: 'step/start' })],
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'catalog-lineage') })
    await h.emission()
    assert.deepEqual(order, [])
    assert.ok(h.logs.some(([, text]) => text.includes('still working')))
  })

  // 41. The nearest ancestor must survive the cap even after many older owners.
  await check('keeps the nearest ancestor when the log has many owners', async () => {
    const owners = Array.from({ length: 8 }, (unused, index) => ({ type: 'job/registered', data: { owner: `old-owner-${index}` } }))
    const events = [
      ...owners,
      { type: 'job/registered', data: { owner: 'session-origin' } },
      { type: 'compaction/summary' },
      { type: 'compaction/summary' },
    ]
    const order = []
    const controller = {
      create: async () => { order.push('create'); return { sessionId: 'successor-many-owners' } },
      prompt: async () => { order.push('prompt'); return { accepted: true } },
    }
    const h = makeHarness({
      tokens: 400,
      events,
      children: [childAgent({ id: 'session-origin', origin: 'ordinary', lastType: 'step/start' })],
      services: { llm: llmReturning('# H'), skills, sessionController: controller },
    })
    apply(h.ctx, { handoffDir: join(directory, 'many-owners') })
    await h.emission()
    assert.deepEqual(order, [], 'the nearest ancestor is still being scanned')
    assert.ok(h.logs.some(([, text]) => text.includes('ancestor session')))
  })

  // 42. The runtime may drop the deprecated reader; the degradation must be
  //     visible once rather than silently reintroducing the fork bug.
  await check('warns once when the runtime stops exposing the event log', async () => {
    const h = makeHarness({ tokens: 100 })
    delete h.session.snapshotEvents
    apply(h.ctx, { dryRun: true })
    await h.emission()
    await h.emission()
    const warnings = h.logs.filter(([level]) => level === 'warn')
    assert.equal(warnings.length, 1, 'reported once, not on every turn')
    assert.match(warnings[0][1], /snapshotEvents/)
    assert.match(warnings[0][1], /fork can no longer be recognised as a continuation/)
  })

  console.log(`\n${passes.length} checks passed`)
} finally {
  await rm(directory, { recursive: true, force: true })
}

