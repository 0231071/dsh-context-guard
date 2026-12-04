# Context guard

A Host plugin for DeepSeek Harness that keeps a long session inside a workable
context budget by compacting early and, once compaction stops paying off,
moving the work into a fresh session in the same working directory.

## What it does

After every finished turn it measures the current prompt surface (a fresh
`tokenMeter` measurement, not the provider's pressure figure from the previous
request) against the routed model's context window, and counts the compactions
this session already recorded:

| Condition | Action |
|---|---|
| occupancy > 35%, fewer than 2 recorded compactions | run the programmatic `/compact` path |
| occupancy > 35%, compacted, still ≥ 30% afterwards | summarize into a handoff document and start a successor session |
| already compacted ≥ 2 times and occupancy ≥ 30% | hand off instead of compacting a third time |
| nothing safe left to cut, session not yet worn | take no action; a later turn tries again |
| no compaction engine is reachable | report once and take no action |

The handoff document is written to the OS temporary directory and is also sent
inline as the first message of the successor session, so that session continues
the work without asking the user to re-explain anything.

**The source is stopped first.** A session with an armed goal resumes on its own
at quiescence, so handing off without stopping it leaves the replaced session
working in parallel with its replacement. The plugin pauses that goal before it
builds anything (falling back to disarming if the pause is rejected), so the
successor is the only session still driving the work. The goal's phase stays
`paused` in the old session — the user can resume it if they go back.

**A turn ending is not the work ending.** A session that spawned continuable
subagents can finish its own turn while the children keep running, so the handoff
waits until no descendant session of this one is mid-work: while one is, the turn
is only compacted, and the handoff is deferred to the next turn end with a trace
line naming the sessions still working. The check follows the `parentSession`
chain, so a working grandchild holds it back too.

**A fork is a continuation, not a new job.** Forking or continuing a session copies
its log under a new session id, and the copy records nothing about where it came
from: the header has no `parentSession`, and children spawned before the fork still
name the pre-fork id as their parent. The plugin therefore recovers the lineage from
the copied records themselves — the owner of a copied background job, or a copied
spawn-catalog entry cross-checked against that child's live parent link — and treats
this line as everything reachable from either id. That has two consequences: a
working child of the pre-fork session, and a pre-fork session that is itself still
working, both hold the handoff back; and a fork of a line that already received a
successor never gets a second one, because the handoff record is checked along the
lineage on **every** worn turn — the source can be handed off after the fork was
made. Without this, a fork looks like a brand-new, never-handed-off session with no
descendants, which is exactly how it used to produce a duplicate successor.

"Still working" means an **open turn** — the last `turn/start` is newer than the last
`turn/end` — not "the last event is not a turn end". An idle session routinely ends
on `workspace/changes`, `compaction/end`, `job/settled` or `session/title`, and
reading those as work in progress would hold a line's handoff back forever.

The successor is created inside the **source session's workspace**
(`session.create` takes either a workspace or a bare `cwd`, never both; naming the
workspace is what puts it in the same sidebar group as the session it continues).
The workspace is found by session membership, or — for a session that belongs to
none, such as one created before this rule existed — by matching its directory
against the registered workspaces. Its first line is a fixed marker,
`【自动交接】<project directory>`, so the auto-derived session title identifies it
instead of reading like an ordinary request.

The document instructions come from the configured `handoff` skill, read in the
agent's own scope (the desktop composition mounts the skill layer inside the agent
preset, where an unscoped Host read cannot see it); when the skill cannot be read
the built-in instructions are used and the fallback is reported once.

A document that the summarizing model cut off at its output limit is retried
once with twice the budget (at most 32000 output tokens). If that attempt is cut
off too, the document keeps the partial summary and gains a complete mechanical
outline — working directory, previous session, recent requests, last reply, next
step — under an explicit "cut off at the model output limit" notice, so the
successor never receives a silently truncated document. The whole
summarization, retry included, is bounded by `handoffTimeoutMs`.

