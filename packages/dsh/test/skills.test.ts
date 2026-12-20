import { test } from "node:test"
import assert from "node:assert/strict"
import nodeFs from "node:fs"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

import { Context } from "@deepseek-ai/cordis"
import SkillRegistry from "@deepseek-ai/dsh-skill"
import { listSkillDefinitions, renderSkillForHost } from "@omagents/core"

import { createHealthRecords } from "../dist/host/health.js"
import { registerDshSkills } from "../dist/host/register-skills.js"

function healthyRecords() {
  return createHealthRecords(() => [])
}

function definitionNamed(name: string) {
  const definition = listSkillDefinitions({ host: "dsh" }).find((skill) => skill.name === name)
  assert.ok(definition, `missing Core definition for ${name}`)
  return definition
}

test("DSH exposes all 31 bundled skills through lazy providers with absolute resources", async (t) => {
  const root = new Context()
  await root.plugin(SkillRegistry)
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  const temporaryDirectory = await fs.mkdtemp(join(tmpdir(), "omagents-dsh-skills-cwd-"))
  const previousCwd = process.cwd()
  process.chdir(temporaryDirectory)
  t.after(async () => {
    process.chdir(previousCwd)
    await fs.rm(temporaryDirectory, { recursive: true, force: true })
  })

  const dispose = registerDshSkills(root, health)
  const definitions = listSkillDefinitions({ host: "dsh" })
  const listed = await root.skills.list()
  assert.equal(definitions.length, 31)
  assert.equal(listed.length, 31)
  assert.equal(new Set(listed.map((skill) => skill.name)).size, 31)
  assert.equal(listed.filter((skill) => skill.source === "omagents").length, 16)
  assert.equal(listed.filter((skill) => skill.source === "superpowers").length, 15)

  for (const summary of listed) {
    const definition = definitions.find((candidate) => candidate.name === summary.name)
    assert.ok(definition, `missing Core definition for ${summary.name}`)
    const loaded = await root.skills.get(summary.name)
    assert.ok(loaded, `unable to load ${summary.name}`)
    const rendered = renderSkillForHost(definition, "dsh")
    assert.equal(loaded.content, rendered.body)
    assert.ok(loaded.content.length > 0)
    assert.equal(summary.description, rendered.description)
    assert.equal(summary.provider, definition.source)
    assert.equal(summary.source, definition.source)
    assert.ok(isAbsolute(summary.path), `${summary.name} path must be absolute`)
    assert.equal(summary.resourceBase?.kind, "directory")
    assert.ok(
      isAbsolute(summary.resourceBase.path),
      `${summary.name} resourceBase must not depend on cwd`
    )
    assert.equal(summary.resourceBase.path, definition.directory)
  }

  const nativeWorkflow = await root.skills.get("deep-research")
  assert.ok(nativeWorkflow)
  assert.doesNotMatch(nativeWorkflow.content, /background:\s*true/)
  assert.match(nativeWorkflow.content, /native DSH/)

  const brainstorming = await root.skills.get("brainstorming")
  const writingPlans = await root.skills.get("writing-plans")
  assert.ok(brainstorming)
  assert.ok(writingPlans)
  assert.match(brainstorming.content, /docs\/specs\//)
  assert.match(writingPlans.content, /docs\/plans\//)
  assert.doesNotMatch(brainstorming.content, /docs\/superpowers\//)
  assert.doesNotMatch(writingPlans.content, /docs\/superpowers\//)

  const deepResearch = await root.skills.get("deep-research")
  assert.ok(deepResearch)
  const absoluteScript = resolve(deepResearch.resourceBase?.path ?? "", "scripts", "orchestrate.py")
  assert.ok(isAbsolute(absoluteScript))
  await fs.access(absoluteScript)

  dispose()
  dispose()
  assert.equal((await root.skills.list()).length, 0)
  assert.equal(await root.skills.get("deep-research"), undefined)
  assert.equal(health.skills.status, "ready")
  assert.equal(health.host.status, "ready")
})

test("DSH providers list metadata without rendering bodies", async () => {
  const providers = new Map<
    string,
    {
      list(
        options: object
      ): Promise<readonly object[] | { candidates: readonly object[]; complete: boolean }>
      get(candidate: object, options: object): Promise<{ content: string } | undefined>
    }
  >()
  const ctx = {
    skills: {
      registerProvider(create: (control: object) => { name: string }) {
        const provider = create({
          signal: new AbortController().signal,
          invalidate() {},
        })
        providers.set(provider.name, provider as never)
        return () => providers.delete(provider.name)
      },
    },
  }
  const health = healthyRecords()
  const dispose = registerDshSkills(ctx as never, health)
  assert.deepEqual([...providers.keys()].sort(), ["omagents", "superpowers"])

  const omagents = await providers.get("omagents")!.list({})
  const candidates = Array.isArray(omagents) ? omagents : omagents.candidates
  assert.equal(candidates.length, 16)
  for (const candidate of candidates) {
    const value = candidate as {
      content?: unknown
      provider: string
      source: string
      rank: number
      invocation: { modelInvocable: boolean; userInvocable: boolean }
      resourceBase: { kind: string; path: string }
    }
    assert.equal("content" in value, false)
    assert.equal(value.provider, "omagents")
    assert.equal(value.source, "omagents")
    assert.equal(value.rank, 250)
    assert.equal(value.invocation.modelInvocable, true)
    assert.equal(value.invocation.userInvocable, true)
    assert.equal(value.resourceBase.kind, "directory")
    assert.ok(isAbsolute(value.resourceBase.path))
  }

  const candidate = candidates.find((entry) => (entry as { name: string }).name === "deep-research")
  assert.ok(candidate)
  const loaded = await providers.get("omagents")!.get(candidate, {})
  assert.ok(loaded)
  assert.match(loaded.content, /native DSH/)

  dispose()
  dispose()
  assert.equal(providers.size, 0)
  assert.equal(health.skills.status, "ready")
})

test("real DSH skill discovery is invalidated by the composed disposer", async (t) => {
  const root = new Context()
  await root.plugin(SkillRegistry)
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  let changes = 0
  root.on("skills/change", () => {
    changes += 1
  })

  const dispose = registerDshSkills(root, health)
  const listed = await root.skills.list()
  assert.equal(listed.length, 31)
  const nativeWorkflow = await root.skills.get("deep-research")
  assert.ok(nativeWorkflow)
  assert.doesNotMatch(nativeWorkflow.content, /background:\s*true/)
  assert.ok(isAbsolute(nativeWorkflow.resourceBase?.path ?? ""))

  dispose()
  assert.equal((await root.skills.list()).length, 0)
  assert.equal(await root.skills.get("deep-research"), undefined)
  assert.ok(changes > 0, "teardown must invalidate skill discovery")
})

test("one unreadable skill degrades only skills health and keeps the rest", async (t) => {
  const root = new Context()
  await root.plugin(SkillRegistry)
  t.after(() => root.fiber.dispose())
  const refactor = definitionNamed("refactor")
  const original = nodeFs.readFileSync
  t.mock.method(nodeFs, "readFileSync", function (file, ...args) {
    if (file === refactor.path) throw new Error("unreadable refactor skill")
    return original.call(this, file, ...args)
  })
  const health = healthyRecords()

  registerDshSkills(root, health)
  const listed = await root.skills.list()

  assert.equal(listed.length, 30)
  assert.equal(
    listed.some((skill) => skill.name === "refactor"),
    false
  )
  assert.equal(health.skills.status, "degraded")
  assert.match(health.skills.diagnostics[0].message, /refactor/)
  assert.equal(health.host.status, "ready")
  assert.equal(health.persistence.status, "ready")
  assert.equal(health.mcp.status, "ready")
  assert.equal(health.python.status, "ready")
})

test("a render failure returns undefined for one skill and leaves the others loadable", async (t) => {
  const root = new Context()
  await root.plugin(SkillRegistry)
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()

  const dispose = registerDshSkills(root, health)
  assert.equal((await root.skills.list()).length, 31)

  const deepResearch = definitionNamed("deep-research")
  const original = nodeFs.readFileSync
  t.mock.method(nodeFs, "readFileSync", function (file, ...args) {
    if (file === deepResearch.path) throw new Error("unreadable deep research skill")
    return original.call(this, file, ...args)
  })

  assert.equal(await root.skills.get("deep-research"), undefined)
  assert.ok(await root.skills.get("refactor"))
  assert.equal(health.skills.status, "degraded")
  assert.match(health.skills.diagnostics[0].message, /deep-research/)
  assert.equal(health.host.status, "ready")
  assert.equal(health.persistence.status, "ready")
  assert.equal(health.mcp.status, "ready")
  assert.equal(health.python.status, "ready")

  dispose()
})

test("DSH provider lookups honor caller aborts without degrading skills health", async () => {
  const providers = new Map<
    string,
    {
      list(options: object): Promise<unknown>
      get(candidate: object, options: object): Promise<unknown>
    }
  >()
  const ctx = {
    skills: {
      registerProvider(create: (control: object) => { name: string }) {
        const provider = create({
          signal: new AbortController().signal,
          invalidate() {},
        })
        providers.set(provider.name, provider as never)
        return () => providers.delete(provider.name)
      },
    },
  }
  const health = healthyRecords()
  const dispose = registerDshSkills(ctx as never, health)
  const omagents = providers.get("omagents")!
  const aborted = new AbortController()
  aborted.abort(new Error("cancelled skill lookup"))

  await assert.rejects(() => omagents.list({ signal: aborted.signal }), /cancelled skill lookup/)
  assert.equal(health.skills.status, "ready")
  assert.equal(health.skills.diagnostics.length, 0)

  dispose()
})

test("DSH provider rank preserves runtime-level duplicate precedence", async (t) => {
  const root = new Context()
  await root.plugin(SkillRegistry)
  t.after(() => root.fiber.dispose())
  const dispose = registerDshSkills(root, healthyRecords())

  const disposeBundled = root.skills.registerProvider(() => ({
    name: "bundled-override",
    async list() {
      return [
        {
          name: "refactor",
          description: "lower-priority duplicate",
          source: "bundled",
          provider: "bundled-override",
          rank: 600,
          invocation: { modelInvocable: true, userInvocable: true },
          locator: null,
        },
      ]
    },
    async get() {
      return undefined
    },
  }))
  assert.equal(
    (await root.skills.list()).find((skill) => skill.name === "refactor")?.provider,
    "omagents"
  )

  const disposeProject = root.skills.registerProvider(() => ({
    name: "project-override",
    async list() {
      return [
        {
          name: "refactor",
          description: "higher-priority duplicate",
          source: "project-dsh",
          provider: "project-override",
          rank: 100,
          invocation: { modelInvocable: true, userInvocable: true },
          locator: null,
        },
      ]
    },
    async get() {
      return undefined
    },
  }))
  assert.equal(
    (await root.skills.list()).find((skill) => skill.name === "refactor")?.provider,
    "project-override"
  )

  disposeProject()
  disposeBundled()
  assert.equal(
    (await root.skills.list()).find((skill) => skill.name === "refactor")?.provider,
    "omagents"
  )
  dispose()
})
