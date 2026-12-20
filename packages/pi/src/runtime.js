import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

import {
  AGENT_VENV_BIN,
  buildRestrictedEnv,
  ensureBaseEnvironment,
  getCorePaths,
  resolveHostCapabilities,
} from "@omagents/core"

import { resolveSupervisorCapabilities } from "./process-supervisor.js"

export function piConfigDir(env = process.env) {
  return env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent")
}

/**
 * Names a child Pi session may inherit.
 *
 * This is an exact allowlist, never a credential-shaped pattern: every model
 * provider credential here is one of the names the installed Pi provider map
 * looks up (`@earendil-works/pi-ai` `getApiKeyEnvVars`, the source of truth for
 * supported providers), plus the OmAgents MCP credentials and the explicit
 * provider-config/VCS/proxy names below. A newly supported provider must add
 * its exact name here; a generic `*_API_KEY`/`*_API_TOKEN` approval is forbidden
 * because it would forward every unrelated credential in the parent shell.
 * System essentials are admitted separately by `buildRestrictedEnv`, and
 * loader/startup/configuration hooks are rejected even when listed here.
 */
export const PI_CHILD_ENV_ALLOW = Object.freeze([
  // OmAgents and Pi configuration/identity (namespaces, not credentials)
  "OMAGENTS_*",
  "PI_*",
  // Exact model-provider credentials from the installed Pi provider map
  "AI_GATEWAY_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
  "ANT_LING_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AZURE_OPENAI_API_KEY",
  "BASETEN_API_KEY",
  "CEREBRAS_API_KEY",
  "CLOUDFLARE_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY",
  "GCLOUD_PROJECT",
  "GEMINI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_API_KEY",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_PROJECT",
  "GROQ_API_KEY",
  "HF_TOKEN",
  "KIMI_API_KEY",
  "META_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "MISTRAL_API_KEY",
  "MOONSHOT_API_KEY",
  "NVIDIA_API_KEY",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  "OPENROUTER_API_KEY",
  "QWEN_TOKEN_PLAN_API_KEY",
  "QWEN_TOKEN_PLAN_CN_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
  "RADIUS_API_KEY",
  "TOGETHER_API_KEY",
  "TYPESAFE_API_KEY",
  "XAI_API_KEY",
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  // OmAgents MCP/search provider credentials
  "EXA_API_KEY",
  "KEENABLE_API_KEY",
  "YDC_API_KEY",
  "CONTEXT7_API_KEY",
  "GITHUB_TOKEN",
  // Provider configuration that is not a secret
  "AZURE_OPENAI_API_VERSION",
  "AZURE_OPENAI_BASE_URL",
  "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
  "AZURE_OPENAI_RESOURCE_NAME",
  "KIMI_CODE_OAUTH_HOST",
  "KIMI_OAUTH_HOST",
  // Network, proxy, CA, and runtime configuration
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_ENV",
  // Explicit safe VCS/agent-transport names (no GIT_* wildcard)
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_TERMINAL_PROMPT",
  "GH_HOST",
  "GITHUB_HOST",
  "GITLAB_HOST",
  "SSH_AGENT_PID",
  "SSH_AUTH_SOCK",
  // Terminal/tool behaviour and per-user directories
  "EDITOR",
  "VISUAL",
  "PAGER",
  "NO_COLOR",
  "FORCE_COLOR",
  "CI",
  "XDG_*",
])
export const PI_SUPERVISOR_ENV_ALLOW = Object.freeze(["OMAGENTS_PI_SUPERVISOR_*"])

export function buildPiChildEnvironment(env = process.env, { platform = process.platform } = {}) {
  return buildRestrictedEnv({ base: env, allow: PI_CHILD_ENV_ALLOW, platform })
}

export function buildPiSupervisorEnvironment(
  env = process.env,
  { platform = process.platform } = {}
) {
  return buildRestrictedEnv({ base: env, allow: PI_SUPERVISOR_ENV_ALLOW, platform })
}

const PI_HOST_PACKAGE = "@earendil-works/pi-coding-agent"
const MAX_MANIFEST_WALK = 6

/**
 * Read the installed Pi version from its package manifest. The extension never
 * imports host code (and the host manifest may not be an allowed export
 * subpath), so resolution starts at the host entry and walks up to the manifest
 * that names the host package. A missing manifest leaves the version unproven,
 * and an unproven version keeps every version-gated capability `unknown`.
 */
