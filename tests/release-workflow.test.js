import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")
const PACKAGE_DEFINITIONS = [
  { id: "core", name: "@omagents/core" },
  { id: "opencode", name: "@omagents/omagents" },
  { id: "codex", name: "@omagents/omagents-codex" },
  { id: "dsh", name: "@omagents/omagents-dsh" },
  { id: "pi", name: "@omagents/omagents-pi" },
]
const HOST_NAMES = PACKAGE_DEFINITIONS.slice(1).map(({ name }) => name)
const VERSIONED_FILES = [
  "package.json",
  "package-lock.json",
  ...PACKAGE_DEFINITIONS.map(({ id }) => `packages/${id}/package.json`),
]

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"))
}

function snapshotVersionedFiles(root) {
  return VERSIONED_FILES.map((file) => fs.readFileSync(path.join(root, file), "utf8"))
}

function createHeldLease(root) {
  const leasePath = path.join(root, ".omagents", "release-lease")
  fs.mkdirSync(leasePath, { recursive: true })
  writeJson(path.join(leasePath, "owner.json"), {
    pid: 999999,
    operation: "existing-release",
    acquiredAt: "2026-01-01T00:00:00.000Z",
  })
  return leasePath
}

const RELEASE_TAG = `v${readJson(path.join(ROOT, "package.json")).version}`

function makeWorkspace(t, version = "0.14.1") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-release-test-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  writeJson(path.join(root, "package.json"), {
    name: "@omagents/omagents",
    version,
    private: true,
    workspaces: ["packages/*"],
  })
  const lockPackages = {
    "": { name: "@omagents/omagents", version },
  }
  for (const definition of PACKAGE_DEFINITIONS) {
    const manifest = {
      name: definition.name,
      version,
      ...(definition.id === "core" ? {} : { dependencies: { "@omagents/core": version } }),
    }
    writeJson(path.join(root, "packages", definition.id, "package.json"), manifest)
    lockPackages[`packages/${definition.id}`] = structuredClone(manifest)
  }
  writeJson(path.join(root, "package-lock.json"), {
    name: "@omagents/omagents",
    version,
    lockfileVersion: 3,
    requires: true,
    packages: lockPackages,
  })
  return root
}

async function releaseUtils() {
  return import("../scripts/release-utils.js")
}

async function versionSetter() {
  return import("../scripts/set-release-version.js")
}

async function releaseChecker() {
  return import("../scripts/check-release.js")
}

async function releasePublisher() {
  return import("../scripts/publish-all.js")
}

function fakeArtifacts(version = "0.14.1") {
  return {
    version,
    artifacts: PACKAGE_DEFINITIONS.map(({ id, name }) => ({
      id,
      name,
      version,
      tarball: path.join("artifacts", `${id}.tgz`),
    })),
  }
}

test("root runtime contract matches DSH, the lockfile, and the Node version manifest", async () => {
  const rootManifest = readJson(path.join(ROOT, "package.json"))
  const dshManifest = readJson(path.join(ROOT, "packages/dsh/package.json"))
  const lockfile = readJson(path.join(ROOT, "package-lock.json"))

  assert.equal(dshManifest.engines.node, "^24.22.3 || >=26.13.1")
  assert.equal(rootManifest.engines?.node, dshManifest.engines.node)
  assert.equal(lockfile.packages[""].engines?.node, dshManifest.engines.node)
  assert.equal(fs.readFileSync(path.join(ROOT, ".nvmrc"), "utf8").trim(), "24.22.3")
})

test("release plan aligns all versions and publishes Core before sequential hosts", async () => {
  const { readReleasePlan } = await releaseUtils()
  const rootVersion = readJson(path.join(ROOT, "package.json")).version
  const plan = readReleasePlan(ROOT)

  assert.deepEqual(
    plan.packages.map((pkg) => pkg.version),
    Array(5).fill(rootVersion)
  )
  assert.deepEqual(plan.publishOrder, ["core", "opencode", "codex", "dsh", "pi"])
  assert.deepEqual(
    plan.packages.map((pkg) => pkg.name),
    [
      "@omagents/core",
      "@omagents/omagents",
      "@omagents/omagents-codex",
      "@omagents/omagents-dsh",
      "@omagents/omagents-pi",
    ]
  )
  for (const host of plan.hosts) {
    assert.equal(host.dependencies["@omagents/core"], rootVersion)
    for (const otherHost of HOST_NAMES) {
      assert.equal(host.dependencies[otherHost], undefined)
    }
  }
})

test("version setter updates five manifests, the private root, exact Core ranges, and lockfile", async (t) => {
  const root = makeWorkspace(t)
  const { setReleaseVersion } = await versionSetter()

  const plan = setReleaseVersion("1.2.3-rc.1+build.4", { root, gitStatus: () => "" })

  assert.equal(plan.version, "1.2.3-rc.1+build.4")
  assert.equal(readJson(path.join(root, "package.json")).version, plan.version)
  const lock = readJson(path.join(root, "package-lock.json"))
  assert.equal(lock.version, plan.version)
  assert.equal(lock.packages[""].version, plan.version)
  for (const definition of PACKAGE_DEFINITIONS) {
    const manifest = readJson(path.join(root, "packages", definition.id, "package.json"))
    assert.equal(manifest.version, plan.version)
    assert.equal(lock.packages[`packages/${definition.id}`].version, plan.version)
    if (definition.id !== "core") {
      assert.equal(manifest.dependencies["@omagents/core"], plan.version)
      assert.equal(
        lock.packages[`packages/${definition.id}`].dependencies["@omagents/core"],
        plan.version
      )
    }
  }
})

test("version setter updates the release-candidate marker in root READMEs", async (t) => {
  const root = makeWorkspace(t, "0.14.1")
  fs.writeFileSync(
    path.join(root, "README.md"),
    "The current release candidate aligns all five packages at **0.14.1**.\n"
  )
  fs.writeFileSync(
    path.join(root, "README.zh-cn.md"),
    "当前发布候选版本将五个软件包统一为 **0.14.1**。\n"
  )
  fs.writeFileSync(path.join(root, "README.notes.md"), "unrelated 10.14.10 and 0.14.10 token\n")
  const { setReleaseVersion } = await versionSetter()
  const plan = setReleaseVersion("0.15.0", { root, gitStatus: () => "" })
  assert.equal(plan.version, "0.15.0")
  assert.match(fs.readFileSync(path.join(root, "README.md"), "utf8"), /\*\*0\.15\.0\*\*/)
  assert.match(fs.readFileSync(path.join(root, "README.zh-cn.md"), "utf8"), /\*\*0\.15\.0\*\*/)
  assert.equal(
    fs.readFileSync(path.join(root, "README.notes.md"), "utf8"),
    "unrelated 10.14.10 and 0.14.10 token\n",
    "digits embedded in another version are never rewritten"
  )
})

