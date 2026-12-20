/**
 * Frozen host compatibility windows.
 *
 * A host generation is frozen when upstream has moved on and its own installer
 * starts offering the upgrade. New OmAgents behavior targets the current
 * generation only; the frozen generation keeps working but gains no features.
 *
 * OpenCode 1.x:
 * - upstream `v1` branch head is v1.19.6 (2026-11-17) and has no commits since;
 * - that release ships the in-app upgrade prompt to OpenCode 2;
 * - OpenCode 2 rejects V1 plugin implementations, so the dual `{ id, server,
 *   setup }` entry point is the only reason 1.x users keep working at all.
 *
 * The V1 half is therefore kept as a compatibility bridge, never as a feature
 * surface, and is removed in the first release published on or after the date
 * below. `tests/opencode-v1-window.test.js` enforces that both the date and the
 * surviving V1 surface stay honest.
 */
export const OPENCODE_V1_SUPPORT_ENDS_ON = "2027-05-01"

/** What has to be removed when the window closes; quoted by the guard test. */
export const OPENCODE_V1_REMOVAL_CHECKLIST = Object.freeze([
  "drop the `server` half of the dual plugin entry point",
  "delete the V1 hook wiring in packages/opencode/src/index.js",
  "delete the V1 skill materialization cache and its tests",
  "delete V1-only Job Board parts and presenters",
  "update the OpenCode row in all five READMEs and the support matrix",
  "record the removal in CHANGELOG.md",
])
