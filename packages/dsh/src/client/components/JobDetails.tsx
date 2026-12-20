import React from "react"

import type { JobDto } from "../../host/remote-types.js"
import { styles } from "../classes.js"

export interface JobDetailsProps {
  job: JobDto
  id?: string
}

function printable(value: unknown): string {
  if (value === undefined) return "None"
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

export function JobDetails({ job, id }: JobDetailsProps) {
  const identities = [
    ["Job ID", job.id],
    ["Alias", job.alias],
    ["Parent session", job.parentSessionId],
    ["Agent", job.agent],
    ["Host", job.host],
    ["Notification", job.notificationState ?? "None"],
  ]
  return (
    <section id={id} className={styles.details} aria-label={`Details for ${job.description}`}>
      <dl className={styles.detailsGrid}>
        {identities.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className={styles.detailValue}>{value}</dd>
          </div>
        ))}
      </dl>
      {job.projectionConflict && (
        <p role="status" className={styles.degraded}>
          The legacy result summary disagrees with the typed result. The typed result is
          authoritative; the legacy projection is kept only for older readers.
        </p>
      )}
      <h3>Result</h3>
      <pre>{job.resultPreview.length > 0 ? job.resultPreview : "None"}</pre>
      {job.resultPreviewTruncated && <p className={styles.notice}>Result preview is truncated.</p>}
      <h3>Artifacts</h3>
      {job.artifacts.length === 0 ? (
        <p>No artifacts.</p>
      ) : (
        <ul aria-label={`Artifacts for ${job.description}`}>
          {job.artifacts.map((artifact) => (
            <li key={artifact.id}>
              <code>{artifact.mediaType}</code> / {artifact.storedBytes} bytes /{" "}
              {artifact.complete ? "complete" : "incomplete"} /{" "}
              <span title={artifact.sha256}>{artifact.id.slice(0, 12)}…</span>
            </li>
          ))}
        </ul>
      )}
      <h3>Error</h3>
      <pre>{printable(job.error)}</pre>
    </section>
  )
}
