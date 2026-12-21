import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"

import {
  createLspEngine,
  isSecureFileReadSupported,
  openAuthorizedFile,
  readPinnedFile,
} from "../src/index.js"
import {
  assertError,
  createControl,
  fakeServer,
  makeInvocation,
  makeTempDir,
  waitUntil,
  writeFile,
} from "./fixtures/lsp/harness.js"

const SECURE_READS = isSecureFileReadSupported()
const LINUX_ONLY = SECURE_READS ? false : "Linux descriptor-relative reads are unavailable"
const CORE_SRC = path.resolve(import.meta.dirname, "..", "src")

async function linuxBackend() {
  const { createSecureIoBackend } = await import("../src/secure-io.js")
  const backend = createSecureIoBackend()
  assert.equal(backend.supported, true)
  assert.equal(backend.pinnedReadsSupported, true)
  return backend
}

test(
  "secure open rejects a symlink escape outside the authorized root",
  { skip: LINUX_ONLY },
  async (t) => {
    await linuxBackend()
    const root = makeTempDir(t)
    const outside = makeTempDir(t, "omagents-secure-io-outside-")
    const secret = writeFile(path.join(outside, "secret.ts"), "export const secret = 1\n")
    const link = path.join(root, "link.ts")
    fs.symlinkSync(secret, link)

    assert.throws(() => openAuthorizedFile(link, makeInvocation({ root })), {
      code: "ERR_LSP_UNAUTHORIZED",
    })
  }
)

test(
  "secure open stays on the authorized parent across a swap-and-restore",
  { skip: LINUX_ONLY },
  async (t) => {
    await linuxBackend()
    const root = makeTempDir(t)
    const directory = path.join(root, "dir")
    const moved = path.join(root, "dir-moved")
    const outside = makeTempDir(t, "omagents-secure-io-outside-")
    const file = writeFile(path.join(directory, "a.ts"), "original\n")
    writeFile(path.join(outside, "a.ts"), "outside\n")

    const handle = openAuthorizedFile(file, makeInvocation({ root }), {
      interpose(stage) {
        if (stage === "after-lstat") {
          fs.renameSync(directory, moved)
          fs.symlinkSync(outside, directory, "dir")
        }
        if (stage === "after-open") {
          fs.unlinkSync(directory)
          fs.renameSync(moved, directory)
        }
      },
    })
    try {
      assert.equal(handle.read().toString("utf8"), "original\n")
    } finally {
      handle.close()
    }
  }
)

test(
  "secure open rejects final-handle replacement between lstat and open",
  { skip: LINUX_ONLY },
  async (t) => {
    await linuxBackend()
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "a.ts"), "original\n")
    const moved = path.join(root, "a.ts.moved")

    assert.throws(
      () =>
        openAuthorizedFile(file, makeInvocation({ root }), {
          interpose(stage) {
            if (stage === "after-lstat") {
              fs.renameSync(file, moved)
              fs.writeFileSync(file, "replacement\n")
            }
          },
        }),
      { code: "ERR_LSP_UNSUPPORTED", reason: "file-changed" }
    )
  }
)

test(
  "pinned research reads survive ancestor replacement at the final open",
  { skip: LINUX_ONLY },
  async (t) => {
    await linuxBackend()
    const root = makeTempDir(t)
    const allowed = path.join(root, "allowed")
    const evil = path.join(root, "evil")
    writeFile(path.join(allowed, "evidence.json"), "REAL")
    writeFile(path.join(evil, "evidence.json"), "EVIL")

    let swapped = false
    const swappingFs = {
      ...fs.promises,
      async open(target, ...args) {
        const text = String(target)
        if (!swapped && text.includes("/proc/self/fd/") && text.endsWith("/evidence.json")) {
          swapped = true
          fs.renameSync(allowed, `${allowed}-old`)
          fs.symlinkSync(evil, allowed, "dir")
        }
        return fs.promises.open(target, ...args)
      },
    }

    const bytes = await readPinnedFile(path.join(allowed, "evidence.json"), {
      fsImpl: swappingFs,
      maxBytes: 1024,
      label: "Evidence",
    })
    assert.equal(bytes.toString("utf8"), "REAL")
    assert.equal(swapped, true)
    assert.equal(fs.readFileSync(path.join(allowed, "evidence.json"), "utf8"), "EVIL")
  }
)

test(
  "a changed content hash makes an in-flight navigation result stale",
  { skip: LINUX_ONLY },
  async (t) => {
    await linuxBackend()
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "a.ts"), "export const a = 1\n")
    const gate = path.join(root, ".control", "stale-hash-gate")
    const control = createControl(root, {
      mode: "basic",
      capabilities: { textDocumentSync: 1, definitionProvider: true },
      definition: [],
      responseGate: gate,
    })
    const engine = createLspEngine({
      root,
      servers: [fakeServer(root, control)],
      env: { base: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C" } },
      evidence: { trust: "trusted" },
      limits: {
        initializeTimeoutMs: 10000,
        requestTimeoutMs: 5000,
        shutdownGraceMs: 500,
        shutdownExitMs: 2000,
        idleMs: 0,
      },
    })

    try {
      const pending = engine.execute(
        { action: "definition", file, position: { line: 0, character: 0 } },
        { invocation: makeInvocation({ root }) }
      )
      await waitUntil(() => fs.existsSync(`${gate}.waiting`), { message: "the definition gate" })
      fs.writeFileSync(file, "export const a = 2\n")
      fs.writeFileSync(`${gate}.go`, "go")
      assertError(await pending, "stale_document")
    } finally {
      await engine.dispose()
    }
  }
)

