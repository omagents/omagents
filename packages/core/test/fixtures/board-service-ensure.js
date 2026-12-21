import { ensureBoardService } from "../../src/board-service/index.js"

try {
  const result = await ensureBoardService({ profileRoot: process.argv[2] })
  process.stdout.write(JSON.stringify(result))
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`)
  process.exitCode = 1
}
