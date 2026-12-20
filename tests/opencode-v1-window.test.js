import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  OPENCODE_V1_REMOVAL_CHECKLIST,
  OPENCODE_V1_SUPPORT_ENDS_ON,
} from "../packages/opencode/src/host-support.js"

const ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)))
const READMES = ["README.md", "README.zh-cn.md", "README.ja.md", "README.ko.md", "README.tr.md"]

// OpenCode 1.x is a frozen compatibility bridge: upstream stopped shipping the
// v1 branch on 2026-11-17 and its own installer now offers the upgrade to 2.x.
// This guard is intentionally fail-closed: once the window closes, the release
// gate stops until the V1 surface is actually removed, so the promised end date
// cannot quietly slide.
test("the OpenCode 1.x support window is a documented, valid date", () => {
  assert.match(OPENCODE_V1_SUPPORT_ENDS_ON, /^\d{4}-\d{2}-\d{2}$/)
  const endsOn = new Date(`${OPENCODE_V1_SUPPORT_ENDS_ON}T00:00:00Z`)
  assert.equal(Number.isNaN(endsOn.getTime()), false, "the end date must parse")
  assert.ok(
    endsOn.getTime() > Date.parse("2026-11-17T00:00:00Z"),
    "the window must start after the last upstream V1 release"
  )
})

test("every localized README states the removal date", () => {
  for (const name of READMES) {
    const text = fs.readFileSync(path.join(ROOT, name), "utf8")
    assert.ok(
      text.includes(OPENCODE_V1_SUPPORT_ENDS_ON),
      `${name} must document the OpenCode 1.x removal date ${OPENCODE_V1_SUPPORT_ENDS_ON}`
    )
  }
})

test("the V1 bridge is removed once the window closes", () => {
  const endsOn = new Date(`${OPENCODE_V1_SUPPORT_ENDS_ON}T00:00:00Z`)
  const remaining = OPENCODE_V1_REMOVAL_CHECKLIST.map((item) => `  - ${item}`).join("\n")
  assert.ok(
    Date.now() < endsOn.getTime(),
    `OpenCode 1.x support ended on ${OPENCODE_V1_SUPPORT_ENDS_ON}. Remove the V1 bridge now:\n${remaining}`
  )
})