function nodeModulesManifestCandidates(specifier) {
  const candidates = []
  let directory = path.dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < MAX_MANIFEST_WALK; depth += 1) {
    candidates.push(path.join(directory, "node_modules", ...specifier.split("/"), "package.json"))
    const parent = path.dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return candidates
}

function readPackageVersion(specifier) {
  const require = createRequire(import.meta.url)
  const entries = []
  for (const spec of [`${specifier}/package.json`, specifier]) {
    try {
      entries.push(require.resolve(spec))
    } catch {
      // The manifest subpath is not always exported; the entry usually is.
    }
  }
  entries.push(...nodeModulesManifestCandidates(specifier).map((manifestPath) => manifestPath))
  for (const entry of entries) {
    let directory = fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory()
      ? entry
      : path.dirname(entry)
    for (let depth = 0; depth < MAX_MANIFEST_WALK; depth += 1) {
      const manifestPath = path.join(directory, "package.json")
      if (fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
          if (
            manifest?.name === specifier &&
            typeof manifest.version === "string" &&
            manifest.version.length > 0
          ) {
            return manifest.version
          }
        } catch {
          // An unreadable manifest is not evidence of a version.
        }
      }
      const parent = path.dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  }
  return undefined
}

export function resolvePiHostVersion(env = process.env) {
  const explicit = env.OMAGENTS_PI_HOST_VERSION
  if (typeof explicit === "string" && explicit.trim().length > 0) return explicit.trim()
  return readPackageVersion(PI_HOST_PACKAGE)
}

/**
 * Resolve Pi capabilities from runtime evidence: the version it can prove, the
 * supervisor's OS process primitives, profile ownership, and Board durability.
 */
export function resolvePiCapabilities({
  hostVersion,
  ownership,
  board,
  trust,
  platform = process.platform,
  supervisorCapabilities = resolveSupervisorCapabilities(platform),
  extraEvidence = {},
} = {}) {
  const ownershipState =
    ownership === undefined || ownership === null ? undefined : ownership.status
  return resolveHostCapabilities({
    host: "pi",
    hostVersion,
    evidence: {
      trust,
      ownership: ownershipState,
      board,
      os: {
        "process-group": supervisorCapabilities.group === true,
        "process-direct": supervisorCapabilities.direct === true,
      },
      ...extraEvidence,
    },
  })
}

/**
 * Packaged skill script directories. Pi has no equivalent of the OpenCode shell
 * hook, so the adapter exposes these on PATH itself.
 */
export function skillScriptDirectories() {
  const skillsDir = getCorePaths().skillsDir
  return [
    path.join(skillsDir, "deep-research", "scripts"),
    path.join(skillsDir, "markitdown-converter", "scripts"),
    path.join(skillsDir, "playwright-web-scraping", "scripts"),
    path.join(skillsDir, "_shared", "scripts"),
  ].filter((dir) => fs.existsSync(dir))
}

function pathKey(env) {
  if (env.PATH !== undefined) return "PATH"
  if (env.Path !== undefined) return "Path"
  return "PATH"
}

/**
 * Prepend the Python base bin directory and packaged script directories once,
 * preserving order and never duplicating an entry. Mutates and returns the PATH.
 */
export function injectPath(env = process.env, { dirs } = {}) {
  const key = pathKey(env)
  const current = env[key] ?? ""
  const existing = current.split(path.delimiter).filter((entry) => entry.length > 0)
  const parts = []

  for (const dir of [...(dirs ?? [AGENT_VENV_BIN, ...skillScriptDirectories()]), ...existing]) {
    if (!parts.includes(dir)) parts.push(dir)
  }

  env[key] = parts.join(path.delimiter)
  return env[key]
}

let baseProvisioning = null

/**
 * Provision the persistent Python base at most once per process. A failure is
 * recorded through the adapter's diagnostics channel and cleared so a later
 * session can retry; it never rejects, never prints, and never blocks the
 * current session.
 */
export function provisionBasePython({ ensure = ensureBaseEnvironment, report = () => {} } = {}) {
  if (!baseProvisioning) {
    baseProvisioning = Promise.resolve()
      .then(() => ensure())
      .then(() => "ready")
      .catch((error) => {
        report("ERR_PI_PYTHON_BASE", `Python base provisioning failed: ${error.message}`)
        baseProvisioning = null
        return "failed"
      })
  }
  return baseProvisioning
}

export function resetBaseProvisioningForTests() {
  baseProvisioning = null
}
