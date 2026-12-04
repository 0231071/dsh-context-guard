/**
 * Context guard — a per-turn context-window watchdog for the Host half.
 *
 * After every finished turn it reads the measured context pressure of that
 * session. Above `compactRatio` it compacts the conversation through the
 * programmatic `/compact` path; once a session has already been compacted
 * `minCompactionsBeforeHandoff` times, the lower `handoffRatio` takes over and
 * the work is handed to a fresh session in the same working directory instead
 * of compressing the wear-out history again.
 *
 * No Harness package is imported: every capability used here is reached through
 * a Cordis service on the plugin context, so the bundle installs as a linked
 * local directory without resolving the installation's package graph.
 */

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename, dirname, resolve } from 'node:path'

/** Services that must exist on the host plane before this feature can act. */
export const inject = ['agents', 'tokenMeter']

/** Every accepted configuration field and its default. */
const DEFAULTS = {
  enabled: true,
  compactRatio: 0.35,
  handoffRatio: 0.30,
  minCompactionsBeforeHandoff: 2,
  compactTimeoutMs: 300_000,
  handoffTimeoutMs: 300_000,
  handoffMaxTokens: 8_000,
  handoffSkill: 'handoff',
  handoffDir: '',
  includeHandoffDocInline: true,
  dryRun: false,
  debugLog: '',
}

/** Fallback handoff instructions when the configured skill is unavailable. */
const FALLBACK_HANDOFF_INSTRUCTIONS = `Write a handoff document that lets a fresh agent continue this work with no access to this conversation.
Include the goal and current state, decisions with their reasons, exact file paths and commands that matter, errors already fixed, and the single next step.
Reference existing artifacts (plans, specs, commits, diffs) by path instead of copying them.
Redact secrets, credentials, and personal data.`

/** How long to wait for a turn's agent to settle before retrying once. */
const IDLE_WAIT_MS = 5_000

/** Reported on activation so a trace identifies which build is live. */
const VERSION = '0.2.6'

/** Largest output budget a truncated summarization retries with. */
const HANDOFF_TOKEN_CEILING = 32_000

/** Most distinct ancestor ids recovered from one log before the scan stops. */
const MAX_ANCESTORS = 8

/** Reported once when the runtime stops exposing the deprecated event log. */
const NO_EVENT_LOG = 'this runtime does not expose session.snapshotEvents(); compaction counts '
  + 'restart at zero and a fork can no longer be recognised as a continuation'

/** Reported once when the event log exists but cannot be read. */
const NO_EVENT_LOG_FAILED = 'reading the session event log failed; compaction counts restart at '
  + 'zero and a fork can no longer be recognised as a continuation'

/** Evaluations started here and not finished yet, so a caller can wait for them. */
const inFlight = new Set()

/**
 * Resolve once every evaluation this plugin started has settled.
 *
 * The `session/event` handler deliberately does not hand its promise back — the
 * host must never wait on a handoff, which can take minutes — so this is how the
 * offline tests observe completion instead of sleeping on a wall clock. Nothing in
 * the running plugin calls it.
 *
 * @param timeoutMs - how long to wait before reporting the leftovers.
 * @returns a promise resolving when no evaluation is running.
 */
export async function whenIdle(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (inFlight.size > 0) {
    if (Date.now() > deadline) {
      throw new Error(`${inFlight.size} context-guard evaluation(s) did not settle in ${timeoutMs}ms`)
    }
    await Promise.race([
      Promise.allSettled([...inFlight]),
      new Promise((resolve) => { setTimeout(resolve, 25).unref() }),
    ])
  }
}

/** The extra framing appended after the skill instructions. */
const HANDOFF_RULES = `Rules for this document:
- Output ONLY the handoff document as Markdown. Do not call tools, do not ask questions, and do not mention this instruction or that the context was compressed.
- Another agent starts a new session in the same working directory; the document is the only thing it receives.
- Preserve exact paths, commands, error strings, identifiers, and numbers.
- List the skills the next agent should load, when that helps it continue.
- End with a single concrete next action.`

/**
 * Activate the watchdog for this profile.
 * @param ctx - plugin context carrying the injected Harness services.
 * @param config - row configuration from `cordis.patch.yml`.
 */
