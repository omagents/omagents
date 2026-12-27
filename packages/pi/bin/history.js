#!/usr/bin/env node
import fs from "node:fs"
import os from "node:os"
import { fileURLToPath } from "node:url"

import { platformPath } from "@omagents/core"

import {
  applyGc,
  applyRecovery,
  deleteOldSessions,
  forgetSession,
  inspectRecovery,
  openStoreForWorkspace,
  planGc,
  planSessionDeletion,
} from "../src/file-history-maintenance.js"

const path = platformPath(process.platform)
const USAGE = `Usage: omagents-pi-history <command> [options]

Commands:
  status --workspace <path> [--json]
  gc --workspace <path> [--apply --yes] [--delete-sessions --older-than-days <n>]
  forget <session-id> --workspace <path> --yes
  recovery inspect --workspace <path>
  recovery accept|rollback --workspace <path> --yes [--operation-id <id>]

All --apply operations require --yes and confirmation that every Pi process
using the worktree has stopped. Export important sessions before deletion.
Use --session-root <path> to include an additional session directory.`

function parseArgs(argv) {
  const [command, ...rest] = argv
  const flags = {}
  const positional = []
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (["--apply", "--yes", "--json", "--delete-sessions"].includes(token)) {
      flags[token.slice(2)] = true
      continue
    }
    if (["--workspace", "--older-than-days", "--operation-id", "--session-root"].includes(token)) {
      const value = rest[index + 1]
      if (value === undefined) throw new Error(`missing value for ${token}`)
      if (token === "--session-root") {
        flags.sessionRoots ??= []
        flags.sessionRoots.push(value)
      } else {
        flags[token.slice(2)] = value
      }
      index += 1
      continue
    }
    if (token.startsWith("--")) throw new Error(`unknown option: ${token}`)
    positional.push(token)
  }
  return { command, positional, flags }
}

function printMutationNotice(stdout) {
  stdout(
    "Applying maintenance requires every Pi process using this worktree to be stopped. Export important sessions with /export before deleting them."
  )
}

