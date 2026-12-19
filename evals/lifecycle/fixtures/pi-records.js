/**
 * Minimal Pi JSONL child records shared by the offline lifecycle cases. They
 * mirror the documented Pi print-mode protocol and never call a model.
 */
export const OK_RECORDS = [
  { type: "session", version: 3, id: "lifecycle-fixture", cwd: "." },
  {
    type: "message_end",
    message: { role: "user", content: "do the lifecycle task", timestamp: 1 },
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "lifecycle fixture result" }],
      stopReason: "stop",
      usage: { input: 1, output: 1, totalTokens: 2 },
    },
  },
  { type: "agent_settled", aborted: false },
]

export const OK_TOKENS = Object.freeze({ input: 1, output: 1, total: 2, source: "fixture" })

export function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`
}
