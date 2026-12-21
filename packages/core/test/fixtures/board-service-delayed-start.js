import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"

const delayMs = Number(process.argv[2])
const serviceEntry = process.argv[3]
const forwardedArguments = process.argv.slice(4)
await delay(delayMs)
process.argv = [process.execPath, serviceEntry, ...forwardedArguments]
await import(pathToFileURL(serviceEntry).href)