export async function runHistoryCli(argv, options = {}) {
  const stdout = options.stdout ?? ((text) => process.stdout.write(`${text}\n`))
  const env = options.env ?? process.env
  const args = parseArgs(argv)
  if (!args.command || args.command === "--help" || args.command === "help") {
    stdout(USAGE)
    return 0
  }
  if (args.command === "--version" || args.command === "version") {
    stdout(JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version)
    return 0
  }
  const configDir =
    options.configDir ?? env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent")
  let command = args.command
  const positional = [...args.positional]
  let recoveryDecision
  if (command === "recovery") {
    recoveryDecision = positional.shift()
    if (!recoveryDecision || !["inspect", "accept", "rollback"].includes(recoveryDecision)) {
      throw new Error("recovery requires inspect, accept, or rollback")
    }
  }
  if (positional.length > 0 && command !== "forget") {
    throw new Error(`unexpected argument: ${positional[0]}`)
  }
  if (!args.flags.workspace) throw new Error("--workspace <path> is required")
  const applying =
    args.flags.apply ||
    command === "forget" ||
    (command === "recovery" && recoveryDecision !== "inspect")
  if (applying && !args.flags.yes) throw new Error("This operation requires --yes")
  if (applying) printMutationNotice(stdout)
  const store = await openStoreForWorkspace({
    workspace: path.resolve(args.flags.workspace),
    configDir,
    env,
    path,
    os,
    runProcess: options.runProcess,
    clock: options.clock,
    readOnly: !applying,
  })
  const nowSeconds = store.nowSeconds()

  if (command === "status") {
    const plan = await planGc({
      store,
      configDir,
      nowSeconds,
      sessionRoots: args.flags.sessionRoots ?? [],
    })
    const result = {
      workspace: store.workspaceRoot,
      storeRoot: store.storeRoot,
      sessions: plan.sessions.length,
      registry: plan.registry.length,
      refs: plan.keep.length + plan.collect.length,
      collectibleRefs: plan.collect.length,
      blockers: plan.blockers,
      recovery: await inspectRecovery(store),
    }
    if (args.flags.json) stdout(JSON.stringify(result))
    else {
      stdout(
        `File history status\nWorkspace: ${result.workspace}\nStore: ${result.storeRoot}\nSessions: ${result.sessions}\nRegistry: ${result.registry}\nRefs: ${result.refs}\nCollectible: ${result.collectibleRefs}\nBlockers: ${result.blockers.join(", ") || "none"}`
      )
    }
    return 0
  }

  if (command === "gc") {
    let plan = await planGc({
      store,
      configDir,
      nowSeconds,
      sessionRoots: args.flags.sessionRoots ?? [],
    })
    let deletionPlan
    if (args.flags["delete-sessions"]) {
      const olderThanDays = Number(args.flags["older-than-days"])
      deletionPlan = await planSessionDeletion({
        store,
        configDir,
        olderThanDays,
        sessionRoots: args.flags.sessionRoots ?? [],
      })
      plan.blockers.push(...deletionPlan.blockers)
    }
    if (!args.flags.apply) {
      const result = {
        dryRun: true,
        collectibleRefs: plan.collect.map((ref) => ref.ref),
        keepRefs: plan.keep.length,
        blockers: [...new Set(plan.blockers)],
        sessionCandidates: deletionPlan?.candidates.map((candidate) => ({
          sessionId: candidate.sessionId,
          files: candidate.files,
          parents: candidate.parents,
        })),
      }
      if (args.flags.json) stdout(JSON.stringify(result))
      else {
        stdout(
          `Dry run: ${result.collectibleRefs.length} ref(s) collectible, ${result.keepRefs} kept, blockers: ${result.blockers.join(", ") || "none"}\nSession candidates: ${result.sessionCandidates?.length ?? 0}\nExport important sessions before applying deletion.`
        )
      }
      return 0
    }
    if (plan.blockers.length > 0) {
      stdout(`Maintenance blocked: ${[...new Set(plan.blockers)].join(", ")}`)
      return 2
    }
    if (deletionPlan) {
      const deleted = await deleteOldSessions({ store, plan: deletionPlan })
      if (deleted.blockers.length > 0) {
        stdout(`Session deletion blocked: ${deleted.blockers.join(", ")}`)
        return 2
      }
      stdout(`Deleted ${deleted.deleted.length} session(s).`)
      plan = await planGc({
        store,
        configDir,
        nowSeconds,
        sessionRoots: args.flags.sessionRoots ?? [],
        deletedSessionKeys: deleted.deleted,
      })
      if (plan.blockers.length > 0) {
        stdout(`Post-deletion GC blocked: ${plan.blockers.join(", ")}`)
        return 2
      }
    }
    const applied = await applyGc({ store, plan })
    if (!applied.applied) {
      stdout(`GC blocked: ${applied.blockers.join(", ")}`)
      return 2
    }
    stdout(`GC applied: deleted ${applied.deleted} ref(s).`)
    return 0
  }

  if (command === "forget") {
    const sessionId = positional[0]
    if (!sessionId) throw new Error("forget requires <session-id>")
    const result = await forgetSession({
      store,
      configDir,
      sessionId,
      sessionRoots: args.flags.sessionRoots ?? [],
    })
    stdout(`Forgot ${result.forgotten}; released ${result.releasedRefs} ref(s).`)
    return 0
  }

  if (command === "recovery") {
    const journals = await inspectRecovery(store)
    if (recoveryDecision === "inspect") {
      if (args.flags.json) stdout(JSON.stringify(journals))
      else {
        stdout(
          journals.length === 0
            ? "No unresolved file-history operations."
            : journals
                .map(
                  (journal) =>
                    `${journal.operationId} ${journal.kind} ${journal.phase}${journal.failure ? ` (${journal.failure})` : ""}`
                )
                .join("\n")
        )
      }
      return 0
    }
    const unresolved = journals.filter((entry) => entry.phase !== "resolved")
    let journal
    if (args.flags["operation-id"]) {
      journal = unresolved.find((entry) => entry.operationId === args.flags["operation-id"])
      if (!journal) throw new Error("operation-id does not match an unresolved journal")
    } else {
      if (unresolved.length !== 1) {
        throw new Error("Multiple unresolved journals require --operation-id <id>")
      }
      ;[journal] = unresolved
    }
    const resolved = await applyRecovery({
      store,
      decision: recoveryDecision,
      journal,
      nowSeconds,
      onPlan: async ({ plan, changes }) => {
        stdout(
          `Recovery diff before applying: ${plan.writes.length} write(s), ${plan.deletes.length} delete(s), ${changes.length} total change(s).`
        )
      },
    })
    stdout(
      `Recovery ${recoveryDecision} recorded for ${resolved.journal.operationId}; ${resolved.changes.length} path change(s) applied. Open the designated session/position to complete the journal.`
    )
    return 0
  }

  throw new Error(`unknown command: ${command}`)
}

async function main() {
  try {
    process.exitCode = await runHistoryCli(process.argv.slice(2))
  } catch (error) {
    console.error("[omagents-pi-history]", error.message)
    console.error(USAGE)
    process.exitCode = 1
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  void main()
}