test("version setter rejects invalid exact SemVer without touching fixture files", async (t) => {
  const root = makeWorkspace(t)
  const { setReleaseVersion } = await versionSetter()
  const trackedFiles = [
    "package.json",
    "package-lock.json",
    ...PACKAGE_DEFINITIONS.map(({ id }) => `packages/${id}/package.json`),
  ]
  const before = trackedFiles.map((file) => fs.readFileSync(path.join(root, file), "utf8"))

  for (const version of ["v1.2.3", "1.2", "01.2.3", "1.2.3.4", "^1.2.3", "1.2.3-01", ""]) {
    assert.throws(
      () => setReleaseVersion(version, { root, gitStatus: () => "" }),
      /exact SemVer/i,
      version
    )
  }
  assert.deepEqual(
    trackedFiles.map((file) => fs.readFileSync(path.join(root, file), "utf8")),
    before
  )
})

test("version setter refuses a dirty worktree before writing", async (t) => {
  const root = makeWorkspace(t)
  const { setReleaseVersion } = await versionSetter()
  const manifestPath = path.join(root, "packages/core/package.json")
  const before = fs.readFileSync(manifestPath, "utf8")

  assert.throws(
    () => setReleaseVersion("2.0.0", { root, gitStatus: () => " M package.json\n" }),
    /clean working tree/i
  )
  assert.equal(fs.readFileSync(manifestPath, "utf8"), before)
})

test("version setter refuses an existing release lease without stealing it or touching files", async (t) => {
  const root = makeWorkspace(t)
  const leasePath = createHeldLease(root)
  const ownerPath = path.join(leasePath, "owner.json")
  const ownerBefore = fs.readFileSync(ownerPath, "utf8")
  const before = snapshotVersionedFiles(root)
  const { setReleaseVersion } = await versionSetter()

  assert.throws(
    () => setReleaseVersion("2.0.0", { root, gitStatus: () => "" }),
    /release lease|another release/i
  )
  assert.deepEqual(snapshotVersionedFiles(root), before)
  assert.equal(fs.readFileSync(ownerPath, "utf8"), ownerBefore)
})

test("version setter rolls back every file when a staged replacement fails", async (t) => {
  const root = makeWorkspace(t)
  const before = snapshotVersionedFiles(root)
  const { setReleaseVersion } = await versionSetter()
  let replacements = 0

  assert.throws(
    () =>
      setReleaseVersion("2.0.0", {
        root,
        gitStatus: () => "",
        replaceFile(source, target) {
          replacements += 1
          if (replacements === 4) throw new Error("injected replacement failure")
          fs.renameSync(source, target)
        },
      }),
    /injected replacement failure/
  )
  assert.deepEqual(
    snapshotVersionedFiles(root),
    before,
    "a failure between replacements must restore every original byte"
  )
  assert.equal(fs.existsSync(path.join(root, ".omagents", "release-lease")), false)

  const plan = setReleaseVersion("2.0.0", { root, gitStatus: () => "" })
  assert.equal(plan.version, "2.0.0")
})

test("release checker refuses a dirty publish checkout before running any gate", async () => {
  const { checkRelease } = await releaseChecker()
  const commands = []

  await assert.rejects(
    checkRelease({
      root: ROOT,
      gitStatus: () => "?? release-notes.txt\n",
      runNpm: async (args) => commands.push(args),
    }),
    /clean working tree/i
  )
  assert.deepEqual(commands, [])
})

test("a rebuilt dist does not count as a dirty worktree, but source edits still fail", async () => {
  const { assertCleanWorkingTree } = await import("../scripts/release-utils.js")
  // The release prepack rebuilds dist and tsc output is not byte-stable across
  // checkouts, so a rebuilt dist is not a source change.
  assert.doesNotThrow(() =>
    assertCleanWorkingTree(ROOT, () => " M packages/dsh/dist/client/components/JobTable.js\n")
  )
  assert.throws(
    () =>
      assertCleanWorkingTree(
        ROOT,
        () =>
          " M packages/dsh/dist/client/components/JobTable.js\n M packages/dsh/src/host/index.ts\n"
      ),
    /clean working tree/i
  )
  assert.throws(
    () => assertCleanWorkingTree(ROOT, () => " M packages/dsh/src/host/index.ts\n"),
    /clean working tree/i
  )
})

test("release checker runs build, full tests, inspected packs, clean-room installs, and browser checks", async () => {
  const { checkRelease } = await releaseChecker()
  const events = []

  const result = await checkRelease({
    root: ROOT,
    gitStatus: () => "",
    echo: false,
    runNpm: async (args) => {
      events.push(`npm ${args.join(" ")}`)
      return { stdout: "", stderr: "" }
    },
    inspectArtifacts: async (plan) => {
      events.push(`inspect:${plan.version}`)
      return fakeArtifacts(plan.version)
    },
  })

  assert.deepEqual(events, [
    "npm run format:check",
    "npm run build --workspace @omagents/omagents-dsh",
    "npm test",
    "npm run test:eval -- --suite all",
    "npm run pack:all",
    `inspect:${readJson(path.join(ROOT, "package.json")).version}`,
    "npm run test:packed",
    "npm run test:browser",
  ])
  assert.equal(result.artifacts.artifacts.length, 5)
})

test("release checker runs the full lifecycle eval before packing and stops when it fails", async () => {
  const { checkRelease } = await releaseChecker()
  const events = []

  await assert.rejects(
    checkRelease({
      root: ROOT,
      gitStatus: () => "",
      echo: false,
      runNpm: async (args) => {
        events.push(`npm ${args.join(" ")}`)
        if (args[0] === "run" && args[1] === "test:eval") throw new Error("lifecycle eval failed")
      },
      inspectArtifacts: async () => {
        events.push("inspect")
        return fakeArtifacts()
      },
    }),
    /lifecycle eval failed/
  )
  assert.deepEqual(events, [
    "npm run format:check",
    "npm run build --workspace @omagents/omagents-dsh",
    "npm test",
    "npm run test:eval -- --suite all",
  ])
  assert.ok(!events.some((event) => event.includes("pack:all")))
})

