import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import React from "react";
import { styles } from "../classes.js";
function printable(value) {
    if (value === undefined)
        return "None";
    if (typeof value === "string")
        return value;
    try {
        return JSON.stringify(value, null, 2) ?? String(value);
    }
    catch {
        return String(value);
    }
}
export function JobDetails({ job, id }) {
    const identities = [
        ["Job ID", job.id],
        ["Alias", job.alias],
        ["Parent session", job.parentSessionId],
        ["Agent", job.agent],
        ["Host", job.host],
        ["Notification", job.notificationState ?? "None"],
    ];
    return (_jsxs("section", { id: id, className: styles.details, "aria-label": `Details for ${job.description}`, children: [_jsx("dl", { className: styles.detailsGrid, children: identities.map(([label, value]) => (_jsxs("div", { children: [_jsx("dt", { children: label }), _jsx("dd", { className: styles.detailValue, children: value })] }, label))) }), job.projectionConflict && (_jsx("p", { role: "status", className: styles.degraded, children: "The legacy result summary disagrees with the typed result. The typed result is authoritative; the legacy projection is kept only for older readers." })), _jsx("h3", { children: "Result" }), _jsx("pre", { children: job.resultPreview.length > 0 ? job.resultPreview : "None" }), job.resultPreviewTruncated && _jsx("p", { className: styles.notice, children: "Result preview is truncated." }), _jsx("h3", { children: "Artifacts" }), job.artifacts.length === 0 ? (_jsx("p", { children: "No artifacts." })) : (_jsx("ul", { "aria-label": `Artifacts for ${job.description}`, children: job.artifacts.map((artifact) => (_jsxs("li", { children: [_jsx("code", { children: artifact.mediaType }), " / ", artifact.storedBytes, " bytes /", " ", artifact.complete ? "complete" : "incomplete", " /", " ", _jsxs("span", { title: artifact.sha256, children: [artifact.id.slice(0, 12), "\u2026"] })] }, artifact.id))) })), _jsx("h3", { children: "Error" }), _jsx("pre", { children: printable(job.error) })] }));
}
