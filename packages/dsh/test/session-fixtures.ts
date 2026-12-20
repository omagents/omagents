import type { Context } from "@deepseek-ai/cordis"
import {
  buildSessionHeader,
  checkSessionLog,
  type SessionHeaderMeta,
  type SessionId,
} from "@deepseek-ai/dsh-session"
import { ArraySessionData, type SessionDataService } from "@deepseek-ai/dsh-session-data"
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted"
import { Session } from "@deepseek-ai/dsh-session-store"
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection"
import SystemPrompt from "@deepseek-ai/dsh-system-prompt"

/**
 * Mount the DSH 0.3 prompt stack in dependency order.
 *
 * `SystemPrompt` injects `sessionProjections`, and `SessionProjectionRegistry`
 * injects `sessionData`; a test that mounts only `SystemPrompt` never activates.
 */
export async function mountPromptStack(root: Context): Promise<void> {
  await root.plugin(PersistedSessionDataService)
  await root.plugin(SessionProjectionRegistry)
  await root.plugin(SystemPrompt, { includeHarnessIdentity: false })
}

/**
 * Build a detached, writable Session over array-backed session data.
 *
 * DSH 0.3 moved the Session class out of `@deepseek-ai/dsh-session`, so tests
 * construct data explicitly and adopt it with `Session.fromData`.
 */
export function detachedSession(
  service: SessionDataService,
  id: string,
  meta?: SessionHeaderMeta
): Session {
  const header = buildSessionHeader(id as SessionId, meta)
  const log = checkSessionLog(header.id, header, [], undefined, "snapshot")
  return Session.fromData(new ArraySessionData(log, service), { mode: "create" })
}

/** Build a detached Session and append its fixture events before returning it. */
export function sessionWithEvents(
  service: SessionDataService,
  id: string,
  append: (session: Session) => void,
  meta?: SessionHeaderMeta
): Session {
  const session = detachedSession(service, id, meta)
  append(session)
  return session
}