test("release checker rejects a second concurrent run and releases its lease in finally", async (t) => {
  const root = makeWorkspace(t)
  const { checkRelease } = await releaseChecker()
  let announceFirstGate
  let unblockFirstGate
  const firstGateStarted = new Promise((resolve) => {
    announceFirstGate = resolve
  })
  const firstGateBlocked = new Promise((resolve) => {
    unblockFirstGate = resolve
  })
  const first = checkRelease({
    root,
    gitStatus: () => "",
    echo: false,
    runNpm: async () => {
      announceFirstGate()
      await firstGateBlocked
      throw new Error("first gate stopped")
    },
  })
  await firstGateStarted
  const secondCommands = []

  try {
    await assert.rejects(
      checkRelease({
        root,
        gitStatus: () => "",
        echo: false,
        runNpm: async (args) => {
          secondCommands.push(args)
          throw new Error("the second gate must not run")
        },
      }),
      /release lease|another release/i
    )
    assert.deepEqual(secondCommands, [])
    assert.equal(readJson(path.join(root, ".omagents/release-lease/owner.json")).pid, process.pid)
  } finally {
    unblockFirstGate()
    await assert.rejects(first, /first gate stopped/)
  }
  const leasePath = path.join(root, ".omagents", "release-lease")
  assert.equal(fs.existsSync(leasePath), false, "a failed gate must still release its lease")

  await assert.rejects(
    checkRelease({
      root,
      gitStatus: () => "",
      echo: false,
      runNpm: async () => {
        throw new Error("retry stopped")
      },
    }),
    /retry stopped/
  )
  assert.equal(fs.existsSync(leasePath), false)
})

test("publisher without --execute is a side-effect-free plan", async () => {
  const { publishAll } = await releasePublisher()
  let touched = false

  const result = await publishAll({
    root: ROOT,
    execute: false,
    preflight: async () => {
      touched = true
    },
    getPublishedVersion: async () => {
      touched = true
    },
    publishPackage: async () => {
      touched = true
    },
  })

  assert.equal(result.execute, false)
  assert.deepEqual(result.publishOrder, ["core", "opencode", "codex", "dsh", "pi"])
  assert.equal(touched, false)
})

test("publisher execute refuses an existing lease before preflight or registry access", async (t) => {
  const root = makeWorkspace(t)
  const leasePath = createHeldLease(root)
  const { publishAll } = await releasePublisher()
  let touched = false

  await assert.rejects(
    publishAll({
      root,
      execute: true,
      releaseTag: "v0.14.1",
      preflight: async () => {
        touched = true
      },
      inspectArtifacts: async (plan) => fakeArtifacts(plan.version),
      getPublishedVersion: async (pkg) => {
        touched = true
        return pkg.version
      },
    }),
    /release lease|another release/i
  )
  assert.equal(touched, false)
  assert.equal(fs.existsSync(path.join(leasePath, "owner.json")), true)
})

test("publisher shares its lease with the real checker and releases it after resume skips", async (t) => {
  const root = makeWorkspace(t)
  const { publishAll } = await releasePublisher()
  const { checkRelease } = await releaseChecker()

  const result = await publishAll({
    root,
    execute: true,
    releaseTag: "v0.14.1",
    echo: false,
    preflight: async (options) => {
      const ownerPath = path.join(root, ".omagents/release-lease/owner.json")
      assert.equal(fs.existsSync(ownerPath), true, "execute must acquire its lease first")
      assert.equal(readJson(ownerPath).pid, process.pid)
      await checkRelease({
        ...options,
        gitStatus: () => "",
        runNpm: async () => ({ stdout: "", stderr: "" }),
        inspectArtifacts: async (plan) => fakeArtifacts(plan.version),
      })
    },
    inspectArtifacts: async (plan) => fakeArtifacts(plan.version),
    getPublishedVersion: async (pkg) => pkg.version,
  })

  assert.ok(result.every(({ action }) => action === "skipped"))
  assert.equal(fs.existsSync(path.join(root, ".omagents", "release-lease")), false)
})

test("publisher completes the full clean preflight and artifact inspection before registry access", async () => {
  const { publishAll } = await releasePublisher()
  const events = []

  await assert.rejects(
    publishAll({
      root: ROOT,
      execute: true,
      releaseTag: RELEASE_TAG,
      preflight: async ({ allowDirty }) => {
        events.push(`preflight:allowDirty=${allowDirty}`)
      },
      inspectArtifacts: async () => {
        events.push("artifacts")
        throw new Error("stale artifact")
      },
      getPublishedVersion: async () => {
        events.push("registry")
        return null
      },
    }),
    /stale artifact/
  )
  assert.deepEqual(events, ["preflight:allowDirty=false", "artifacts"])
})

test("publisher confirms the exact Core registry version before publishing hosts", async () => {
  const { publishAll, REGISTRY_CONFIRM_ATTEMPTS, REGISTRY_CONFIRM_INTERVAL_MS } =
    await releasePublisher()
  const registry = new Map()
  const events = []
  let coreConfirmationAttempts = 0

  const result = await publishAll({
    root: ROOT,
    execute: true,
    releaseTag: RELEASE_TAG,
    echo: false,
    preflight: async () => events.push("preflight"),
    inspectArtifacts: async (plan) => {
      events.push("artifacts")
      return fakeArtifacts(plan.version)
    },
    getPublishedVersion: async (pkg) => {
      events.push(`view:${pkg.id}`)
      if (pkg.id === "core" && registry.has("core")) {
        coreConfirmationAttempts += 1
        if (coreConfirmationAttempts === 1) return null
      }
      return registry.get(pkg.id) ?? null
    },
    publishPackage: async (pkg) => {
      events.push(`publish:${pkg.id}`)
      registry.set(pkg.id, pkg.version)
    },
    delay: async (milliseconds) => events.push(`wait:${milliseconds}`),
  })

  assert.deepEqual(
    events.filter((event) => event.startsWith("publish:")),
    ["publish:core", "publish:opencode", "publish:codex", "publish:dsh", "publish:pi"]
  )
  const corePublish = events.indexOf("publish:core")
  const firstHostPublish = events.indexOf("publish:opencode")
  assert.equal(events[corePublish + 1], "view:core")
  assert.equal(events[corePublish + 2], `wait:${REGISTRY_CONFIRM_INTERVAL_MS}`)
  // npm processes a publish asynchronously and also caches packuments for five
  // minutes, so the default budget must comfortably exceed both windows.
  assert.ok(
    REGISTRY_CONFIRM_INTERVAL_MS * (REGISTRY_CONFIRM_ATTEMPTS - 1) >= 15 * 60 * 1000,
    "registry confirmation must allow at least fifteen minutes of processing/propagation"
  )
  assert.equal(events[corePublish + 3], "view:core")
  assert.ok(corePublish < firstHostPublish)
  assert.ok(events.lastIndexOf("view:core", firstHostPublish) > corePublish)
  assert.deepEqual(
    result.map(({ id, action }) => [id, action]),
    [
      ["core", "published"],
      ["opencode", "published"],
      ["codex", "published"],
      ["dsh", "published"],
      ["pi", "published"],
    ]
  )
})

