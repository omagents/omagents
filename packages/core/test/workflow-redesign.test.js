import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const CORE = path.resolve(import.meta.dirname, "..")
const SKILLS = path.join(CORE, "skills")
const INIT_DEEP_CLI = path.join(SKILLS, "init-deep", "scripts", "init-deep.js")

function readSkill(name, variant = "SKILL.md") {
  return fs.readFileSync(path.join(SKILLS, name, variant), "utf8")
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function listingHash(root, directory) {
  const names = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.name !== "AGENTS.md" &&
        entry.name !== ".git" &&
        !(directory === root && entry.name === ".omagents")
    )
    .map((entry) => ({
      name: entry.name,
      type: entry.isDirectory()
        ? "directory"
        : entry.isFile()
          ? "file"
          : entry.isSymbolicLink()
            ? "symlink"
            : "other",
    }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const serialized = names.map((entry) => `${entry.type}:${entry.name}\n`).join("")
  return sha256(serialized)
}

function makeProject(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-init-deep-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  fs.writeFileSync(path.join(root, "package.json"), '{"scripts":{"test":"node --test"}}\n')
  fs.writeFileSync(path.join(root, "src", "index.js"), "export const value = 1\n")
  fs.writeFileSync(
    path.join(root, "AGENTS.md"),
    options.rootText ?? "# Project\n\nRun the declared test command.\n"
  )
  fs.writeFileSync(
    path.join(root, "src", "AGENTS.md"),
    options.childText ?? "# Source\n\nLocal modules are side-effect free.\n"
  )

  const manifest = {
    schemaVersion: 1,
    contextBudgetBytes: options.contextBudgetBytes ?? 100_000,
    files: [
      {
        path: "AGENTS.md",
        sha256: sha256(fs.readFileSync(path.join(root, "AGENTS.md"))),
        sources: [
          {
            path: "package.json",
            kind: "file",
            sha256: sha256(fs.readFileSync(path.join(root, "package.json"))),
          },
        ],
      },
      {
        path: "src/AGENTS.md",
        sha256: sha256(fs.readFileSync(path.join(root, "src", "AGENTS.md"))),
        sources: [
          {
            path: "src/index.js",
            kind: "file",
            sha256: sha256(fs.readFileSync(path.join(root, "src", "index.js"))),
          },
          { path: "src", kind: "listing", sha256: listingHash(root, path.join(root, "src")) },
        ],
      },
    ],
    validationCommands: options.validationCommands ?? [],
  }
  writeManifest(root, manifest)
  return { root, manifest }
}

function writeManifest(root, manifest) {
  const directory = path.join(root, ".omagents", "init-deep")
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
}

function replaceChildContext(root, manifest, content) {
  fs.writeFileSync(path.join(root, "src", "AGENTS.md"), content)
  manifest.files[1].sha256 = sha256(fs.readFileSync(path.join(root, "src", "AGENTS.md")))
  writeManifest(root, manifest)
}

function runCheck(root) {
  const result = spawnSync(process.execPath, [INIT_DEEP_CLI, "--check", root, "--json"], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  })
  let output = null
  try {
    output = JSON.parse(result.stdout)
  } catch {
    // The assertion on exit status below provides the useful CLI failure.
  }
  return { ...result, output }
}

test("hyperplan freezes plan and source hashes through packets, findings, and adjudication", () => {
  for (const variant of ["SKILL.md", "SKILL.codex.md", "SKILL.dsh.md", "SKILL.pi.md"]) {
    const content = readSkill("hyperplan", variant)
    assert.match(content, /0-3/, variant)
    assert.match(content, /risk map/i, variant)
    assert.match(content, /inline/i, variant)
    assert.match(content, /independent fresh-context value/, variant)
    for (const lens of [
      "Security",
      "Data",
      "Architecture",
      "Concurrency",
      "Operability",
      "Compatibility",
      "Edge cases",
    ]) {
      assert.match(content, new RegExp(lens, "i"), `${variant} omits ${lens}`)
    }
    assert.match(content, /every relevant source/i, variant)
    assert.match(content, /risk-map\.json[^\n]*(?:frozen|source records)/i, variant)
    assert.match(content, /reviewer packet[^\n]*source records/i, variant)
    assert.match(
      content,
      /"sources": \[\s*\{\s*"path": "<absolute-source-path>",\s*"sha256": "<64-hex>"\s*\}\s*\]/,
      variant
    )
    assert.doesNotMatch(content, /source_paths/, variant)
    assert.match(
      content,
      /(?:child|reviewer)[^\n]*verify[^\n]*(?:each|every)[^\n]*source[^\n]*SHA-256[^\n]*before reviewing/i,
      variant
    )
    assert.match(
      content,
      /parent[^\n]*recompute[^\n]*(?:every|each)[^\n]*source[^\n]*adjudicat/i,
      variant
    )
    assert.match(content, /reject[^\n]*(?:changed|mismatched)[^\n]*source/i, variant)
    assert.match(content, /findings\/<lens>\.json/, variant)
    assert.match(content, /confirmed/i, variant)
    assert.match(content, /never.*(?:retry|turn.*into.*retry)/is, variant)
    assert.doesNotMatch(content, /loop_engine|\.omagents\/loops|tasks\.json/i, variant)
    assert.doesNotMatch(content, /3 parallel|all three critics|dispatch three/i, variant)
  }
})

test("GitHub triage separates read-only planning, exact approval, stale checks, and readback", () => {
  const content = readSkill("github-triage")
  const plan = content.indexOf("## 3. Produce a Read-Only Classification Plan")
  const approval = content.indexOf("## 4. Obtain User-Selected Approval")
  const apply = content.indexOf("## 5. Revalidate, Apply Idempotently, and Read Back")
  assert.ok(plan > 0 && approval > plan && apply > approval)
  assert.match(content, /duplicate-candidate index/i)
  assert.match(content, /paginate/i)
  assert.match(content, /Do \*\*not\*\* issue one `github_search_issues` request per target/)
  assert.match(content, /Preserve unrelated labels/)
  assert.match(content, /Approval for labels does not approve a comment or close/)
  assert.match(content, /row fingerprint/i)
  assert.match(content, /mark the row \*\*stale\*\*/i)
  assert.match(content, /before every individual mutation/i)
  assert.match(content, /initially[^\n]*approved snapshot/i)
  assert.match(content, /last successful same-plan readback/i)
  assert.match(content, /any[^\n]*(?:difference|drift)[^\n]*skip every remaining action/i)
  assert.match(content, /already_satisfied/)
  assert.match(content, /read the issue and its relevant comments\/state back/i)
  assert.match(content, /classification alone/i)
  assert.doesNotMatch(content, /loop_engine|loop workflow/i)
})

test("GitHub triage detects post-label title, body, and state drift before any later mutation", () => {
  const content = readSkill("github-triage")
  const regression = content.indexOf("Required stale-row regression")
  assert.ok(regression > 0, "the label-then-drift regression guard is missing")
  const sequence = content.slice(regression)
  assert.match(sequence, /label action succeeds/i)
  assert.match(sequence, /complete fingerprint[^\n]*successful label readback/i)
  assert.match(sequence, /before[^\n]*(?:comment|close|reopen)[^\n]*reread/i)
  for (const field of ["title", "body", "state"]) {
    assert.match(
      sequence,
      new RegExp(`${field}[^\n]*(?:drift|changed)|(?:drift|changed)[^\n]*${field}`, "i")
    )
  }
  assert.match(sequence, /mark the row \*\*stale\*\* and skip (?:all|every) remaining/i)
})

test("GitHub triage rejects unexpected post-label readback drift before advancing the baseline", () => {
  const content = readSkill("github-triage")
  assert.match(content, /post-mutation readback[^\n]*must not automatically/i)
  assert.match(content, /immediately preceding fingerprint/i)
  assert.match(content, /exactly the approved action effects/i)
  assert.match(content, /only[^\n]*server-generated `updated_at` advancement/i)

  const regression = content.indexOf("Required post-mutation readback regression")
  assert.ok(regression > 0, "the title-drift-during-label-readback regression guard is missing")
  const sequence = content.slice(regression)
  assert.match(sequence, /title changes before the label readback/i)
  assert.match(sequence, /label write itself succeeds/i)
  assert.match(sequence, /comment[^\n]*(?:blocked|skipped)/i)
  assert.match(sequence, /before advancing[^\n]*(?:expected fingerprint|baseline)/i)
  assert.match(sequence, /mark the row \*\*stale\*\* and skip (?:all|every) remaining/i)
})

test("PR runbook requires live discovery and separates merge from publication", () => {
  const content = readSkill("work-with-pr")
  for (const required of [
    "load_tools",
    "get_me",
    "actual schemas",
    "permissions",
    "git remote -v",
    "existing PRs",
    "PULL_REQUEST_TEMPLATE",
    "latest",
    "head SHA",
    "Merge is not publish authorization",
  ]) {
    assert.ok(content.includes(required), `work-with-pr omits ${required}`)
  }
  assert.match(content, /simple read-only request/i)
  assert.match(content, /Do not assume `origin`, `main`/i)
  assert.match(content, /never default to squash/i)
  assert.match(content, /Never automatically run a rebase/i)
  assert.match(content, /exact PR/i)
  assert.match(content, /explicit authorization/i)
})

test("release review selects project-declared commands and cannot authorize execution", () => {
  const content = readSkill("pre-publish-review")
  assert.match(content, /npm run release:check/)
  assert.match(content, /^node scripts\/publish-all\.js$/m)
  assert.match(content, /node scripts\/publish-all\.js --execute/)
  assert.match(content, /separate, explicit user instruction/i)
  assert.match(content, /side-effect-free publication plan/i)
  assert.match(content, /project's CI\/release workflow/i)
  assert.match(content, /If no release gate is declared/i)
  assert.match(content, /deterministic failure/i)
  assert.doesNotMatch(content, /loop_engine|loop workflow/i)
})

test("init-deep teaches sparse deltas, canonical links, preservation, and inherited budgets", () => {
  const content = readSkill("init-deep")
  assert.match(content, /real local delta/i)
  assert.match(content, /canonical links/i)
  assert.match(content, /preserve existing AGENTS\.md files by default/i)
  assert.match(content, /diff/i)
  assert.match(content, /aggregate/i)
  assert.match(content, /deepest/i)
  assert.match(content, /--check/)
  assert.match(content, /Pi/)
  assert.match(content, /`find`/)
  assert.doesNotMatch(content, /loop_engine|loop workflow/i)
})

test("init-deep treats Pi discovery tools as conditional capabilities", () => {
  const content = readSkill("init-deep")
  assert.match(content, /On Pi, `read` and `bash` are the baseline/i)
  assert.match(content, /`ls`, `find`, and `grep` only when (?:they are )?actually exposed/i)
  assert.match(content, /otherwise[^\n]*`bash`[^\n]*(?:discovery|directory|search)/i)
  assert.match(content, /otherwise[^\n]*native[^\n]*(?:tool|discovery)/i)
  assert.doesNotMatch(content, /On Pi, use `ls`, `find`, `grep`, `read`, and `bash`/i)
})

test("init-deep --check accepts a fresh manifest deterministically", (t) => {
  const { root } = makeProject(t, {
    validationCommands: [{ cwd: ".", argv: [process.execPath, "-e", "process.exit(0)"] }],
  })
  const first = runCheck(root)
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.output.status, "ok")
  assert.equal(first.output.issues.length, 0)
  assert.equal(first.output.validationCommands.length, 1)
  assert.ok(first.output.maxContext.bytes > 0)
  assert.equal(first.output.maxContext.directory, "src")
  const second = runCheck(root)
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(second.output, first.output)
})

test("init-deep --check reports stale sources and does not run validation commands", (t) => {
  const marker = path.join(os.tmpdir(), `init-deep-marker-${process.pid}-${Date.now()}`)
  t.after(() => fs.rmSync(marker, { force: true }))
  const { root } = makeProject(t, {
    validationCommands: [
      {
        cwd: ".",
        argv: [
          process.execPath,
          "--input-type=module",
          "-e",
          "import fs from 'node:fs'; fs.writeFileSync(process.argv[1], 'ran')",
          marker,
        ],
      },
    ],
  })
  fs.appendFileSync(path.join(root, "src", "index.js"), "// changed\n")
  const result = runCheck(root)
  assert.equal(result.status, 1)
  assert.equal(result.output.status, "stale")
  assert.ok(result.output.issues.some((issue) => issue.code === "stale-source"))
  assert.equal(result.output.validationCommands.length, 0)
  assert.equal(fs.existsSync(marker), false)
})

test("init-deep --check budgets preserved and generated context at the deepest directory", (t) => {
  const rootText = `# Root\n\n${"r".repeat(120)}\n`
  const childText = `# Child\n\n${"c".repeat(120)}\n`
  const aggregateBytes = Buffer.byteLength(rootText) + Buffer.byteLength(childText)
  const { root, manifest } = makeProject(t, {
    rootText,
    childText,
    contextBudgetBytes: aggregateBytes - 1,
  })
  // The root file is pre-existing user work, not a generated manifest entry.
  manifest.files = manifest.files.slice(1)
  writeManifest(root, manifest)
  const result = runCheck(root)
  assert.equal(result.status, 1)
  const issue = result.output.issues.find((entry) => entry.code === "context-budget")
  assert.ok(issue)
  assert.equal(issue.directory, "src")
  assert.equal(issue.bytes, aggregateBytes)
  assert.equal(issue.budgetBytes, aggregateBytes - 1)
  assert.deepEqual(issue.files, ["AGENTS.md", "src/AGENTS.md"])
})

test("init-deep --check budgets a preserved child below a generated root", (t) => {
  const rootText = `# Root\n\n${"r".repeat(120)}\n`
  const childText = `# Child\n\n${"c".repeat(120)}\n`
  const aggregateBytes = Buffer.byteLength(rootText) + Buffer.byteLength(childText)
  const { root, manifest } = makeProject(t, {
    rootText,
    childText,
    contextBudgetBytes: aggregateBytes - 1,
  })
  manifest.files = manifest.files.slice(0, 1)
  writeManifest(root, manifest)
  const result = runCheck(root)
  assert.equal(result.status, 1)
  const issue = result.output.issues.find((entry) => entry.code === "context-budget")
  assert.ok(issue)
  assert.equal(issue.directory, "src")
  assert.equal(issue.bytes, aggregateBytes)
  assert.deepEqual(issue.files, ["AGENTS.md", "src/AGENTS.md"])
})

test("init-deep --check budgets preserved leaves when the manifest has no generated files", (t) => {
  const rootText = `# Root\n\n${"r".repeat(120)}\n`
  const childText = `# Child\n\n${"c".repeat(120)}\n`
  const aggregateBytes = Buffer.byteLength(rootText) + Buffer.byteLength(childText)
  const { root, manifest } = makeProject(t, {
    rootText,
    childText,
    contextBudgetBytes: aggregateBytes - 1,
  })
  manifest.files = []
  writeManifest(root, manifest)
  const result = runCheck(root)
  assert.equal(result.status, 1)
  const issue = result.output.issues.find((entry) => entry.code === "context-budget")
  assert.ok(issue)
  assert.equal(issue.directory, "src")
  assert.equal(issue.bytes, aggregateBytes)
  assert.deepEqual(issue.files, ["AGENTS.md", "src/AGENTS.md"])
})

test("init-deep --check detects edited outputs, broken links, and unsafe manifest paths", (t) => {
  const { root, manifest } = makeProject(t, {
    childText: "# Source\n\n[Canonical guide](missing-guide.md)\n",
  })
  const brokenLink = runCheck(root)
  assert.equal(brokenLink.status, 1)
  assert.ok(brokenLink.output.issues.some((issue) => issue.code === "missing-link"))

  fs.writeFileSync(path.join(root, "README.md"), "guide\n")
  fs.writeFileSync(
    path.join(root, "src", "AGENTS.md"),
    "# Source\n\n[Canonical guide](../README.md)\n"
  )
  manifest.files[1].sha256 = sha256(fs.readFileSync(path.join(root, "src", "AGENTS.md")))
  writeManifest(root, manifest)
  const fresh = runCheck(root)
  assert.equal(fresh.status, 0, fresh.stderr)

  fs.appendFileSync(path.join(root, "src", "AGENTS.md"), "Local edit\n")
  const edited = runCheck(root)
  assert.equal(edited.status, 1)
  assert.ok(edited.output.issues.some((issue) => issue.code === "modified-output"))

  fs.writeFileSync(
    path.join(root, "src", "AGENTS.md"),
    "# Source\n\n[Canonical guide](../README.md)\n"
  )
  manifest.files[1].sha256 = sha256(fs.readFileSync(path.join(root, "src", "AGENTS.md")))
  manifest.files[1].sources.push({ path: "../outside", kind: "file", sha256: sha256("outside") })
  writeManifest(root, manifest)
  const unsafe = runCheck(root)
  assert.equal(unsafe.status, 1)
  assert.ok(unsafe.output.issues.some((issue) => issue.code === "invalid-path"))
})

test("init-deep --check reports missing local reference targets and undefined references", (t) => {
  const { root, manifest } = makeProject(t, {
    childText: "# Source\n\n[Canonical guide][guide]\n\n[guide]: ../missing-guide.md\n",
  })
  const missing = runCheck(root)
  assert.equal(missing.status, 1)
  assert.ok(
    missing.output.issues.some(
      (issue) => issue.code === "missing-link" && issue.target === "../missing-guide.md"
    )
  )

  replaceChildContext(root, manifest, "# Source\n\n[Canonical guide][undefined]\n")
  const undefinedReference = runCheck(root)
  assert.equal(undefinedReference.status, 1)
  assert.ok(undefinedReference.output.issues.some((issue) => issue.code === "invalid-link"))
})

test("init-deep --check accepts valid full, collapsed, and shortcut local references", (t) => {
  const { root, manifest } = makeProject(t)
  fs.writeFileSync(path.join(root, "README.md"), "guide\n")
  replaceChildContext(
    root,
    manifest,
    [
      "# Source",
      "",
      "[Full guide][guide]",
      "[Collapsed guide][]",
      "[Shortcut guide]",
      "",
      "[guide]: ../README.md#release",
      "[Collapsed guide]: <../README.md>",
      '[Shortcut guide]: ../README.md "Canonical guide"',
      "",
    ].join("\n")
  )
  const result = runCheck(root)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.output.issues, [])
})

