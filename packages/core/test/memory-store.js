const FILES = new Map()

const EMPTY_SNAPSHOT = {
  version: 2,
  revision: 0,
  jobs: [],
  parents: [],
  deliveries: [],
  checkpoints: [],
  tombstones: [],
}

export class MemoryStore {
  constructor(snapshot) {
    const isSnapshot =
      snapshot && typeof snapshot === "object" && Number.isInteger(snapshot.version)
    this.filePath = snapshot?.filePath
    this.snapshot = structuredClone(
      isSnapshot
        ? snapshot
        : this.filePath
          ? (FILES.get(this.filePath) ?? EMPTY_SNAPSHOT)
          : EMPTY_SNAPSHOT
    )
    this.saveCalls = []
    this.flushCount = 0
  }

  async load() {
    return structuredClone(
      this.filePath ? (FILES.get(this.filePath) ?? this.snapshot) : this.snapshot
    )
  }

  async save(snapshot) {
    this.saveCalls.push(structuredClone(snapshot))
    this.snapshot = structuredClone(snapshot)
    if (this.filePath) FILES.set(this.filePath, structuredClone(snapshot))
  }

  async flush() {
    this.flushCount += 1
  }

  async close() {}
}

export function testOwnership() {
  return {
    status: "owned",
    admissionOpen: true,
    assertOwned() {},
    async verify() {},
    async close() {},
  }
}