test("getPublishedVersion revalidates the npm cache and maps a missing version to null", async () => {
  const { getPublishedVersion } = await releasePublisher()
  const calls = []
  const version = await getPublishedVersion(
    { name: "@omagents/core", version: "0.18.5" },
    {
      runNpm: async (args) => {
        calls.push(args)
        return { stdout: '"0.18.5"\n' }
      },
    }
  )
  assert.equal(version, "0.18.5")
  assert.deepEqual(calls[0].slice(0, 2), ["view", "@omagents/core@0.18.5"])
  assert.ok(
    calls[0].includes("--prefer-online"),
    "confirmation must bypass npm's five-minute packument cache"
  )
  assert.equal(
    await getPublishedVersion(
      { name: "@omagents/core", version: "0.18.5" },
      {
        runNpm: async () => {
          throw new Error("npm error code E404")
        },
      }
    ),
    null
  )
})

test("a slow registry that takes a minute to surface still confirms within budget", async () => {
  const { publishAll } = await releasePublisher()
  const version = readJson(path.join(ROOT, "package.json")).version
  const registry = new Map()
  const views = new Map()
  const waits = []
  // Simulate npm's async publish processing: the version stays invisible for
  // 60 checks (10 minutes of the default 15-minute budget) before surfacing.
  const lag = 60

  const result = await publishAll({
    root: ROOT,
    execute: true,
    releaseTag: RELEASE_TAG,
    echo: false,
    preflight: async () => {},
    inspectArtifacts: async (plan) => fakeArtifacts(plan.version),
    getPublishedVersion: async (pkg) => {
      // The preflight pass runs before any publish, so every package is absent.
      if (!registry.has(pkg.id)) return null
      const count = (views.get(pkg.id) ?? 0) + 1
      views.set(pkg.id, count)
      return count > lag ? pkg.version : null
    },
    publishPackage: async (pkg) => registry.set(pkg.id, pkg.version),
    delay: async (milliseconds) => waits.push(milliseconds),
  })

  assert.deepEqual(
    result.map(({ id, action }) => [id, action]),
    [
      ["core", "published"],
      ["opencode", "published"],
      ["codex", "published"],
      ["dsh", "published"],
      ["pi", "published"],
    ]
  )
  // Each package: one preflight view + `lag` confirmation views, i.e. `lag`
  // waits, all inside the default attempt budget.
  assert.equal(waits.length, 5 * lag)
  assert.ok(waits.every((milliseconds) => milliseconds > 0))
})

test("resume skips registry-verified packages and never republishes them", async () => {
  const { publishAll } = await releasePublisher()
  const version = readJson(path.join(ROOT, "package.json")).version
  const registry = new Map([
    ["core", version],
    ["opencode", version],
  ])
  const publishes = []
  const options = {
    root: ROOT,
    execute: true,
    releaseTag: RELEASE_TAG,
    echo: false,
    preflight: async () => {},
    inspectArtifacts: async (plan) => fakeArtifacts(plan.version),
    getPublishedVersion: async (pkg) => registry.get(pkg.id) ?? null,
    publishPackage: async (pkg) => {
      publishes.push(pkg.id)
      registry.set(pkg.id, pkg.version)
    },
  }

  await publishAll(options)
  assert.deepEqual(publishes, ["codex", "dsh", "pi"])

  publishes.length = 0
  const resumed = await publishAll(options)
  assert.deepEqual(publishes, [])
  assert.ok(resumed.every(({ action }) => action === "skipped"))
})

test("registry preflight failure prevents every publish", async () => {
  const { publishAll } = await releasePublisher()
  const publishes = []

  await assert.rejects(
    publishAll({
      root: ROOT,
      execute: true,
      releaseTag: RELEASE_TAG,
      preflight: async () => {},
      inspectArtifacts: async (plan) => fakeArtifacts(plan.version),
      getPublishedVersion: async (pkg) => {
        if (pkg.id === "codex") throw new Error("registry unavailable")
        return null
      },
      publishPackage: async (pkg) => publishes.push(pkg.id),
    }),
    /registry unavailable/
  )
  assert.deepEqual(publishes, [])
})

test("publish workflow serializes each tag without cancelling an in-flight publish", () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/publish.yml"), "utf8")

  assert.match(workflow, /^concurrency:\r?$/m)
  assert.match(workflow, /^ {2}group:\s*[^\n]*\$\{\{ github\.ref_name \}\}/m)
  assert.match(workflow, /^ {2}cancel-in-progress:\s*false\r?$/m)
})