export function apply(ctx, config) {
  const policy = resolvePolicy(ctx, config)
  if (!policy.enabled) {
    ctx.logger.info('context-guard: disabled by configuration')
    return
  }

  /** Per-session bookkeeping; a derived cache over the session log. */
  const states = new Map()
  /** Diagnostics already reported once. */
  const warned = new Set()

  ctx.logger.info(
    `context-guard ${VERSION}: watching turns (compact above ${percent(policy.compactRatio)}, `
    + `hand off at ${percent(policy.handoffRatio)} after ${policy.minCompactionsBeforeHandoff} compaction(s)`
    + `${policy.dryRun ? ', dry run' : ''})`,
  )
  trace(`activated v${VERSION}`)
  trace(
    `policy: compact>${percent(policy.compactRatio)} handoff>=${percent(policy.handoffRatio)}`
    + ` minCompactions=${policy.minCompactionsBeforeHandoff} dryRun=${policy.dryRun}`,
  )
  trace(
    'services:'
    + ` llm=${ctx.get('llm') !== undefined}`
    + ` skills=${ctx.get('skills') !== undefined}`
    + ` sessionController=${ctx.get('sessionController') !== undefined}`
    + ` compaction=${ctx.get('compaction') !== undefined}`
    + ` workspaceRegistry=${ctx.get('workspaceRegistry') !== undefined}`
    + ` goals=${ctx.get('goals') !== undefined}`,
  )

  /**
   * Append one diagnostic line to the configured debug log.
   * @param line - diagnostic text.
   */
  function trace(line) {
    if (policy.debugLog.length === 0) return
    void appendFile(policy.debugLog, `${new Date().toISOString()} ${line}\n`).catch(() => {})
  }

  ctx.on('session/event', (session, event) => {
    if (event.type === 'compaction/summary') {
      stateOf(session).observedCompactions += 1
      return
    }
    if (event.type !== 'turn/end') return
    trace(`turn/end session=${shortId(session.id)} origin=${session.header.origin ?? 'ordinary'}`)
    const running = evaluate(session)
      .catch((error) => {
        warn(ctx, session, `evaluation failed: ${messageOf(error)}`)
        trace(`evaluation failed: ${messageOf(error)}`)
      })
      .finally(() => { inFlight.delete(running) })
    inFlight.add(running)
  })

  function stateOf(session) {
    let state = states.get(session.id)
    if (state === undefined) {
      state = {
        busy: false,
        hydrated: false,
        handedOff: false,
        successorId: undefined,
        promptRequestId: undefined,
        failures: 0,
        observedCompactions: 0,
      }
      states.set(session.id, state)
    }
    return state
  }

  /**
   * Adopt the durable handoff record on first sight of a session, so a reload
   * (or a restart) does not hand the same work over a second time.
   * @param session - session being evaluated.
   * @param state - its bookkeeping.
   */
  async function hydrate(session, state) {
    if (state.hydrated) return
    state.hydrated = true
    if (await handedOffBefore(session.id)) {
      state.handedOff = true
      trace('hydrated: this session was handed off in an earlier run')
      return
    }
    // A fork continues the work of the session it was copied from, including the
    // fact that this line already has a successor. Creating a second one would
    // put two sessions on the same job.
    const inherited = await inheritedHandoff(session)
    if (inherited === undefined) return
    state.handedOff = true
    trace(`hydrated: ${shortId(inherited)} was handed off before; this fork continues it`)
  }

  /**
   * @param session - session being evaluated.
   * @returns the ancestor whose handoff this session inherits, when there is one.
   */
  async function inheritedHandoff(session) {
    for (const ancestor of ancestorsOf(session)) {
      if (await handedOffBefore(ancestor)) return ancestor
    }
    return undefined
  }

  /** Where the durable handoff record lives; beside the documents. */
  const ledgerPath = join(
    policy.handoffDir.length > 0 ? policy.handoffDir : tmpdir(),
    'dsh-context-guard-handoffs.json',
  )
  /** session id to the successor it was handed to; loaded once, best effort. */
  let ledger

  /**
   * @param sessionId - source session.
   * @returns whether an earlier run already handed this session over.
   */
  async function handedOffBefore(sessionId) {
    await loadLedger()
    return ledger.has(sessionId)
  }

  async function loadLedger() {
    if (ledger !== undefined) return
    ledger = new Map()
    try {
      const parsed = JSON.parse(await readFile(ledgerPath, 'utf8'))
      if (parsed !== null && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed)) ledger.set(key, value)
      }
    } catch {
      // Absent or unreadable: start from an empty record rather than failing.
    }
  }

  /**
   * Record one successful handoff so a later run does not repeat it.
   * @param sessionId - source session.
   * @param successorId - session that continues the work.
   */
  async function rememberHandoff(sessionId, successorId) {
    await loadLedger()
    ledger.set(sessionId, { successorId, at: new Date().toISOString() })
    try {
      await mkdir(dirname(ledgerPath), { recursive: true })
      await writeFile(ledgerPath, `${JSON.stringify(Object.fromEntries(ledger), null, 2)}\n`, 'utf8')
    } catch (error) {
      // A failed write means the record does not survive a restart, so say so where
      // the user can see it instead of only in the decision trace.
      warnOnce(`the handoff record could not be written, so a restart may repeat it: ${messageOf(error)}`)
      trace(`handoff ledger could not be written: ${messageOf(error)}`)
    }
  }

  /**
   * Decide and perform this turn's action.
   * @param session - session whose turn just ended.
   */
  async function evaluate(session) {
    const state = stateOf(session)
    if (state.busy) {
      trace('skip: an evaluation is already running for this session')
      return
    }
    if (session.header.origin === 'subagent') {
      trace('skip: subagent session')
      return
    }
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) {
      // No live turn can read this bookkeeping again; do not keep it forever.
      states.delete(session.id)
      trace('skip: no live agent')
      return
    }

    state.busy = true
    try {
      await hydrate(session, state)
      let ratio = occupancyOf(session)
      if (ratio === undefined) {
        trace('skip: no measurable occupancy')
        return
      }
      let compactions = compactionsOf(session, state)
      trace(`measure ratio=${percent(ratio)} compactions=${compactions}`)
      if (!needsAction(ratio, compactions)) {
        trace('skip: below thresholds')
        return
      }

      // A worn session hands off instead of being compressed a further time.
      // This is the only handoff entry point: it requires the configured number
      // of recorded compactions, so an uncompacted session is never moved.
      const worn = compactions >= policy.minCompactionsBeforeHandoff && ratio >= policy.handoffRatio
      if (worn && !state.handedOff) {
        // The lineage record is checked again on every worn turn, not just on the
        // first sight of this session: the source session may be handed off after
        // this fork was created, and a second successor would duplicate the work.
        const inherited = await inheritedHandoff(session)
        if (inherited !== undefined) {
          state.handedOff = true
          trace(`handoff: ${shortId(inherited)} was handed off before; this fork continues it`)
          ctx.logger.info(
            `context-guard: ${shortId(session.id)} continues a line that already has a successor; `
            + 'it keeps being compacted but is not handed off again',
          )
        }
      }
      if (worn && !state.handedOff) {
        const pending = pendingWork(session)
        if (pending.descendants.length === 0 && pending.ancestors.length === 0) {
          await handoff(session, agent, ratio, compactions)
          return
        }
        // The work is still in flight, in this session's children or in the
        // session this one was forked from; hand over once it is quiet, and keep
        // maintaining this one until then.
        trace(`handoff deferred: ${describePending(pending)}`)
        ctx.logger.info(
          `context-guard: deferring the handoff of ${shortId(session.id)}; `
          + describePending(pending),
        )
      }
      if (!(ratio > policy.compactRatio)) {
        trace('skip: nothing further to do this turn')
        return
      }

      const outcome = await compact(session, agent)
      ratio = occupancyOf(session, false) ?? ratio
      compactions = compactionsOf(session, state)
      trace(`after compaction ratio=${percent(ratio)} compactions=${compactions} outcome=${outcome}`)
      if (outcome === 'no-engine') return

      if (ratio >= policy.handoffRatio
        && compactions >= policy.minCompactionsBeforeHandoff
        && !state.handedOff) {
        await handoff(session, agent, ratio, compactions)
        return
      }
      if (outcome === 'nothing-to-cut' && ratio > policy.compactRatio) {
        trace('skip: nothing safe left to cut and the session is not worn yet')
      }
    } finally {
      state.busy = false
    }
  }

  /**
   * @param ratio - current context-window occupancy.
   * @param compactions - compactions already recorded in this session.
   * @returns whether this turn needs any action.
   */
  function needsAction(ratio, compactions) {
    if (compactions >= policy.minCompactionsBeforeHandoff && ratio >= policy.handoffRatio) return true
    return ratio > policy.compactRatio
  }

  /**
   * Measure the session as it stands now against the routed capacity. A fresh
   * measurement matters after a compaction: the provider-reported pressure of
   * the last request still describes the pre-compaction surface.
   * @param session - session to measure.
   * @param allowPressureFallback - whether a fresh measurement may fall back to
   *   the provider's last-request pressure; false right after a compaction,
   *   where that number is the stale pre-compaction one.
   * @returns occupied fraction of the context window, or undefined when unknown.
   */
  function occupancyOf(session, allowPressureFallback = true) {
    const { pressureTokens, contextWindow } = ctx.tokenMeter.contextPressure(session)
    if (typeof contextWindow !== 'number' || contextWindow <= 0) return undefined
    const fresh = measuredTokens(session)
    const tokens = fresh ?? (allowPressureFallback ? pressureTokens : undefined)
    if (typeof tokens !== 'number' || tokens <= 0) return undefined
    return tokens / contextWindow
  }

  /**
   * @param session - session to price.
   * @returns current prompt pressure in tokens, or undefined when unmeasurable.
   */
  function measuredTokens(session) {
    try {
      const measurement = ctx.tokenMeter.measure(session)
      if (typeof measurement?.totalTokens === 'number') return measurement.totalTokens
      if (typeof measurement?.surfaceTokens === 'number') return measurement.surfaceTokens
    } catch (error) {
      warn(ctx, session, `measurement failed: ${messageOf(error)}`)
    }
    return undefined
  }

  /**
   * Count recorded compactions, preferring the durable log over live counting.
   * @param session - session to inspect.
   * @param state - live counter used when the log is not readable.
   * @returns number of `compaction/summary` events.
   */
  function compactionsOf(session, state) {
    const events = recordedEvents(session)
    if (events === undefined) return state.observedCompactions
    let count = 0
    for (const event of events) if (event.type === 'compaction/summary') count += 1
    return count
  }

  /**
   * Read the durable event log when the runtime exposes it.
   *
   * Losing the reader is neither fatal nor silent. Compaction counts fall back to
   * what this process saw itself, and a fork stops being recognisable as a
   * continuation — which is the bug class this plugin exists to fix — so the
   * degradation is reported once rather than discovered later.
   *
   * @param session - session to read.
   * @returns the recorded events, or undefined when no reader is available.
   */
  function recordedEvents(session) {
    if (typeof session.snapshotEvents !== 'function') {
      if (!warned.has(NO_EVENT_LOG)) trace('degraded: the runtime has no event log reader')
      warnOnce(NO_EVENT_LOG)
      return undefined
    }
    try {
      return session.snapshotEvents()
    } catch {
      if (!warned.has(NO_EVENT_LOG_FAILED)) trace('degraded: reading the event log failed')
      warnOnce(NO_EVENT_LOG_FAILED)
      return undefined
    }
  }

  /**
   * Run one programmatic compaction, the same path `/compact` uses.
   * @param session - session being compacted, for reporting.
   * @param agent - idle agent owning the history.
   * @returns what the attempt amounted to; only a real attempt can leave the
   *   surface unchanged, and an unreachable engine is not the same thing.
   */
  async function compact(session, agent) {
    const engine = compactionFor(agent)
    if (engine === undefined) {
      warnOnce(`no compaction service is reachable for session ${shortId(session.id)}`)
      trace('compact: no compaction engine reachable; no action taken')
      return 'no-engine'
    }
    trace('compact: calling compactNow')
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(new Error('compaction timed out')),
      policy.compactTimeoutMs,
    )
    timer.unref?.()
    try {
      const result = await engine.compactNow(agent, controller.signal)
      const freed = typeof result?.shadowedTokenCount === 'number'
        ? `, ${result.shadowedTokenCount} tokens shadowed`
        : ''
      ctx.logger.info(`context-guard: compacted session ${shortId(session.id)}${freed}`)
      return result === null || result === undefined ? 'nothing-to-cut' : 'compacted'
    } catch (error) {
      // `turn/end` can precede the agent's own idle transition by a beat; the
      // manual path rejects with a `busy` class rather than queueing.
      if (!isBusy(error)) {
        warn(ctx, session, `automatic compaction failed: ${messageOf(error)}`)
        trace(`compact failed: ${messageOf(error)}`)
        return 'failed'
      }
      trace('compact busy; waiting for idle')
      await settle(agent)
      if (controller.signal.aborted) return 'failed'
      try {
        const retry = await engine.compactNow(agent, controller.signal)
        ctx.logger.info(`context-guard: compacted session ${shortId(session.id)} after waiting for idle`)
        return retry === null || retry === undefined ? 'nothing-to-cut' : 'compacted'
      } catch (retryError) {
        warn(ctx, session, `automatic compaction failed after waiting for idle: ${messageOf(retryError)}`)
        return 'failed'
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Wait until the agent is idle, bounded so a parked agent cannot stall the hook.
   * @param agent - agent that may still be finishing the turn.
   */
  async function settle(agent) {
    if (typeof agent.whenIdle !== 'function') {
      await delay(500)
      return
    }
    let timer
    await Promise.race([
      agent.whenIdle().catch(() => undefined),
      new Promise((resolve) => { timer = setTimeout(resolve, IDLE_WAIT_MS); timer.unref?.() }),
    ]).finally(() => clearTimeout(timer))
  }

  /**
   * Resolve the compaction engine for one agent.
   *
   * The agent's own context reaches the backend its preset mounts (the desktop
   * composition keeps it off the Host plane), so it is tried first. The preset
   * registry covers compositions that isolate the backend in a realm the agent
   * context cannot read, and the host lookup covers a Host-plane mount.
   *
   * @param agent - live agent whose turn just ended.
   * @returns the engine, or undefined when none is mounted for this agent.
   */
  function compactionFor(agent) {
    const local = agent.ctx?.get?.('compaction')
    if (local !== undefined) return local
    const presets = ctx.get('agentPresets')
    if (presets !== undefined && typeof presets.serviceFor === 'function') {
      try {
        const scoped = presets.serviceFor(agent, 'compaction')
        if (scoped !== undefined) return scoped
      } catch (error) {
        trace(`agentPresets.serviceFor failed: ${messageOf(error)}`)
      }
    }
    return ctx.get('compaction')
  }

  /**
   * Report one diagnostic only once per plugin lifetime.
   * @param text - warning body.
   */
  function warnOnce(text) {
    if (warned.has(text)) return
    warned.add(text)
    ctx.logger.warn(`context-guard: ${text}`)
  }

  /**
   * Session ids this log was inherited from.
   *
   * A fork copies the source log verbatim and records nothing in its header about
   * where it came from, so the copied records are the only durable pointer back.
   * Two of them survive: a background job keeps the id of the session that ran it,
   * and the spawn catalog keeps the id of every child — whose own session still
   * names the pre-fork id as its parent. The log is scanned from its end, so the
   * nearest ancestor is found before the cap can cut it off.
   *
   * @param session - session to inspect.
   * @returns ancestor ids, or an empty list when the log cannot be read.
   */
  function ancestorsOf(session) {
    const events = recordedEvents(session)
    if (events === undefined) return []
    const found = new Set()
    for (let index = events.length - 1; index >= 0 && found.size < MAX_ANCESTORS; index -= 1) {
      const event = events[index]
      if (event.type !== 'job/registered' && event.type !== 'job/settled') continue
      const owner = event.data?.owner
      if (typeof owner !== 'string' || owner.length === 0) continue
      if (owner === session.id) continue
      found.add(owner)
    }
    // A session that only ever spawned subagents has no job record to copy, so
    // fall back to the copied spawn catalog and each live child's own lineage.
    for (let index = events.length - 1; index >= 0 && found.size < MAX_ANCESTORS; index -= 1) {
      if (events[index].type !== 'subagent/catalog') continue
      const childId = events[index].data?.childId
      if (typeof childId !== 'string') continue
      const parent = liveParent(childId)
      if (parent === undefined || parent === session.id) continue
      found.add(parent)
    }
    return [...found]
  }

  /**
   * @param id - child session id.
   * @returns the parent recorded by that live session, if it can be read.
   */
  function liveParent(id) {
    try {
      const child = ctx.agents.get(id)
      const parent = child?.session?.header?.parentSession
      return typeof parent === 'string' ? parent : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Work this session is still waiting on.
   *
   * A turn ending does not mean the work stopped: a session that spawns
   * continuable subagents ends its turn while the children keep running, and a
   * fork ends its turn while the session it was copied from keeps running. Handing
   * off there freezes a half-finished picture into the document and leaves the
   * real work running for a session that is about to be replaced — or, worse,
   * starts a second session on the same job.
   *
   * @param session - session being evaluated.
   * @returns ids of descendants still working, and of working ancestor sessions.
   */
  function pendingWork(session) {
    const pending = { descendants: [], ancestors: [] }
    const registry = ctx.agents
    if (registry === undefined || typeof registry.list !== 'function') return pending
    let live
    try {
      live = registry.list()
    } catch {
      return pending
    }
    if (!Array.isArray(live)) return pending
    // Children spawned before a fork still name the pre-fork session as their
    // parent, so this line is everything reachable from either id.
    const ancestry = ancestorsOf(session)
    const roots = [session.id, ...ancestry]
    const sessions = new Map()
    const parents = new Map()
    for (const candidate of live) {
      const other = candidate?.session
      if (other === undefined || typeof other.id !== 'string') continue
      if (other.id === session.id) continue
      sessions.set(other.id, other)
      const parent = other.header?.parentSession
      if (typeof parent === 'string') parents.set(other.id, parent)
    }
    for (const [id, other] of sessions) {
      // Ordinary forks may record a source session here; only subagent children
      // are work this session is still waiting on.
      if (other.header?.origin === 'subagent') {
        if (!roots.some(root => descendsFrom(id, root, parents))) continue
        if (midWork(other)) pending.descendants.push(id)
        continue
      }
      if (ancestry.includes(id) && midWork(other)) pending.ancestors.push(id)
    }
    return pending
  }

  /**
   * @param pending - result of {@link pendingWork}.
   * @returns one trace line naming the sessions that hold the handoff back.
   */
  function describePending(pending) {
    const parts = []
    if (pending.descendants.length > 0) {
      const ids = pending.descendants.map(shortId).join(',')
      parts.push(`${pending.descendants.length} subagent session(s) still working (${ids})`)
    }
    if (pending.ancestors.length > 0) {
      parts.push(`ancestor session(s) ${pending.ancestors.map(shortId).join(',')} still working`)
    }
    return parts.join('; ')
  }

  /**
   * @param id - session id.
   * @param ancestor - session id expected somewhere up the chain.
   * @param parents - child id to parent id map.
   * @returns whether the chain reaches the ancestor.
   */
  function descendsFrom(id, ancestor, parents) {
    let cursor = parents.get(id)
    for (let depth = 0; depth < 16 && cursor !== undefined; depth += 1) {
      if (cursor === ancestor) return true
      cursor = parents.get(cursor)
    }
    return false
  }

  /**
   * @param session - descendant or ancestor session.
   * @returns whether its last recorded turn never closed, i.e. it is still working.
   *
   * The verdict is an open turn, not "the last event is not a closer": an idle
   * session routinely ends on `workspace/changes`, `compaction/end`, `job/settled`
   * or `session/title`, and reading any of those as work in progress would hold
   * every handoff on this line back forever.
   */
  function midWork(session) {
    const events = recordedEvents(session)
    // Fail open: without a readable log an open turn cannot be told from a closed
    // one, and blocking handoffs on that would strand the session instead.
    if (events === undefined) return false
    let lastStart = -1
    let lastClose = -1
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]
      const at = typeof event.seq === 'number' ? event.seq : index
      if (event.type === 'turn/start') lastStart = at
      else if (event.type === 'turn/end' || event.type === 'session/end') lastClose = at
    }
    return lastStart > lastClose
  }

  /**
   * Stop a goal-driven source session from starting another round.
   *
   * A session with an armed goal resumes by itself at quiescence, so handing off
   * without pausing leaves the old session running: the replacement and the
   * session it replaced then work at the same time. Pausing is the explicit,
   * user-reversible form of "stop"; disarming is the fallback that still keeps
   * the round driver from starting new work.
   *
   * @param session - session being left behind.
   * @param agent - its live agent.
   */
  function stopSourceGoal(session, agent) {
    const goals = ctx.get('goals')
    if (goals === undefined || typeof goals.get !== 'function') {
      trace('handoff: no goal service; nothing to stop')
      return
    }
    let view
    try {
      view = goals.get(agent)
    } catch (error) {
      trace(`handoff: goal lookup failed: ${messageOf(error)}`)
      return
    }
    if (view === undefined || view === null) {
      trace('handoff: this session has no goal')
      return
    }
    if (view.phase !== 'active') {
      trace(`handoff: goal phase is ${String(view.phase)}; nothing to stop`)
      return
    }
    try {
      const paused = goals.pause(agent, { id: view.id, revision: view.revision })
      ctx.logger.info(`context-guard: paused the goal of ${shortId(session.id)} before handing off`)
      trace(`handoff: paused goal ${String(view.id)} (phase=${String(paused?.phase ?? 'paused')})`)
      return
    } catch (error) {
      trace(`handoff: goal pause failed: ${messageOf(error)}; disarming instead`)
    }
    try {
      goals.disarm?.(agent)
      trace('handoff: disarmed the goal so no further round starts')
    } catch (error) {
      trace(`handoff: goal disarm failed: ${messageOf(error)}`)
    }
  }

  /**
   * Summarize the conversation into a handoff document and start a successor
   * session in the same working directory from it.
   * @param session - session being left behind.
   * @param agent - live agent whose context resolves the skill and model.
   * @param ratio - occupancy that triggered the handoff.
   * @param compactions - compactions already recorded in this session.
   */
  async function handoff(session, agent, ratio, compactions) {
    const state = stateOf(session)
    if (state.handedOff) return
    const pending = pendingWork(session)
    if (pending.descendants.length > 0 || pending.ancestors.length > 0) {
      trace(`handoff: ${describePending(pending)}; not handing off`)
      return
    }
    // Stop the source before anything else: a goal-driven session starts its next
    // round on its own, so leaving it armed means the replaced session keeps
    // working in parallel with the one that is supposed to take over.
    stopSourceGoal(session, agent)
    try {
      const cwd = session.header.cwd ?? process.cwd()
      trace(`handoff: building document for ${shortId(session.id)} in ${cwd}`)
      const document = await buildDocument(session, agent, cwd)
      const documentPath = await saveDocument(session, document)
      trace(`handoff: document at ${documentPath}`)
      if (policy.dryRun) {
        // One dry-run document per session: repeating it every worn turn would
        // only fill the directory, and compaction stays available either way.
        state.handedOff = true
        ctx.logger.info(
          `context-guard: dry run at ${percent(ratio)} after ${compactions} compaction(s); `
          + `document written to ${documentPath}, no successor session created`,
        )
        return
      }
      const successorId = await startSuccessor(session, state, cwd, document, documentPath)
      state.handedOff = true
      await rememberHandoff(session.id, successorId)
      ctx.logger.info(
        `context-guard: handed off ${shortId(session.id)} to ${shortId(successorId)} `
        + `at ${percent(ratio)} after ${compactions} compaction(s); document ${documentPath}`,
      )
    } catch (error) {
      state.failures += 1
      // Give up on the handoff after three attempts, but keep compacting: the
      // session is still usable and a stuck successor must not wedge it.
      if (state.failures >= 3) state.handedOff = true
      warn(ctx, session, `handoff failed (attempt ${state.failures}): ${messageOf(error)}`)
      trace(`handoff failed: ${messageOf(error)}`)
    }
  }

  /**
   * Produce the handoff document text, falling back to a mechanical summary
   * when no model call is possible.
   * @param session - session being summarized.
   * @param agent - live agent that scopes the skill lookup.
   * @param cwd - working directory the successor inherits.
   * @returns the document body.
   */
  async function buildDocument(session, agent, cwd) {
    try {
      return await generateDocument(session, agent, cwd)
    } catch (error) {
      warn(ctx, session, `handoff summarization failed, using a mechanical document: ${messageOf(error)}`)
      return mechanicalDocument(session, cwd, error)
    }
  }

  /**
   * Ask the routed model for the document, using the handoff skill's body when
   * the registry can resolve it.
   * @param session - session being summarized.
   * @param agent - live agent that scopes the skill lookup.
   * @param cwd - working directory used to resolve the skill.
   * @returns the document body.
   */
  async function generateDocument(session, agent, cwd) {
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('the llm service is unavailable')
    const header = session.requestHeader()
    const route = header?.config
    if (route?.provider === undefined || route?.model === undefined) {
      throw new Error('this session has no routed provider/model yet')
    }

    // One budget covers the whole summarization attempt, including the retry
    // after a truncated answer: without it a stalled provider would hold this
    // session's evaluation open forever and no later turn would be watched.
    const signal = AbortSignal.timeout(policy.handoffTimeoutMs)
    const instructions = await skillInstructions(agent, cwd, signal)
    const request = {
      role: 'user',
      content: [{
        type: 'text',
        text: `${instructions}\n\n${HANDOFF_RULES}\n\nWorking directory: ${cwd}`,
      }],
    }
    const messages = [...session.deriveMessages(), request]
    const toolHistory = typeof session.toolHistory === 'function' ? session.toolHistory() : undefined

    /**
     * Run one summarization request.
     * @param maxTokens - output budget for this attempt.
     * @returns the text and the finish kind that ended it.
     */
    const summarize = async (maxTokens) => {
      const options = {
        provider: route.provider,
        model: route.model,
        messages,
        maxTokens,
        sessionId: session.id,
        signal,
        ...(toolHistory === undefined ? {} : { toolHistory }),
      }
      let text = ''
      let finish
      for await (const chunk of llm.stream(options)) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'finish') finish = chunk.reason
      }
      if (finish !== undefined && (finish.kind === 'error' || finish.kind === 'aborted')) {
        throw new Error(`summarization did not complete (${finish.kind}${failureCode(finish)})`)
      }
      if (text.trim().length === 0) throw new Error('summarization returned no text')
      return { text: text.trim(), kind: finish?.kind }
    }

    let summary = await summarize(policy.handoffMaxTokens)
    // A document cut off at the output limit still reaches the successor, but it
    // must not arrive looking complete: retry once with more room, then append a
    // complete mechanical outline when the retry is cut off too.
    if (summary.kind === 'max-tokens') {
      const bigger = Math.min(policy.handoffMaxTokens * 2, HANDOFF_TOKEN_CEILING)
      trace(`summary truncated at ${policy.handoffMaxTokens} tokens; retrying with ${bigger}`)
      if (bigger > policy.handoffMaxTokens) {
        try {
          const retry = await summarize(bigger)
          if (retry.kind !== 'max-tokens' || retry.text.length > summary.text.length) summary = retry
        } catch (error) {
          trace(`truncation retry failed: ${messageOf(error)}`)
        }
      }
    }
    if (summary.kind !== 'max-tokens') return summary.text
    warn(ctx, session, 'handoff summary hit the output limit; appending a mechanical outline')
    trace('summary still truncated; appending the mechanical outline')
    return [
      summary.text,
      '',
      '> This summary was cut off at the model output limit. The outline below is',
      '> generated from the session log and is complete.',
      '',
      ...mechanicalSections(session, cwd),
    ].join('\n')
  }

  /**
   * Read the configured handoff skill's instruction body.
   *
   * The lookup must be scoped to the agent: the desktop composition mounts
   * `skill-filesystem` inside the agent preset, so an unscoped read only sees
   * the Host-plane layer and never finds the skill.
   *
   * @param agent - live agent whose scope owns the skill layer.
   * @param cwd - working directory for cwd-sensitive providers.
   * @param signal - cancellation for the lookup.
   * @returns the skill body, or the built-in instructions when unavailable.
   */
  async function skillInstructions(agent, cwd, signal) {
    const skills = ctx.get('skills')
    if (skills === undefined) {
      warnOnce('the skills service is unavailable; using the built-in handoff instructions')
      return FALLBACK_HANDOFF_INSTRUCTIONS
    }
    try {
      const skill = await skills.get(policy.handoffSkill, { cwd, signal, scope: agent })
      const body = typeof skill?.content === 'string' ? skill.content.trim() : ''
      if (body.length === 0) {
        warnOnce(`skill "${policy.handoffSkill}" resolved without a body; using the built-in instructions`)
        return FALLBACK_HANDOFF_INSTRUCTIONS
      }
      return body
    } catch (error) {
      warnOnce(
        `skill "${policy.handoffSkill}" could not be read (${messageOf(error)}); `
        + 'using the built-in handoff instructions',
      )
      return FALLBACK_HANDOFF_INSTRUCTIONS
    }
  }

  /**
   * Persist the document outside the workspace, as the handoff skill instructs.
   * @param session - session the document describes.
   * @param document - document body.
   * @returns the absolute path written.
   */
  async function saveDocument(session, document) {
    const directory = policy.handoffDir.length > 0 ? policy.handoffDir : tmpdir()
    await mkdir(directory, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(directory, `dsh-handoff-${shortId(session.id)}-${stamp}.md`)
    await writeFile(path, document, 'utf8')
    return path
  }

  /**
   * Create the successor session and start it on the document.
   *
   * The session and its prompt request identity are kept on the session state,
   * so a retry after a failed admission re-sends the same request to the same
   * successor instead of leaving a second unprompted session behind.
   *
   * @param session - session being left behind.
   * @param state - bookkeeping for that session.
   * @param cwd - working directory shared with the successor.
   * @param document - handoff document body.
   * @param documentPath - path the document was saved to.
   * @returns the new session id.
   */
  async function startSuccessor(session, state, cwd, document, documentPath) {
    const controller = ctx.get('sessionController')
    if (controller === undefined) {
      throw new Error('the sessionController service is unavailable, so no successor session can be created')
    }
    if (state.successorId === undefined) {
      const preset = session.header.agentPreset
      // `session.create` takes a workspace or a bare cwd, never both. Joining the
      // source session's workspace is what puts the successor in the same sidebar
      // group; a bare cwd would list it as its own orphaned directory.
      const workspaceId = workspaceIdOf(ctx, session)
      let created
      try {
        created = await createSession(
          controller,
          workspaceId === undefined ? { cwd } : { workspaceId },
          preset,
        )
      } catch (error) {
        if (workspaceId === undefined || !isMissingWorkspace(error)) throw error
        trace('successor workspace is gone; falling back to the bare working directory')
        created = await createSession(controller, { cwd }, preset)
      }
      state.successorId = created.sessionId
      state.promptRequestId = randomUUID()
      trace(`successor created: ${shortId(state.successorId)}${workspaceId === undefined ? ' (no workspace)' : ''}`)
    }
    const text = successorPrompt({ session, cwd, document, documentPath, policy })
    const abort = new AbortController()
    const timer = setTimeout(
      () => abort.abort(new Error('prompt admission timed out')),
      policy.handoffTimeoutMs,
    )
    timer.unref?.()
    try {
      await controller.prompt({
        requestId: state.promptRequestId,
        sessionId: state.successorId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, abort.signal)
    } finally {
      clearTimeout(timer)
    }
    return state.successorId
  }
}

/**
 * Create the successor session, retrying without a preset the roster no longer offers.
 * @param controller - live session controller service.
 * @param target - `{ workspaceId }` or `{ cwd }`, exactly one of them.
 * @param preset - preset id recorded on the previous session, if any.
 * @returns the created session value.
 */
async function createSession(controller, target, preset) {
  if (preset === undefined) return controller.create(target)
  try {
    return await controller.create({ ...target, agentPreset: preset })
  } catch (error) {
    if (!isUnknownPreset(error)) throw error
    return controller.create(target)
  }
}

/**
 * Find the workspace the source session belongs to, so the successor joins the
 * same sidebar group instead of starting its own.
 * @param ctx - plugin context carrying the workspace registry.
 * @param session - session being left behind.
 * @returns the workspace id, or undefined when no registry or no membership.
 */
function workspaceIdOf(ctx, session) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || typeof registry.list !== 'function') return undefined
  let workspaces
  try {
    workspaces = registry.list()
  } catch {
    return undefined
  }
  if (!Array.isArray(workspaces)) return undefined
  const member = workspaces.find(workspace => Array.isArray(workspace?.sessionIds)
    && workspace.sessionIds.includes(session.id))
  if (member !== undefined) return member.id
  // A session created before this fix (or by another tool) carries only a cwd and
  // belongs to no workspace. Match its directory instead, so the successor joins
  // the group the work is being done in rather than starting yet another orphan.
  const cwd = session.header.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const target = comparablePath(cwd)
  const byPath = workspaces.find(workspace => typeof workspace?.path === 'string'
    && comparablePath(workspace.path) === target)
  return byPath?.id
}