A session is handed off at most once, and that limit survives a reload: the
plugin keeps a small `dsh-context-guard-handoffs.json` record beside the
documents, so reinstalling or restarting does not produce a second successor for
the same session. A handoff does not switch the guard off for the source session
either: if the user keeps working there it is still compacted when it grows past
`compactRatio` again.

## Configuration

Every field is optional and lives on the plugin's row in the profile's
`cordis.patch.yml`:

```yaml
- insert:
    - id: context-guard
      name: '@local/dsh-context-guard'
      config:
        compactRatio: 0.35
        handoffRatio: 0.30
        minCompactionsBeforeHandoff: 2
```

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Turn the watchdog off without removing the bundle. |
| `compactRatio` | `0.35` | Occupancy above which a finished turn is compacted. |
| `handoffRatio` | `0.30` | Occupancy at or above which a worn session is handed off instead. |
| `minCompactionsBeforeHandoff` | `2` | Recorded compactions a session needs before it can be handed off at all. |
| `compactTimeoutMs` | `300000` | Cancels one compaction that runs too long. |
| `handoffTimeoutMs` | `300000` | Bounds the summarization call and the successor's prompt admission. |
| `handoffMaxTokens` | `8000` | Output cap for the summarization call; a truncated answer retries at twice this. |
| `handoffSkill` | `handoff` | Skill whose body supplies the document instructions. |
| `handoffDir` | `''` | Directory for the document; empty means the OS temporary directory. |
| `includeHandoffDocInline` | `true` | Send the document text instead of only its path. |
| `dryRun` | `false` | Write one document per session and log the decision, without creating a successor. |
| `debugLog` | `''` | Append one line per decision to this file; empty disables the trace. |

`handoffDir` and `debugLog` resolve relative paths against the DSH process
working directory, not the session's.

The former `handoffWhenCompactionImpossible` field is gone: it could hand off a
session that had never been compacted, which is outside the policy. A profile
that still sets it now gets an "ignoring unknown config key" warning.

A trace line carries the measured occupancy, the recorded compaction count, the
chosen action, and the resolution of the services the decision depends on, which
is what makes a live run inspectable:

```
2026-12-01T08:15:49.313Z activated v0.2.1
2026-12-01T08:15:49.313Z policy: compact>35.0% handoff>=30.0% minCompactions=2 dryRun=false
2026-12-01T08:15:49.313Z services: llm=true skills=true sessionController=true compaction=false
```

Turn the trace on by patching the row from the profile's own layer, which keeps
machine-specific paths out of the bundle:

```yaml
- id: context-guard
  config:
    debugLog: '<absolute path to a log file>'
```

One line is about 70 bytes and an idle turn writes two or three of them. The file
is appended without rotation — roughly 2 MB a month at a heavy
three-hundred-turn day. Delete it whenever it is in the way; the plugin recreates
it.

`compaction=false` in that line is expected on the desktop profile: the backend
is mounted by the agent's preset, not on the Host plane.

## Where the compaction backend lives

The desktop and web compositions mount `dsh-compaction-basic` on the agent-preset
plane, not on the Host plane, so `ctx.compaction` is not a Host service. The
plugin resolves the engine in this order:

1. the finished turn's own agent context (`agent.ctx.get('compaction')`);
2. `agentPresets.serviceFor(agent, 'compaction')`;
3. the Host service, for compositions that mount it there.

A live run of the desktop profile confirmed that compaction runs with
`compaction=false` on the Host plane, which rules step 3 out. The preset mounts
its engine with `isolate`, so in practice step 2 is the read that succeeds; the
Host log does not distinguish the two, so steps 1 and 2 are not separately
proven. When no step resolves an engine at all, the turn is left alone and the
absence is reported once.

## Files

A document is named `dsh-handoff-<session>-<timestamp>.md`, where `<session>` is
the first eight characters of the session's UUID (the literal `session-` prefix
identifies nothing and is dropped).