test("release workflow retains OIDC, requires the clean final gate, and has no placeholder token", async () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/publish.yml"), "utf8")

  assert.match(workflow, /id-token:\s*write/)
  assert.match(
    workflow,
    /uses:\s*actions\/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7\.1\.0/
  )
  assert.match(workflow, /python-version:\s*["']3\.12["']/)
  assert.match(workflow, /python -m venv \.omagents\/ci-venv/)
  assert.match(
    workflow,
    /\$\{\{ github\.workspace \}\}\/\.omagents\/ci-venv\/bin\/python -m pip install jinja2/
  )
  assert.match(
    workflow,
    /OMAGENTS_TEST_PYTHON:\s*\$\{\{ github\.workspace \}\}\/\.omagents\/ci-venv\/bin\/python/
  )
  assert.match(workflow, /OMAGENTS_PLAYWRIGHT_WITH_DEPS:\s*["']1["']/)
  assert.match(workflow, /node scripts\/publish-all\.js --execute/)
  assert.doesNotMatch(workflow, /release:check[^\n]*--allow-dirty/)
  assert.doesNotMatch(workflow, /publish-all\.js[^\n]*--allow-dirty/)
  assert.doesNotMatch(workflow, /NODE_AUTH_TOKEN|registry-url/)
})

test("release workflow creates an idempotent GitHub Release after npm publication", () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/publish.yml"), "utf8")
  const publishIndex = workflow.indexOf("node scripts/publish-all.js --execute")
  const releaseIndex = workflow.indexOf("- name: Create GitHub Release")

  assert.match(workflow, /contents:\s*write/)
  assert.ok(publishIndex >= 0)
  assert.ok(releaseIndex > publishIndex, "GitHub Release must follow successful npm publication")

  const releaseStep = workflow.slice(releaseIndex)
  assert.match(releaseStep, /if:\s*success\(\)/)
  assert.match(releaseStep, /GH_TOKEN:\s*\$\{\{ github\.token \}\}/)
  const viewIndex = releaseStep.indexOf('if ! gh release view "${GITHUB_REF_NAME}"')
  const createIndex = releaseStep.indexOf('gh release create "${GITHUB_REF_NAME}"')
  assert.ok(viewIndex >= 0, "existing Releases must be detected before creation")
  assert.ok(createIndex > viewIndex, "creation must be guarded by the existing Release check")
  assert.match(releaseStep, /--title "\$\{GITHUB_REF_NAME\}"/)
  assert.match(releaseStep, /--generate-notes/)
  assert.match(releaseStep, /--verify-tag/)
})

test("pack manifest readback rejects a missing or tampered tarball", async (t) => {
  const { readPackManifest } = await import("../scripts/pack-all.js")
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pack-readback-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const manifestPath = path.join(directory, "pack-manifest.json")
  const artifacts = PACKAGE_DEFINITIONS.map(({ id, name }) => {
    const tarball = path.join(directory, `${id}.tgz`)
    const bytes = Buffer.from(`inspected ${id} tarball bytes\n`)
    fs.writeFileSync(tarball, bytes)
    return {
      id,
      name,
      version: "0.0.0",
      tarball,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    }
  })
  fs.writeFileSync(manifestPath, JSON.stringify({ artifacts }))

  assert.equal(readPackManifest(manifestPath).artifacts.length, 5)
  fs.appendFileSync(artifacts[1].tarball, "tampered\n")
  assert.throws(() => readPackManifest(manifestPath), /Packed tarball checksum changed/)
  fs.rmSync(artifacts[1].tarball)
  assert.throws(() => readPackManifest(manifestPath), /Missing packed tarball/)
})

test("dist comparison identifies stable, unstable, and non-common artifacts by SHA-256", async (t) => {
  const { compareDistArtifacts } = await import("../scripts/reproducible-dist.js")
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-dist-compare-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const first = path.join(directory, "first")
  const second = path.join(directory, "second")
  for (const root of [first, second]) fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(first, "stable.js"), "same\n")
  fs.writeFileSync(path.join(second, "stable.js"), "same\n")
  fs.writeFileSync(path.join(first, "unstable.js"), "first\n")
  fs.writeFileSync(path.join(second, "unstable.js"), "second\n")
  fs.writeFileSync(path.join(first, "first-only.js"), "first only\n")
  fs.writeFileSync(path.join(second, "second-only.js"), "second only\n")

  const comparison = compareDistArtifacts(first, second)
  assert.deepEqual(comparison.summary, {
    total: 4,
    stable: 1,
    unstable: 1,
    onlyInFirst: 1,
    onlyInSecond: 1,
    reproducible: false,
  })
  assert.deepEqual(
    comparison.artifacts.map(({ path, status }) => [path, status]),
    [
      ["first-only.js", "only-in-first"],
      ["second-only.js", "only-in-second"],
      ["stable.js", "stable"],
      ["unstable.js", "unstable"],
    ]
  )
  const artifacts = Object.fromEntries(
    comparison.artifacts.map((artifact) => [artifact.path, artifact])
  )
  assert.match(artifacts["stable.js"].firstSha256, /^[a-f0-9]{64}$/)
  assert.equal(artifacts["stable.js"].firstSha256, artifacts["stable.js"].secondSha256)
  assert.notEqual(artifacts["unstable.js"].firstSha256, artifacts["unstable.js"].secondSha256)
  assert.equal(artifacts["first-only.js"].secondSha256, null)
  assert.equal(artifacts["second-only.js"].firstSha256, null)
})

test("reproducible dist verification builds two isolated copies without touching source or dist", async (t) => {
  const { verifyReproducibleDist } = await import("../scripts/reproducible-dist.js")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-dist-verifier-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeJson(path.join(root, "package.json"), {
    name: "reproducible-dist-fixture",
    private: true,
    workspaces: ["packages/*"],
  })
  writeJson(path.join(root, "package-lock.json"), { lockfileVersion: 3, packages: {} })
  writeJson(path.join(root, "packages/core/package.json"), {
    name: "@omagents/core",
    version: "0.0.0",
  })
  fs.mkdirSync(path.join(root, "packages/core/src"), { recursive: true })
  fs.writeFileSync(path.join(root, "packages/core/src/index.js"), "export {}\n")
  writeJson(path.join(root, "packages/dsh/package.json"), {
    name: "@omagents/omagents-dsh",
    version: "0.0.0",
  })
  const sourcePath = path.join(root, "packages/dsh/src/host/index.ts")
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true })
  fs.writeFileSync(sourcePath, "export const fixture = true\n")
  fs.writeFileSync(path.join(root, "packages/dsh/tsconfig.json"), "{}\n")
  fs.writeFileSync(path.join(root, "packages/dsh/tsdown.client.config.ts"), "export default {}\n")
  writeJson(path.join(root, "packages/dsh/node_modules/@types/react/package.json"), {
    name: "@types/react",
    version: "0.0.0",
  })
  const trackedDistPath = path.join(root, "packages/dsh/dist/client.js")
  fs.mkdirSync(path.dirname(trackedDistPath), { recursive: true })
  fs.writeFileSync(trackedDistPath, "tracked output must remain unchanged\n")
  fs.mkdirSync(path.join(root, "node_modules"))
  const tempBase = path.join(root, "temp")
  const builds = []

  const report = await verifyReproducibleDist({
    root,
    tempBase,
    runNpm: async (args, { cwd }) => {
      builds.push({ args, cwd })
      assert.deepEqual(args, ["run", "build", "--workspace", "@omagents/omagents-dsh"])
      assert.notEqual(cwd, root)
      assert.equal(fs.existsSync(path.join(cwd, "packages/dsh/dist")), false)
      assert.equal(
        fs.readFileSync(path.join(cwd, "packages/dsh/src/host/index.ts"), "utf8"),
        "export const fixture = true\n"
      )
      assert.equal(
        readJson(path.join(cwd, "packages/dsh/node_modules/@types/react/package.json")).name,
        "@types/react",
        "workspace-local dependencies must be visible inside each isolated copy"
      )
      fs.mkdirSync(path.join(cwd, "packages/dsh/dist/host"), { recursive: true })
      fs.writeFileSync(path.join(cwd, "packages/dsh/dist/host/index.js"), "export {}\n")
      fs.writeFileSync(path.join(cwd, "packages/dsh/dist/client.js"), "client\n")
      return { stdout: "built\n", stderr: "" }
    },
  })

  assert.equal(builds.length, 2)
  assert.notEqual(builds[0].cwd, builds[1].cwd)
  assert.deepEqual(report.summary, {
    total: 2,
    stable: 2,
    unstable: 0,
    onlyInFirst: 0,
    onlyInSecond: 0,
    reproducible: true,
  })
  assert.equal(report.trackedDist.unchanged, true)
  assert.equal(fs.readFileSync(sourcePath, "utf8"), "export const fixture = true\n")
  assert.equal(fs.readFileSync(trackedDistPath, "utf8"), "tracked output must remain unchanged\n")
  assert.deepEqual(fs.readdirSync(tempBase), [], "both temporary build copies must be removed")
})

// --- offline cache seal and browser fail-fast -------------------------------