test("init-deep --check resolves escaped inline and reference destinations", (t) => {
  const { root, manifest } = makeProject(t)
  fs.writeFileSync(path.join(root, "guide(v1).md"), "guide\n")
  fs.writeFileSync(path.join(root, "space guide.md"), "guide\n")
  replaceChildContext(
    root,
    manifest,
    [
      "# Source",
      "",
      "[Inline guide](../guide\\(v1\\).md)",
      "[Reference guide][escaped]",
      "[Space guide][space]",
      "",
      "[escaped]: ../guide\\(v1\\).md",
      "[space]: <../space guide.md>",
      "",
    ].join("\n")
  )
  const result = runCheck(root)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.output.issues, [])
})

test("init-deep --check ignores code link examples but still reports real missing links and references", (t) => {
  const { root, manifest } = makeProject(t)
  replaceChildContext(
    root,
    manifest,
    [
      "# Source",
      "",
      "[Real missing](../missing-real-inline.md)",
      "",
      "```markdown",
      "[Fenced inline](missing-fenced-inline.md)",
      "[Fenced reference][fenced]",
      "[fenced]: missing-fenced-definition.md",
      "```",
      "",
      "    [Indented inline](missing-indented-inline.md)",
      "    [Indented reference][indented]",
      "    [indented]: missing-indented-definition.md",
      "",
      "`[Inline code](missing-inline-code.md)` and `[Inline reference][inline]`",
      "",
      "`[inline]: missing-inline-definition.md`",
      "",
      "[Real reference][real]",
      "",
      "[real]: ../missing-real-reference.md",
      "",
    ].join("\n")
  )
  const result = runCheck(root)
  assert.equal(result.status, 1)
  assert.deepEqual(
    result.output.issues.map((issue) => ({ code: issue.code, target: issue.target })),
    [
      { code: "missing-link", target: "../missing-real-inline.md" },
      { code: "missing-link", target: "../missing-real-reference.md" },
    ]
  )
})

