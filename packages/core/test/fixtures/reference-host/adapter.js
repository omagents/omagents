import { REFERENCE_HOST_MANIFEST } from "./manifest.js"

/** A thin adapter: manifest registration plus transport-collected evidence only. */
export function createReferenceHostAdapter(core) {
  return {
    host: REFERENCE_HOST_MANIFEST.host,
    registry: core.createHostManifestRegistry([REFERENCE_HOST_MANIFEST]),
    liveTools: ["parallel_status", "cancel_task", "read_artifact", "lsp"],
    evidence: {
      hooks: { "reference.interrupt": true },
      activation: { tools: true },
      lsp: { engine: true },
      ownership: "owned",
      board: { status: "durable", writable: true, artifacts: true },
    },
  }
}