function fakeCacheIndex(cacheDir, { resolved, integrity }) {
  const indexDirectory = path.join(cacheDir, "_cacache", "index-v5", "aa", "bb")
  fs.mkdirSync(indexDirectory, { recursive: true })
  const name = `fixture-index-${integrity.replace(/[^a-z0-9]/gi, "")}`
  fs.writeFileSync(
    path.join(indexDirectory, name),
    `deadbeef\t${JSON.stringify({
      key: `make-fetch-happen:request-cache:${resolved}`,
      integrity,
    })}\n`
  )
}

test("offline seal verification is network-free and fails fast when the seal is missing", async (t) => {
  const { verifyOfflineCacheSeal } = await import("../scripts/packed-harness.js")
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-seal-missing-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

  assert.throws(
    () =>
      verifyOfflineCacheSeal({
        sealPath: path.join(directory, "missing-seal.json"),
        cacheDir: path.join(directory, "cache"),
      }),
    /cache:seed/
  )
})

test("workspace version alignment does not stale the offline cache lock fingerprint", async () => {
  const { lockDependencyFingerprint } = await import("../scripts/packed-harness.js")
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"))
  const before = lockDependencyFingerprint(lock)

  const bumped = structuredClone(lock)
  bumped.version = "9.9.9"
  bumped.packages[""].version = "9.9.9"
  for (const [key, entry] of Object.entries(bumped.packages)) {
    if (!key.startsWith("packages/") || !entry || typeof entry !== "object") continue
    if (typeof entry.version === "string") entry.version = "9.9.9"
    if (entry.dependencies && Object.hasOwn(entry.dependencies, "@omagents/core")) {
      entry.dependencies["@omagents/core"] = "9.9.9"
    }
  }
  assert.equal(
    lockDependencyFingerprint(bumped),
    before,
    "a release version bump keeps the dependency seal"
  )

  const dependencyChanged = structuredClone(lock)
  const dependencyKey = Object.keys(dependencyChanged.packages).find(
    (key) =>
      key.startsWith("node_modules/") &&
      !key.startsWith("node_modules/@omagents/") &&
      typeof dependencyChanged.packages[key].integrity === "string"
  )
  assert.ok(dependencyKey, "the lockfile must contain at least one registry dependency")
  dependencyChanged.packages[dependencyKey].integrity = "sha512-changed"
  assert.notEqual(
    lockDependencyFingerprint(dependencyChanged),
    before,
    "a dependency change still invalidates the seal"
  )
})

test("offline seal verification fails closed on stale fingerprints and incomplete cache entries", async (t) => {
  const { buildOfflineCacheSeal, seedOfflineCache, verifyOfflineCacheSeal, verifySealDocument } =
    await import("../scripts/packed-harness.js")
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-seal-stale-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const cacheDir = path.join(directory, "cache")
  const sealPath = path.join(directory, "seal.json")
  const expected = buildOfflineCacheSeal({ root: ROOT })
  const dependency = {
    spec: "fixture-package@1.0.0",
    resolved: "https://registry.npmjs.org/fixture-package/-/fixture-package-1.0.0.tgz",
    integrity: "sha512-fixture",
  }

  fs.writeFileSync(
    sealPath,
    JSON.stringify({ ...expected, schemaVersion: 2, evalsSha256: "0".repeat(64) })
  )
  assert.throws(() => verifyOfflineCacheSeal({ root: ROOT, cacheDir, sealPath }), /stale/)

  const seedCalls = []
  const seal = await seedOfflineCache({
    root: ROOT,
    cacheDir,
    sealPath,
    dependencies: [dependency],
    echo: false,
    runNpm: async (args) => {
      seedCalls.push(args)
      fakeCacheIndex(cacheDir, dependency)
      return { stdout: "", stderr: "" }
    },
  })
  assert.deepEqual(seedCalls, [
    [
      "cache",
      "add",
      dependency.spec,
      "--cache",
      cacheDir,
      "--registry",
      new URL(dependency.resolved).origin,
    ],
  ])
  assert.equal(seal.schemaVersion, 2)
  assert.equal(seal.dependencies.length, 1)
  assert.doesNotThrow(() =>
    verifyOfflineCacheSeal({ root: ROOT, cacheDir, sealPath, expected: seal })
  )

  // A seal with the right fingerprints but no matching cache entry is incomplete.
  fs.rmSync(cacheDir, { recursive: true, force: true })
  fs.mkdirSync(cacheDir, { recursive: true })
  assert.throws(() => verifySealDocument(seal, { cacheDir, expected: seal }), /incomplete|missing/i)
  assert.throws(
    () => verifySealDocument({ ...seal, lockSha256: "1".repeat(64) }, { cacheDir, expected: seal }),
    /lock/i
  )
})

test("test-only dependency closures are verified and seeded alongside production", async (t) => {
  const { buildOfflineCacheSeal, refreshOfflineCacheSeal, seedOfflineCache, verifySealDocument } =
    await import("../scripts/packed-harness.js")
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-seal-test-closure-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const cacheDir = path.join(directory, "cache")
  const sealPath = path.join(directory, "seal.json")
  const production = {
    spec: "production-package@1.0.0",
    resolved: "https://registry.npmjs.org/production-package/-/production-package-1.0.0.tgz",
    integrity: "sha512-production",
  }
  const testOnly = {
    spec: "test-package@1.0.0",
    resolved: "https://registry.npmjs.org/test-package/-/test-package-1.0.0.tgz",
    integrity: "sha512-test-only",
  }
  const expected = {
    ...buildOfflineCacheSeal({ root: ROOT }),
    dependencies: [production],
    testDependencies: [testOnly],
  }
  // Only the production tarball is cached; the test-only tarball is missing.
  fakeCacheIndex(cacheDir, production)
  fs.writeFileSync(sealPath, JSON.stringify(expected))
  assert.throws(() => verifySealDocument(expected, { cacheDir, expected }), /incomplete|missing/i)
  assert.throws(
    () => refreshOfflineCacheSeal({ root: ROOT, cacheDir, sealPath, expected }),
    /incomplete|missing/i
  )

  const seedCalls = []
  const seeded = await seedOfflineCache({
    root: ROOT,
    cacheDir,
    sealPath,
    dependencies: [production],
    testDependencies: [testOnly],
    echo: false,
    runNpm: async (args) => {
      seedCalls.push(args)
      const dependency = args[2] === testOnly.spec ? testOnly : production
      fakeCacheIndex(cacheDir, dependency)
      return { stdout: "", stderr: "" }
    },
  })
  assert.equal(seedCalls.length, 2, "explicit seeding must include both closure classes")
  assert.deepEqual(seedCalls.map((args) => args[2]).sort(), [production.spec, testOnly.spec].sort())
  assert.equal(seeded.dependencies.length, 1)
  assert.equal(seeded.testDependencies.length, 1)
  const report = verifySealDocument(seeded, { cacheDir, expected: seeded })
  assert.equal(report.dependencies, 1)
  assert.equal(report.testDependencies, 1)
  assert.equal(report.checkedDependencies, 2)
})