test("init-deep --check surfaces a failed declared validation command without retrying", (t) => {
  const { root } = makeProject(t, {
    validationCommands: [{ cwd: ".", argv: [process.execPath, "-e", "process.exit(7)"] }],
  })
  const result = runCheck(root)
  assert.equal(result.status, 1)
  assert.ok(result.output.issues.some((issue) => issue.code === "validation-command"))
  assert.equal(result.output.validationCommands.length, 1)
  assert.equal(result.output.validationCommands[0].attempts, 1)
  assert.equal(result.output.validationCommands[0].status, 7)
})

test("Windows package-manager validation executes JavaScript CLI entries through Node with exact argv", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-init-deep-win-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const appData = path.join(root, "AppData")
  const globalPrefix = path.join(appData, "npm")
  const managers = [
    { name: "npm", entry: path.join("node_modules", "npm", "bin", "npm-cli.js") },
    { name: "npx", entry: path.join("node_modules", "npm", "bin", "npx-cli.js") },
    { name: "pnpm", entry: path.join("node_modules", "pnpm", "bin", "pnpm.cjs") },
    { name: "yarn", entry: path.join("node_modules", "yarn", "bin", "yarn.js") },
  ]
  const commands = []
  for (const manager of managers) {
    const cli = path.join(globalPrefix, manager.entry)
    const marker = path.join(root, `${manager.name}-argv.json`)
    fs.mkdirSync(path.dirname(cli), { recursive: true })
    fs.writeFileSync(
      cli,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)))\n`
    )
    manager.cli = cli
    manager.marker = marker
    manager.arguments = [manager.name, "check", "argument with spaces", ";", "&"]
    commands.push({
      cwd: root,
      displayCwd: ".",
      argv: manager.arguments,
      timeoutMs: 20_000,
      expectedExitCode: 0,
    })
  }
  fs.writeFileSync(path.join(globalPrefix, "npm.cmd"), "@exit 99\r\n")

  const { runValidationCommands } = await import(pathToFileURL(INIT_DEEP_CLI).href)
  assert.equal(typeof runValidationCommands, "function")
  const records = runValidationCommands(commands, {
    platform: "win32",
    execPath: process.execPath,
    env: { APPDATA: appData, PATH: "" },
  })
  for (const [index, manager] of managers.entries()) {
    const record = records[index]
    assert.equal(record.ok, true, record.errorMessage)
    assert.deepEqual(record.argv, manager.arguments)
    assert.deepEqual(record.resolvedArgv, [
      process.execPath,
      manager.cli,
      ...manager.arguments.slice(1),
    ])
    assert.deepEqual(
      JSON.parse(fs.readFileSync(manager.marker, "utf8")),
      manager.arguments.slice(1)
    )
    assert.ok(record.resolvedArgv.every((argument) => !argument.endsWith(".cmd")))
  }
})

test("Windows package-manager resolution fails actionably instead of spawning a cmd shim", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-init-deep-win-missing-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { runValidationCommands } = await import(pathToFileURL(INIT_DEEP_CLI).href)
  assert.equal(typeof runValidationCommands, "function")
  const [record] = runValidationCommands(
    [
      {
        cwd: root,
        displayCwd: ".",
        argv: ["pnpm.cmd", "--version"],
        timeoutMs: 20_000,
        expectedExitCode: 0,
      },
    ],
    {
      platform: "win32",
      execPath: path.join(root, "missing-node", "node.exe"),
      env: { APPDATA: path.join(root, "AppData"), PATH: "" },
    }
  )
  assert.equal(record.ok, false)
  assert.equal(record.status, null)
  assert.equal(record.error, "PACKAGE_MANAGER_CLI_NOT_FOUND")
  assert.match(record.errorMessage, /JavaScript CLI/i)
  assert.match(record.errorMessage, /absolute.*Node.*absolute.*CLI|argv.*Node.*CLI/i)
  assert.equal(record.resolvedArgv, undefined)
})

test("init-deep --check rejects unknown options and extra positional arguments as usage errors", (t) => {
  const { root } = makeProject(t)
  for (const option of ["--unknown", "-x", "--json=pretty"]) {
    const result = spawnSync(process.execPath, [INIT_DEEP_CLI, "--check", option, "--json"], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    })
    assert.equal(result.status, 2, option)
    assert.equal(result.stdout, "", option)
    assert.match(result.stderr, /Usage:/, option)
  }
  const extra = spawnSync(process.execPath, [INIT_DEEP_CLI, "--check", root, root, "--json"], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  })
  assert.equal(extra.status, 2)
  assert.equal(extra.stdout, "")
  assert.match(extra.stderr, /Usage:/)
})

test("init-deep fingerprint rejects unsupported dash-prefixed operands and option-like kinds", (t) => {
  const { root } = makeProject(t)
  const invocations = [
    ["fingerprint", "--unknown", "package.json"],
    ["fingerprint", root, "--unknown"],
    ["fingerprint", root, "package.json", "--unknown"],
    ["fingerprint", root, "package.json", "--file"],
  ]
  for (const args of invocations) {
    const result = spawnSync(process.execPath, [INIT_DEEP_CLI, ...args], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    })
    assert.equal(result.status, 2, args.join(" "))
    assert.equal(result.stdout, "", args.join(" "))
    assert.match(result.stderr, /Usage:/, args.join(" "))
  }
})

test("init-deep help never conceals unknown arguments, while valid help alone succeeds", (t) => {
  const { root } = makeProject(t)
  const invalid = [
    ["--unknown", "--help"],
    ["--help", "--unknown"],
    ["--check", "--unknown", "--help"],
    ["fingerprint", root, "package.json", "--unknown", "--help"],
  ]
  for (const args of invalid) {
    const result = spawnSync(process.execPath, [INIT_DEEP_CLI, ...args], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    })
    assert.equal(result.status, 2, args.join(" "))
    assert.equal(result.stdout, "", args.join(" "))
    assert.match(result.stderr, /Usage:/, args.join(" "))
  }
  for (const help of ["--help", "-h"]) {
    const result = spawnSync(process.execPath, [INIT_DEEP_CLI, help], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    })
    assert.equal(result.status, 0, help)
    assert.match(result.stdout, /Usage:/, help)
    assert.equal(result.stderr, "", help)
  }
})

test("init-deep fingerprint provides deterministic file and directory-listing hashes", (t) => {
  const { root } = makeProject(t)
  const file = spawnSync(process.execPath, [INIT_DEEP_CLI, "fingerprint", root, "package.json"], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  })
  assert.equal(file.status, 0, file.stderr)
  assert.deepEqual(JSON.parse(file.stdout), {
    path: "package.json",
    kind: "file",
    sha256: sha256(fs.readFileSync(path.join(root, "package.json"))),
  })
  const listing = spawnSync(process.execPath, [INIT_DEEP_CLI, "fingerprint", root, "src"], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  })
  assert.equal(listing.status, 0, listing.stderr)
  assert.deepEqual(JSON.parse(listing.stdout), {
    path: "src",
    kind: "listing",
    sha256: listingHash(root, path.join(root, "src")),
  })
})
