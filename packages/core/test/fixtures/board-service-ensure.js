import { ensureBoardService } from "../../src/board-service/index.js"

try {
  const timeoutMs = Number(process.env.OMAGENTS_TEST_BOARD_SERVICE_TIMEOUT_MS) || undefined
  const result = await ensureBoardService({
    profileRoot: process.argv[2],
    ...(timeoutMs ? { timeoutMs } : {}),
  })
  process.stdout.write(JSON.stringify(result))
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`)
  process.exitCode = 1
}