test("cache:seal:offline refreshes evidence fingerprints without npm but refuses a changed closure", async (t) => {
  const {
    buildOfflineCacheSeal,
    seedOfflineCache,
    refreshOfflineCacheSeal,
    verifyOfflineCacheSeal,
  } = await import("../scripts/packed-harness.js")
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-seal-refresh-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const cacheDir = path.join(directory, "cache")
  const sealPath = path.join(directory, "seal.json")
  const dependency = {
    spec: "fixture-package@1.0.0",
    resolved: "https://registry.npmjs.org/fixture-package/-/fixture-package-1.0.0.tgz",
    integrity: "sha512-fixture",
  }
  const seedCalls = []
  await seedOfflineCache({
    root: ROOT,
    cacheDir,
    sealPath,
    dependencies: [dependency],
    echo: false,
    runNpm: async () => {
      seedCalls.push("npm")
      fakeCacheIndex(cacheDir, dependency)
      return { stdout: "", stderr: "" }
    },
  })
  const staleSeal = JSON.parse(fs.readFileSync(sealPath, "utf8"))
  staleSeal.sourceSha256 = "0".repeat(64)
  staleSeal.schemaSha256 = "0".repeat(64)
  staleSeal.evalsSha256 = "0".repeat(64)
  fs.writeFileSync(sealPath, JSON.stringify(staleSeal))

  // Verification-only paths fail on stale evidence.
  assert.throws(() => verifyOfflineCacheSeal({ root: ROOT, cacheDir, sealPath }), /stale/)

  // The explicit offline seal refreshes evidence fingerprints and never runs npm.
  const expectedSeal = {
    ...buildOfflineCacheSeal({ root: ROOT }),
    dependencies: [dependency],
    testDependencies: [],
  }
  const refreshed = refreshOfflineCacheSeal({
    root: ROOT,
    cacheDir,
    sealPath,
    expected: expectedSeal,
  })
  assert.equal(refreshed.refreshed, true)
  assert.equal(seedCalls.length, 1, "refresh must not run the network seeder")
  const current = JSON.parse(fs.readFileSync(sealPath, "utf8"))
  const expected = buildOfflineCacheSeal({ root: ROOT })
  assert.equal(current.sourceSha256, expected.sourceSha256)
  assert.equal(current.schemaSha256, expected.schemaSha256)
  assert.equal(current.evalsSha256, expected.evalsSha256)
  assert.equal(current.dependencies[0].spec, dependency.spec)
  assert.doesNotThrow(() =>
    verifyOfflineCacheSeal({ root: ROOT, cacheDir, sealPath, expected: expectedSeal })
  )

  // A changed lockfile or dependency closure still requires an explicit seed.
  fs.writeFileSync(sealPath, JSON.stringify({ ...current, lockSha256: "1".repeat(64) }))
  assert.throws(
    () => refreshOfflineCacheSeal({ root: ROOT, cacheDir, sealPath, expected: expectedSeal }),
    /cache:seed/
  )
  fs.writeFileSync(
    sealPath,
    JSON.stringify({ ...current, dependencies: [{ ...dependency, spec: "other@1.0.0" }] })
  )
  assert.throws(
    () => refreshOfflineCacheSeal({ root: ROOT, cacheDir, sealPath, expected: expectedSeal }),
    /cache:seed/
  )
})

test("offline preparation requires the seal and never seeds the cache implicitly", () => {
  const harness = fs.readFileSync(path.join(ROOT, "scripts", "packed-harness.js"), "utf8")
  const preparation = fs.readFileSync(
    path.join(ROOT, "scripts", "prepare-browser-clean-room.js"),
    "utf8"
  )
  assert.match(harness, /verifyOfflineCacheSeal/)
  assert.match(harness, /--seal-offline/)
  assert.match(harness, /--seed/)
  assert.doesNotMatch(preparation, /seedOfflineCache/)
})

test("browser verification fails fast without installation and only --install touches the network", () => {
  const launcher = fs.readFileSync(path.join(ROOT, "scripts", "test-browser.js"), "utf8")
  assert.match(launcher, /browser:install/)
  assert.match(launcher, /--install/)
  assert.match(launcher, /executablePath\(\)/)
  const installIndex = launcher.indexOf("--install")
  const cleanRoomIndex = launcher.indexOf(
    'path.join(ROOT, "scripts", "prepare-browser-clean-room.js")'
  )
  assert.ok(installIndex >= 0)
  assert.ok(cleanRoomIndex > installIndex, "install mode must return before clean-room preparation")
})

test("every release and verification gate entry point is in the deterministic source fingerprint", async () => {
  const { EVIDENCE_FINGERPRINT_ENTRIES } = await import("../scripts/pack-all.js")
  assert.ok(Object.isFrozen(EVIDENCE_FINGERPRINT_ENTRIES), "the fingerprint list must be immutable")
  const entries = [...EVIDENCE_FINGERPRINT_ENTRIES]
  assert.deepEqual(entries, [...entries].sort(), "the fingerprint list must be sorted")
  assert.equal(new Set(entries).size, entries.length, "the fingerprint list must be unique")

  const covered = (entryPoint) =>
    entries.some((entry) => entry === entryPoint || entryPoint.startsWith(`${entry}/`))
  const commandTexts = Object.values(readJson(path.join(ROOT, "package.json")).scripts)
  for (const file of ["ci.yml", "publish.yml"]) {
    commandTexts.push(fs.readFileSync(path.join(ROOT, ".github", "workflows", file), "utf8"))
  }
  const entryPoints = new Set()
  for (const text of commandTexts) {
    for (const match of text.matchAll(
      /\bnode(?:\s+--test)?\s+((?:scripts|evals)\/[A-Za-z0-9_./-]+)/g
    )) {
      entryPoints.add(match[1])
    }
  }
  assert.ok(entryPoints.size >= 6, "the scan must find the real gate entry points")
  for (const entryPoint of entryPoints) {
    assert.ok(covered(entryPoint), `${entryPoint} must be fingerprinted`)
  }
  for (const required of [
    ".nvmrc",
    "scripts/check-release.js",
    "scripts/pack-all.js",
    "scripts/packed-harness.js",
    "scripts/prepare-browser-clean-room.js",
    "scripts/publish-all.js",
    "scripts/release-lease.js",
    "scripts/release-utils.js",
    "scripts/set-release-version.js",
    "scripts/test-browser.js",
    "scripts/test-packed-installs.js",
    "scripts/opencode-v2-board/run.js",
    "tests/architecture-governance-baseline.js",
    "tests/architecture-governance-helpers.js",
    "tests/architecture-governance.test.js",
    "packages/core/schemas",
    "evals",
  ]) {
    assert.ok(covered(required), `${required} must be in the source fingerprint`)
  }
})

