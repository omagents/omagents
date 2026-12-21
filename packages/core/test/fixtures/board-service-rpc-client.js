import { createBoardServiceClient, createInvocationContext } from "../../src/index.js"

const [profileRoot, host, serializedAction] = process.argv.slice(2)
const action = JSON.parse(serializedAction)
const client = await createBoardServiceClient({ profileRoot, host })
try {
  const job = await client.board.registerLaunch({
    hostTaskId: action.hostTaskId,
    parentSessionId: action.parentSessionId,
    agent: host,
    description: action.description,
  })
  await client.board.markTerminal(job.id, { state: "completed", resultSummary: action.description })
  const invocation = createInvocationContext({
    principal: {
      host,
      profileId: client.profileId,
      sessionId: action.parentSessionId,
      kind: "local",
    },
    scope: {
      host,
      profileId: client.profileId,
      parentSessionId: action.parentSessionId,
    },
  })
  const status = await client.parallelStatus(invocation)
  process.stdout.write(
    `${JSON.stringify({
      host,
      serviceId: client.serviceId,
      jobId: job.id,
      status,
      persistence: client.persistence,
    })}\n`
  )
} finally {
  await client.dispose()
}
