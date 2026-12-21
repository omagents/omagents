import path from "node:path"
import { fileURLToPath } from "node:url"

import { ROOT, runNpm } from "./pack-all.js"
import { acquireReleaseLease, releaseLeaseEnv } from "./release-lease.js"
import {
  assertCleanWorkingTree,
  inspectReleaseArtifacts,
  readGitStatus,
  readReleasePlan,
  staleBuildOutput,
} from "./release-utils.js"

export async function checkRelease({
  root = ROOT,
  allowDirty = false,
  gitStatus = readGitStatus,
  runNpm: runNpmCommand = runNpm,
  inspectArtifacts = inspectReleaseArtifacts,
  echo = true,
  releaseLease = null,
} = {}) {
  const lease = releaseLease ?? acquireReleaseLease(root, "check-release")
  try {
    if (!allowDirty) assertCleanWorkingTree(root, gitStatus)
    const plan = readReleasePlan(root)
    const runStep = async (args) => {
      if (echo) console.log(`\n> npm ${args.join(" ")}`)
      await runNpmCommand(args, {
        cwd: root,
        echo,
        env: { ...process.env, ...releaseLeaseEnv(lease) },
      })
    }

    // Formatting runs first: it is the cheapest failure mode and the one the
    // CI workflow checks separately from the release gate, so unformatted code
    // must fail the gate before any build or test time is spent.
    await runStep(["run", "format:check"])
    await runStep(["run", "build", "--workspace", "@omagents/omagents-dsh"])
    // The clean-tree check runs before this build, and it deliberately ignores
    // the tracked dist output. After the build the same paths must be
    // unchanged: if they moved, the committed artifacts were produced from
    // different sources (or a different compiler), so a fresh checkout would
    // test code that no longer exists.
    if (!allowDirty) {
      const drift = staleBuildOutput(root, gitStatus)
      if (drift.length > 0) {
        throw new Error(
          `Tracked build output is stale after the build. Rebuild and commit it:\n${drift.join("\n")}`
        )
      }
    }
    await runStep(["test"])
    // The full lifecycle evidence runs before packing so unproven suites can
    // never be hidden behind a successful pack or install step.
    await runStep(["run", "test:eval", "--", "--suite", "all"])
    await runStep(["run", "pack:all"])
    const artifacts = await inspectArtifacts(plan)
    await runStep(["run", "test:packed"])
    await runStep(["run", "test:browser"])
    if (!allowDirty) assertCleanWorkingTree(root, gitStatus)
    if (echo) console.log(`\nRelease gate passed for ${plan.version}`)
    return { plan, artifacts }
  } finally {
    if (!releaseLease) lease.release()
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  const args = process.argv.slice(2)
  if (args.some((arg) => arg !== "--allow-dirty") || args.length > 1) {
    console.error("Usage: node scripts/check-release.js [--allow-dirty]")
    process.exitCode = 1
  } else {
    try {
      await checkRelease({ allowDirty: args.includes("--allow-dirty") })
    } catch (error) {
      console.error(error.stack || error.message)
      process.exitCode = 1
    }
  }
}