/**
 * @param value - a directory path.
 * @returns the path in a form two spellings of the same directory share.
 */
function comparablePath(value) {
  const resolved = resolve(value).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * @param error - rejection from the session controller.
 * @returns whether it reports a workspace the registry no longer holds.
 */
function isMissingWorkspace(error) {
  const code = error?.code
  if (typeof code === 'string' && code.startsWith('workspace/')) return true
  return /workspace "[^"]*" not found/i.test(messageOf(error))
}

/**
 * @param error - rejection from the session controller.
 * @returns whether it reports a preset the roster no longer offers.
 */
function isUnknownPreset(error) {
  const code = error?.code
  if (typeof code === 'string' && code.startsWith('agent-preset/')) return true
  return /unknown agent preset|agent-preset\//i.test(messageOf(error))
}

/**
 * Build the first user message of the successor session.
 *
 * The first line is a fixed, human-readable marker: the shipped title plugin
 * derives a session title from the start of this message, so a plain
 * "Continue the work…" left the successor unrecognizable in the sidebar.
 *
 * @param input - source session, document, its path, working directory, and the resolved policy.
 * @returns the prompt text.
 */
function successorPrompt({ session, cwd, document, documentPath, policy }) {
  const header = [
    `【自动交接】${basename(cwd)}`,
    'Continue the work described in the handoff document below.',
    `Your working directory is ${cwd}.`,
    `This work was handed over from session ${session.id}; read that session's log if you need detail the document leaves out.`,
    'Work autonomously: take the next step and keep going until the work is finished or you genuinely need the user.',
    'Do not repeat what the document says is already done.',
    '',
  ]
  if (!policy.includeHandoffDocInline) {
    return [...header, `Read the handoff document at ${documentPath} before you start.`].join('\n')
  }
  return [
    ...header,
    `The same document is saved at ${documentPath}.`,
    '',
    '--- HANDOFF DOCUMENT ---',
    document,
    '--- END HANDOFF DOCUMENT ---',
  ].join('\n')
}