test(
  "Linux secure I/O retains its descriptor-relative contract",
  { skip: LINUX_ONLY },
  async (t) => {
    const backend = await linuxBackend()
    assert.equal(backend.experimental, undefined)
    const root = makeTempDir(t)
    writeFile(path.join(root, "a.ts"), "linux\n")

    const directoryFd = backend.openDirectory(root)
    let fileFd
    try {
      assert.equal(fs.realpathSync(backend.readDescriptorLink(directoryFd)), fs.realpathSync(root))
      assert.equal(
        backend.childPath(directoryFd, "a.ts"),
        path.join("/proc/self/fd", String(directoryFd), "a.ts")
      )
      assert.equal(backend.lstatBeneath(directoryFd, "a.ts").isFile(), true)
      fileFd = backend.openBeneath(directoryFd, "a.ts")
      assert.equal(fs.readFileSync(fileFd, "utf8"), "linux\n")
    } finally {
      if (fileFd !== undefined) fs.closeSync(fileFd)
      fs.closeSync(directoryFd)
    }

    const directory = await backend.openPinnedDirectory(root)
    let handle
    try {
      handle = await backend.openPinnedFile(directory.fd, "a.ts")
      assert.equal((await handle.readFile()).toString("utf8"), "linux\n")
    } finally {
      if (handle !== undefined) await handle.close()
      await directory.close()
    }
  }
)

test("darwin and Windows consumers fail closed with unsupported", async () => {
  const moduleUrls = {
    secureIo: pathToFileURL(path.join(CORE_SRC, "secure-io.js")).href,
    paths: pathToFileURL(path.join(CORE_SRC, "lsp", "paths.js")).href,
    research: pathToFileURL(path.join(CORE_SRC, "research-registration.js")).href,
  }

  for (const platform of ["darwin", "win32"]) {
    const script = `
      const assert = (await import("node:assert/strict")).default
      const fs = (await import("node:fs")).default
      const os = (await import("node:os")).default
      const path = (await import("node:path")).default
      Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} })
      const { createSecureIoBackend } = await import(${JSON.stringify(moduleUrls.secureIo)})
      const { openAuthorizedFile } = await import(${JSON.stringify(moduleUrls.paths)})
      const { readPinnedFile } = await import(${JSON.stringify(moduleUrls.research)})
      const backend = createSecureIoBackend()
      assert.equal(backend.experimental, true)
      assert.equal(backend.supported, false)
      assert.equal(backend.pinnedReadsSupported, false)
      assert.equal(Object.isFrozen(backend), true)

      const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-unsupported-io-"))
      fs.writeFileSync(path.join(root, "secret.txt"), "must not be read")
      const directoryFd = fs.openSync(root, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))
      try {
        const synchronous = [
          ["open-directory", () => backend.openDirectory(root)],
          ["read-descriptor-link", () => backend.readDescriptorLink(directoryFd)],
          ["child-path", () => backend.childPath(directoryFd, "secret.txt")],
          ["lstat-beneath", () => backend.lstatBeneath(directoryFd, "secret.txt")],
          ["open-beneath", () => backend.openBeneath(directoryFd, "secret.txt")],
        ]
        for (const [operation, call] of synchronous) {
          assert.throws(call, {
            code: "ERR_SECURE_IO_UNSUPPORTED",
            platform: ${JSON.stringify(platform)},
            operation,
          })
        }
        const asynchronous = [
          ["open-pinned-directory", () => backend.openPinnedDirectory(root)],
          ["open-pinned-file", () => backend.openPinnedFile(directoryFd, "secret.txt")],
        ]
        for (const [operation, call] of asynchronous) {
          await assert.rejects(call(), {
            code: "ERR_SECURE_IO_UNSUPPORTED",
            platform: ${JSON.stringify(platform)},
            operation,
          })
        }
      } finally {
        fs.closeSync(directoryFd)
        fs.rmSync(root, { recursive: true, force: true })
      }

      const selfAttestedLinux = createSecureIoBackend({ platform: "linux" })
      assert.equal(selfAttestedLinux.supported, false)
      assert.equal(selfAttestedLinux.pinnedReadsSupported, false)
      assert.throws(() => selfAttestedLinux.openDirectory("/unused"), {
        code: "ERR_SECURE_IO_UNSUPPORTED",
      })
      assert.throws(() => openAuthorizedFile("/unused", {}), { code: "ERR_LSP_UNSUPPORTED" })
      await assert.rejects(readPinnedFile("/unused", { maxBytes: 1 }), {
        code: "ERR_RESEARCH_UNSUPPORTED",
      })
    `
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      encoding: "utf8",
      timeout: 10000,
    })
    assert.equal(result.status, 0, `${platform}: ${result.stderr || result.stdout}`)
  }
})
