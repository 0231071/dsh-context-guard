# Context guard for DeepSeek Harness

A Host plugin bundle for DeepSeek Harness (DSH) that keeps a long session inside a
workable context budget: after every finished turn it measures the prompt surface,
compacts early, and — once compaction stops paying off — moves the work into a
fresh session in the same workspace, with a generated handoff document as the new
session's first message.

The design rationale, the exact thresholds, every configuration field and the
known limitations live in [`dsh-context-guard/README.md`](dsh-context-guard/README.md).

## What it does, briefly

| Condition (after a turn ends) | Action |
|---|---|
| occupancy > 35%, fewer than 2 recorded compactions | run the programmatic `/compact` path |
| occupancy > 35%, compacted, still ≥ 30% afterwards | write a handoff document and start a successor session |
| already compacted ≥ 2 times and occupancy ≥ 30% | hand off instead of compacting a third time |

A goal-driven source session is paused before its successor starts, so the session
being replaced does not keep working in parallel. The successor is created inside
the source session's workspace and continues autonomously from the document.

## Layout

```
dsh-context-guard/     the bundle: index.js, cordis.patch.yml, package.json,
                       locale/*.json, icon.svg, README.md
tests/guard.test.mjs   42 offline checks against stubbed Cordis surfaces
```

## Install

The bundle is a locally linked profile package. From the DSH plugin manager, install
it from the path `dsh-context-guard`; equivalently, add the directory as a link
dependency of the profile and insert its row through its own patch. It mounts one
Host row (`context-guard`) and needs no client half.

Requirements: a DSH release whose agent presets mount the compaction backend
(0.2.2-rc.x desktop and web compositions do). No dependency on `@deepseek-ai/*`
packages at runtime — the plugin talks to the host through services only, so it
does not have to be built.

## Tests

```
node tests/guard.test.mjs
```

The suite stubs the Cordis surfaces (`tokenMeter`, `agents`, `llm`, `skills`,
`sessionController`, `workspaceRegistry`, `goals`) and covers the thresholds, the
compaction and handoff paths, workspace grouping, goal pausing, the handoff
document pipeline and configuration validation. No network, no DSH process.

## Configuration

Every field is optional and documented in
[`dsh-context-guard/README.md`](dsh-context-guard/README.md). The shipped row uses
the defaults and contains no machine-specific paths; set a local trace by patching
the row from the profile's own patch layer:

```yaml
- id: context-guard
  config:
    debugLog: '<absolute path to a log file>'
```

## License

MIT — see [LICENSE](LICENSE).
