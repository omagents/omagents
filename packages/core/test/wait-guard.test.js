import assert from "node:assert/strict"
import test from "node:test"

import {
  assessToolCallWait,
  detectPollingSleep,
  POLLING_SLEEP_REFUSAL,
  SLEEP_OPT_OUT,
} from "../src/index.js"

test("a long fixed sleep is refused as an outcome wait", () => {
  for (const command of ["sleep 300", "sleep 30", "sleep 5m", "sleep 3600 && echo done"]) {
    const verdict = detectPollingSleep(command)
    assert.ok(verdict, `${command} must be refused`)
    assert.equal(verdict.kind, command.startsWith("sleep 5m") ? "long-sleep" : verdict.kind)
    assert.equal(verdict.reason, POLLING_SLEEP_REFUSAL)
  }
})

test("every loop that sleeps is refused, whatever the loop keyword", () => {
  for (const command of [
    "while [ ! -f build.done ]; do sleep 5; done",
    "until curl -sf http://localhost:3000; do sleep 2; done",
    "for i in 1 2 3 4; do sleep 15; done",
    "while true; do curl -s localhost; sleep 10; done",
  ]) {
    const verdict = detectPollingSleep(command)
    assert.equal(verdict?.kind, "loop", command)
  }
})

test("retry pacing, unrelated commands, and quoted text stay allowed", () => {
  for (const command of [
    "sleep 1",
    "sleep 0.2",
    "sleep 25",
    "npm run build",
    "gh run watch 1234 --exit-status",
    "echo 'sleep 300'",
    "grep -r 'sleep 60' packages",
    "for f in a b; do echo $f; done",
    "node --test tests/*.test.js",
  ]) {
    assert.equal(detectPollingSleep(command), null, command)
  }
})

test("an explicit opt-out lets one invocation wait however it needs", () => {
  assert.equal(detectPollingSleep(`${SLEEP_OPT_OUT}=1 sleep 600`), null)
  assert.equal(detectPollingSleep(`while true; do sleep 5; ${SLEEP_OPT_OUT}=1; done`), null)
  // Any other value is not an opt-out.
  assert.ok(detectPollingSleep(`${SLEEP_OPT_OUT}=0 sleep 600`))
})

test("the refusal names both sanctioned replacements", () => {
  assert.match(POLLING_SLEEP_REFUSAL, /one blocking host command that exits with it/)
  assert.match(POLLING_SLEEP_REFUSAL, /move it into a lane and join that lane/)
  assert.match(POLLING_SLEEP_REFUSAL, /Never a fixed-duration `sleep` loop/)
})

test("only shell-shaped tool calls are inspected", () => {
  assert.ok(assessToolCallWait({ toolName: "bash", input: { command: "sleep 300" } }))
  assert.ok(assessToolCallWait({ toolName: "shell", input: { command: "sleep 300" } }))
  assert.equal(assessToolCallWait({ toolName: "read", input: { path: "sleep 300" } }), null)
  assert.equal(assessToolCallWait({ toolName: "bash", input: {} }), null)
  assert.equal(assessToolCallWait({}), null)
  assert.equal(assessToolCallWait(), null)
})