test("the source fingerprint excludes derived build output so packing cannot invalidate the seal", async (t) => {
  // CI seeds the offline cache on a fresh checkout (no dist yet), then
  // `test:packed` runs `npm pack`, whose dsh prepack builds dist. tsc emits
  // byte-unstable output across checkouts (jsx-runtime import and union member
  // ordering follow filesystem enumeration order), so hashing dist made every
  // fresh-checkout seal stale. The tarball sha256 covers built artifacts.
  const { computeSourceFingerprint } = await import("../scripts/pack-all.js")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-fingerprint-root-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "package-lock.json"), "{}\n")
  for (const definition of PACKAGE_DEFINITIONS) {
    writeJson(path.join(root, "packages", definition.id, "package.json"), {
      name: definition.name,
      version: "0.0.0",
    })
  }
  fs.mkdirSync(path.join(root, "packages", "dsh", "src", "host"), { recursive: true })
  fs.writeFileSync(path.join(root, "packages", "dsh", "src", "host", "index.ts"), "export {}\n")
  fs.mkdirSync(path.join(root, "packages", "dsh", "dist"), { recursive: true })
  fs.writeFileSync(path.join(root, "packages", "dsh", "dist", "client.js"), "export {}\n")

  const before = computeSourceFingerprint(root)
  fs.writeFileSync(path.join(root, "packages", "dsh", "dist", "client.js"), "rebuilt\n")
  fs.writeFileSync(path.join(root, "packages", "dsh", "dist", "client.js.map"), "{}\n")
  assert.equal(
    computeSourceFingerprint(root),
    before,
    "rebuilding derived dist must not change the source fingerprint"
  )
  // Derived Python bytecode caches appear in-tree when the deep-research suite
  // runs after the seal is written (publish.yml seeds before `npm test`).
  fs.mkdirSync(path.join(root, "packages", "core", "skills", "x", "__pycache__"), {
    recursive: true,
  })
  fs.writeFileSync(
    path.join(root, "packages", "core", "skills", "x", "__pycache__", "a.pyc"),
    "pyc\n"
  )
  assert.equal(
    computeSourceFingerprint(root),
    before,
    "__pycache__/.pyc bytecode caches must not change the source fingerprint"
  )
  fs.writeFileSync(path.join(root, "packages", "core", ".DS_Store"), "junk\n")
  assert.equal(computeSourceFingerprint(root), before, ".DS_Store must not change the fingerprint")
  fs.writeFileSync(
    path.join(root, "packages", "dsh", "src", "host", "index.ts"),
    "export const x\n"
  )
  assert.notEqual(
    computeSourceFingerprint(root),
    before,
    "source changes must still change the fingerprint"
  )
})

test("CI and publish preparation explicitly seed the cache and install the pinned browser", () => {
  for (const file of ["ci.yml", "publish.yml"]) {
    const workflow = fs.readFileSync(path.join(ROOT, ".github", "workflows", file), "utf8")
    assert.match(workflow, /npm run cache:seed/, `${file} must seed explicitly`)
    assert.match(workflow, /npm run cache:seal:offline/, `${file} must verify the seal`)
    if (file === "publish.yml") assert.match(workflow, /npm run browser:install/)
  }
  const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
  const browserJob = ci.split("  browser:")[1]
  assert.match(browserJob, /npm run browser:install/)
  assert.match(ci.split("  browser:")[0], /npm run test:eval/)
})

test("a nested release operation reuses the inherited outer lease instead of racing it", async (t) => {
  const root = makeWorkspace(t)
  const { acquireReleaseLease } = await import("../scripts/release-lease.js")
  const outer = acquireReleaseLease(root, "check-release")
  t.after(() => outer.release())
  const leasePath = outer.path
  // Simulate the environment a real release passes only to a spawned child
  // (e.g. the npm test suite), never to the parent's own process.env.
  process.env.OMAGENTS_RELEASE_LEASE_PATH = leasePath
  process.env.OMAGENTS_RELEASE_LEASE_TOKEN = outer.owner.token
  t.after(() => {
    delete process.env.OMAGENTS_RELEASE_LEASE_PATH
    delete process.env.OMAGENTS_RELEASE_LEASE_TOKEN
  })

  const inner = acquireReleaseLease(root, "publish-all --execute")
  assert.equal(inner.borrowed, true, "a nested operation must borrow the outer lease")
  inner.release()
  assert.equal(fs.existsSync(leasePath), true, "a borrowed release must not delete the outer lease")

  outer.release()
  assert.equal(fs.existsSync(leasePath), false, "only the owning release removes the lease")
})

test("a forged inherited lease token is never reused to bypass the lease", async (t) => {
  const root = makeWorkspace(t)
  const { acquireReleaseLease } = await import("../scripts/release-lease.js")
  const outer = acquireReleaseLease(root, "check-release")
  t.after(() => outer.release())

  process.env.OMAGENTS_RELEASE_LEASE_TOKEN = "forged-token"
  assert.throws(
    () => acquireReleaseLease(root, "publish-all --execute"),
    /already held/i,
    "a forged token must not let a second operation acquire or borrow the lease"
  )
  outer.release()
})

test("branch pushes run the unit/packed matrix with a single Ubuntu browser lane", () => {
  const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
  assert.match(ci, /push:/, "every branch push must run CI")
  assert.doesNotMatch(ci, /push:\n\s+branches: \[main\]/, "CI must not be limited to main pushes")
  assert.match(
    ci,
    /fromJSON\(\(github\.event_name == 'push' && github\.ref != 'refs\/heads\/main'\)/,
    "the browser matrix must shrink to a single lane on branch pushes"
  )
  assert.ok(ci.includes('["ubuntu-latest"]'), "branch pushes keep one Ubuntu browser lane")
  assert.ok(
    ci.includes('["ubuntu-latest","macos-latest","windows-latest"]'),
    "pull requests and main keep the three-OS browser composition"
  )
})

test("CI repeats concurrency-sensitive Board tests in a dedicated Ubuntu stress job", () => {
  const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
  const stressJob = ci.split("  stress:")[1]
  assert.ok(stressJob, "the stress job must exist")
  assert.match(stressJob, /runs-on: ubuntu-latest/)
  assert.match(stressJob, /for round in 1 2 3 4 5/, "the stress job must repeat, not run once")
  for (const file of [
    "packages/core/test/board-service-lock-race.test.js",
    "packages/core/test/board-service.test.js",
    "packages/core/test/board-service-multiprocess.test.js",
    "packages/core/test/profile-ownership.test.js",
    "packages/core/test/launch-idempotency.test.js",
  ]) {
    assert.ok(stressJob.includes(file), `${file} must run in the stress job`)
  }
})
