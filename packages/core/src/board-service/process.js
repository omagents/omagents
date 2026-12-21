import { runBoardService } from "./service.js"

function parseArguments(argv) {
  const result = { profileRoot: undefined, startRequestId: "" }
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]
    const value = argv[index + 1]
    if ((name === "--profile-root" || name === "--start-request-id") && value) {
      result[name === "--profile-root" ? "profileRoot" : "startRequestId"] = value
      index += 1
      continue
    }
    throw new TypeError(`Unsupported Board Service argument: ${name}`)
  }
  if (!result.profileRoot) throw new TypeError("--profile-root is required")
  return result
}

try {
  await runBoardService(parseArguments(process.argv.slice(2)))
} catch (error) {
  console.error("BOARD_SERVICE_START_ERROR", error?.stack || error?.message || String(error))
  // Startup/shutdown evidence remains in the private lifecycle record. The
  // launching client has a bounded wait and never treats this exit as an effect.
  process.exitCode = 1
}