/**
 * Build a deterministic document when the model call is unavailable.
 * @param session - session being summarized.
 * @param cwd - working directory the successor inherits.
 * @param error - failure that forced this fallback.
 * @returns the document body.
 */
function mechanicalDocument(session, cwd, error) {
  return [
    '# Handoff',
    '',
    `Generated without a model call because summarization failed: ${messageOf(error)}`,
    '',
    ...mechanicalSections(session, cwd),
  ].join('\n')
}

/**
 * Build the parts of a document that never depend on a model call: where the
 * work lives, which state the next agent can inspect, and one next action.
 * @param session - session being summarized.
 * @param cwd - working directory the successor inherits.
 * @returns document lines.
 */
function mechanicalSections(session, cwd) {
  const lines = [
    `- Working directory: ${cwd}`,
    `- Previous session: ${session.id}`,
  ]
  let messages = []
  try {
    messages = session.deriveMessages()
  } catch {
    messages = []
  }
  const requests = messages
    .filter(message => message.role === 'user')
    .map(message => textOf(message.content))
    .filter(text => text.length > 0)
    .slice(-5)
  const lastReply = messages
    .filter(message => message.role === 'assistant')
    .map(message => textOf(message.content))
    .filter(text => text.length > 0)
    .at(-1)
  if (requests.length > 0) {
    lines.push('', '## Recent requests', ...requests.map(text => `- ${clip(text, 400)}`))
  }
  if (lastReply !== undefined) lines.push('', '## Last reply', clip(lastReply, 2000))
  lines.push('', '## Next step', '- Re-read the conversation log in the previous session and continue the most recent request.')
  return lines
}