## Verification

`tests/guard.test.mjs` in the bundle's parent directory drives the plugin against
stubbed Cordis surfaces. 42 checks, run with `node tests/guard.test.mjs`:

- the four threshold outcomes, and that an uncompacted session is never moved out
  even when a compaction attempt has nothing to cut;
- the compaction call through the agent-scoped engine, the preset-registry read,
  and the one retry after a `busy` rejection;
- the source goal being paused before the successor exists, a non-active goal
  being left untouched, and the disarm fallback;
- the handoff being deferred while a subagent (or a grandchild) is still working,
  and resuming once it finished;
- the same deferral across a fork: a working child of the pre-fork session, and the
  pre-fork session itself still working, both hold it back, while an idle pre-fork
  session lets it through, and a fork of an already handed-off line is never given
  a second successor;
- an idle session whose last event is not a turn end counting as idle, for the
  session itself and for a child; the lineage record being rechecked after the
  source is handed off mid-fork; the spawn-catalog fallback when the log has no job
  records; and the nearest ancestor surviving a log with many older job owners;
- the successor `create` + `prompt` (workspace membership, workspace matched by
  directory, `queue` mode, document text, the `【自动交接】` title marker), one
  successor per session across a prompt retry **and across a reload**, the
  fallback to a bare directory when the workspace is gone, and the fallback to the
  default preset when the recorded one is gone;
- the handoff skill lookup being scoped to the agent, and the summarization call
  carrying a cancellation signal;
- the truncated-summary retry and the mechanical outline;
- the mechanical document fallback, document naming, and the decision trace;
- subagent skipping, configuration validation, and the report of the removed key;
- the runtime dropping the event-log reader being reported once, rather than
  quietly reintroducing the fork bug.

The suite waits for the plugin to report its own completion (`whenIdle()`) instead
of sleeping on a wall clock, so a slow machine cannot read half-written state.

## What you see when it acts

Nothing is typed into the source session: there is no `/compact` or `/handoff`
line in its transcript, because the plugin calls the services directly and the
summarizing model call is off to the side, not a turn of its own. What appears is
the effect: the source session's context shrinks (compaction), or a new session
appears in the same workspace group, titled `【自动交接】<project>` and already
working on the handoff document (handoff). The document itself lands in
`handoffDir` — the OS temporary directory unless configured — and a trace of
every decision is available by pointing `debugLog` at a file.

## Limitations

- Subagent sessions are ignored; only ordinary sessions are watched.
- It acts at turn boundaries, so a turn that overflows the window is still
  recovered by the shipped automatic compaction, not by this plugin.
- A session is handed off at most once; a failed handoff is retried on later
  turns and abandoned after three attempts, with a warning in the Host log.
- Compaction counts come from `session.snapshotEvents()`, which the runtime marks
  deprecated. The same reader supplies the fork lineage and the "still working"
  verdict. If it disappears, the plugin falls back to counting compactions it
  observed itself (so the "worn" threshold restarts at zero after a restart) and
  the lineage is no longer detectable, which means a fork is treated as a new
  session. That degradation is not silent: the first turn that hits it logs one
  warning saying so, because it re-opens the very bug this plugin exists to fix.
- The lineage is recovered from the records a fork copies: background-job owners,
  and the spawn catalog cross-checked against each live child's own parent link. A
  session with neither — one that never ran a background job and never spawned a
  subagent — cannot be recognised as a continuation.
- A fork is never handed off while it can be recognised as continuing a line that
  already has a successor; it keeps being compacted instead, and the Host log says
  so once. This holds even when that successor has itself gone quiet.
- A successor session is created in the background, so the UI keeps the previous
  session selected.
- The handoff document contains the conversation itself; the instruction to
  redact secrets is guidance to the model, not a guarantee.
- The plugin is profile-wide: every ordinary session of the profile is watched,
  including sessions in other working directories, and each of them can open a
  successor session automatically.