/**
 * Join the text blocks of one message.
 * @param content - message content blocks.
 * @returns concatenated text.
 */
function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * @param text - source text.
 * @param limit - maximum retained characters.
 * @returns the clipped text with an ellipsis when truncated.
 */
function clip(text, limit) {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * Format a finish reason's failure code for diagnostics.
 * @param reason - terminal finish reason.
 * @returns a code suffix, or an empty string.
 */
function failureCode(reason) {
  const code = reason?.failure?.code
  return typeof code === 'string' ? `: ${code}` : ''
}

/**
 * @param ratio - occupied fraction.
 * @returns the fraction as a percentage string.
 */
function percent(ratio) {
  return `${(ratio * 100).toFixed(1)}%`
}

/**
 * @param id - session id, with or without its `session-` prefix.
 * @returns eight identifying characters; the prefix alone identifies nothing.
 */
function shortId(id) {
  return String(id).replace(/^session-/, '').slice(0, 8)
}

/**
 * @param error - thrown value.
 * @returns whether it reports the compaction lock or an active turn as busy.
 */
function isBusy(error) {
  if (error?.code === 'busy') return true
  return /busy|not idle|active compaction/i.test(messageOf(error))
}

/**
 * @param ms - delay length.
 * @returns a promise resolved after the delay.
 */
function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * @param error - thrown value.
 * @returns a message string.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Report a session-scoped warning.
 * @param ctx - plugin context.
 * @param session - session the warning is about.
 * @param text - warning body.
 */
function warn(ctx, session, text) {
  ctx.logger.warn(`context-guard: ${text} (session ${shortId(session.id)})`)
}

/**
 * Validate and detach the row configuration.
 * @param ctx - plugin context, used for diagnostics.
 * @param config - raw row configuration.
 * @returns the complete policy.
 */
function resolvePolicy(ctx, config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const policy = { ...DEFAULTS }
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in DEFAULTS)) {
      ctx.logger.warn(`context-guard: ignoring unknown config key "${key}"`)
      continue
    }
    policy[key] = value
  }
  assertBoolean(policy, 'enabled')
  assertBoolean(policy, 'includeHandoffDocInline')
  assertBoolean(policy, 'dryRun')
  assertRatio(policy, 'compactRatio')
  assertRatio(policy, 'handoffRatio')
  assertInteger(policy, 'minCompactionsBeforeHandoff', 1)
  assertInteger(policy, 'compactTimeoutMs', 1_000)
  assertInteger(policy, 'handoffTimeoutMs', 1_000)
  assertInteger(policy, 'handoffMaxTokens', 64)
  if (policy.handoffRatio > policy.compactRatio) {
    ctx.logger.warn(
      'context-guard: handoffRatio is above compactRatio, so a worn session keeps'
      + ' compacting until it reaches handoffRatio',
    )
  }
  if (typeof policy.handoffSkill !== 'string' || policy.handoffSkill.trim().length === 0) {
    throw new Error('context-guard: handoffSkill must be a non-empty string')
  }
  if (typeof policy.handoffDir !== 'string') {
    throw new Error('context-guard: handoffDir must be a string')
  }
  if (typeof policy.debugLog !== 'string') {
    throw new Error('context-guard: debugLog must be a string')
  }
  return policy
}

/**
 * @param policy - policy being validated.
 * @param key - boolean field.
 */
function assertBoolean(policy, key) {
  if (typeof policy[key] !== 'boolean') {
    throw new Error(`context-guard: ${key} must be a boolean`)
  }
}

/**
 * @param policy - policy being validated.
 * @param key - ratio field, exclusive of 0 and at most 1.
 */
function assertRatio(policy, key) {
  const value = policy[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`context-guard: ${key} must be a number greater than 0 and at most 1`)
  }
}

/**
 * @param policy - policy being validated.
 * @param key - integer field.
 * @param minimum - smallest accepted value.
 */
function assertInteger(policy, key, minimum) {
  const value = policy[key]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum) {
    throw new Error(`context-guard: ${key} must be an integer of at least ${minimum}`)
  }
}
