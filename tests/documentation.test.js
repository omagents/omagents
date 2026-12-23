import { test } from "node:test"
import assert from "node:assert"
import fs from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")
const READMES = ["README.md", "README.zh-cn.md", "README.ja.md", "README.ko.md", "README.tr.md"]
const PACKAGE_MANIFESTS = [
  "packages/core/package.json",
  "packages/opencode/package.json",
  "packages/codex/package.json",
  "packages/dsh/package.json",
  "packages/pi/package.json",
]
const HOST_MANIFESTS = PACKAGE_MANIFESTS.slice(1)
const PACKAGE_NAMES = [
  "@omagents/core",
  "@omagents/omagents",
  "@omagents/omagents-codex",
  "@omagents/omagents-dsh",
  "@omagents/omagents-pi",
]
const INSTALL_COMMANDS = [
  "npx @omagents/omagents",
  "npx @omagents/omagents-codex",
  "dsh plugin --profile web add @omagents/omagents-dsh",
  "npx @omagents/omagents-pi",
]
const RELEASE_ORDER = PACKAGE_NAMES.join(" → ")
const DSH_WORKSPACE_TEST =
  "npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh"
const AGENT_GUIDES = [
  "AGENTS.md",
  "packages/core/AGENTS.md",
  "packages/opencode/AGENTS.md",
  "packages/codex/AGENTS.md",
  "packages/dsh/AGENTS.md",
  "packages/pi/AGENTS.md",
]
const YOUCOM_OFFICIAL_DOCS = "https://you.com/docs/agents/mcp-server#choose-your-setup"
const FINAL_OMAGENTS_SKILLS = [
  "deep-research",
  "privilege-escalation",
  "agents-python-tools",
  "markitdown-converter",
  "officecli",
  "playwright-web-scraping",
  "init-deep",
  "remove-ai-slops",
  "remove-deadcode",
  "github-triage",
  "tech-debt-audit",
  "ast-grep",
  "work-with-pr",
  "pre-publish-review",
  "hyperplan",
  "refactor",
]
const RETIRED_SKILL_CATALOG_REFERENCES = ["`parallel-execution`", "`doctor`", "`lsp-guide`"]

function read(relativePath) {
  const filePath = path.join(ROOT, relativePath)
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : ""
}

function readJson(relativePath) {
  return JSON.parse(read(relativePath))
}

function commandLinePattern(command) {
  const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`^${escaped}$`, "m")
}

test("every README language has exactly the approved host installation surface", () => {
  const releaseVersion = readJson("package.json").version
  for (const file of READMES) {
    const text = read(file)
    for (const command of INSTALL_COMMANDS) {
      assert.match(text, commandLinePattern(command), `${file} must contain: ${command}`)
    }
    assert.doesNotMatch(text, /npx\s+@omagents\/omagents\s+codex\b/, file)
    assert.doesNotMatch(text, /npx\s+@omagents\/omagents\s+opencode\b/, file)
    assert.ok(text.includes("@omagents/core"), `${file} must identify the shared Core package`)
    assert.ok(
      text.includes(releaseVersion),
      `${file} must identify the aligned release candidate ${releaseVersion}`
    )
  }
})

test("installation command anchors cannot confuse OpenCode and Codex package names", () => {
  const openCodeCommand = commandLinePattern(INSTALL_COMMANDS[0])
  assert.match("npx @omagents/omagents", openCodeCommand)
  assert.doesNotMatch("npx @omagents/omagents-codex", openCodeCommand)
})

test("every README language has a complete host and shared-Core support matrix", () => {
  for (const file of READMES) {
    const text = read(file)
    for (const packageName of PACKAGE_NAMES) {
      assert.ok(text.includes(packageName), `${file} omits ${packageName}`)
    }
    for (const required of [
      "OpenCode 1.x",
      "OpenCode 2.x",
      "Codex",
      "DeepSeek Harness",
      "31",
      "16",
      "15",
      "parallel_status",
      "cancel_task",
      "/ps",
      "Remote",
      "React",
      "job-board.json",
    ]) {
      assert.ok(text.includes(required), `${file} support matrix omits ${required}`)
    }
  }
})

test("current documentation uses the final 16/31 catalog and native diagnostic replacements", () => {
  for (const file of READMES) {
    const text = read(file)
    for (const id of FINAL_OMAGENTS_SKILLS) {
      assert.ok(text.includes(`\`${id}\``), `${file} omits final skill ${id}`)
    }
    for (const stale of RETIRED_SKILL_CATALOG_REFERENCES) {
      assert.ok(!text.includes(stale), `${file} retains retired catalog reference ${stale}`)
    }
    for (const required of [
      "31",
      "16",
      "15",
      "doctor/health CLI",
      "codegraph",
      "omagents-doctor",
      "omagents-codex-doctor",
      "omagents-dsh-doctor",
      "omagents-pi-doctor",
      "--json",
      "--runtime-health <path>",
      "plan.campaign.required",
    ]) {
      assert.ok(
        text.includes(required),
        `${file} omits final catalog/diagnostic marker ${required}`
      )
    }
  }

  const hostDiagnostics = {
    "packages/opencode/README.md": "omagents-doctor",
    "packages/codex/README.md": "omagents-codex-doctor",
    "packages/dsh/README.md": "omagents-dsh-doctor",
    "packages/pi/README.md": "omagents-pi-doctor",
  }
  for (const [file, executable] of Object.entries(hostDiagnostics)) {
    const text = read(file)
    for (const required of ["31 skills", "16 OmAgents", "doctor/health CLI", executable]) {
      assert.ok(text.includes(required), `${file} omits ${required}`)
    }
  }

  const currentRootGuide = read("AGENTS.md").split("## Version History")[0]
  for (const required of [
    "### OmAgents Skills (16)",
    "16 OmAgents + 15 Superpowers = 31 skills",
    "standalone doctor/health CLI",
    "direct native tool use remains the default",
    "code_maintenance_runner.js",
    "verification-runner.js",
    "plan.campaign.required",
  ]) {
    assert.ok(currentRootGuide.includes(required), `AGENTS.md omits ${required}`)
  }
  for (const file of [...AGENT_GUIDES, "CONTRIBUTING.md"]) {
    const text = file === "AGENTS.md" ? currentRootGuide : read(file)
    for (const stale of RETIRED_SKILL_CATALOG_REFERENCES) {
      assert.ok(!text.includes(stale), `${file} retains retired catalog reference ${stale}`)
    }
  }
})

test("search provider guidance stays synchronized across READMEs and credential contracts", () => {
  const rateLimits = {
    "README.md": ["1,000 requests/hour", "10 requests/second"],
    "README.zh-cn.md": ["每小时 1,000 次请求", "每秒 10 次请求"],
    "README.ja.md": ["1時間あたり1,000リクエスト", "1秒あたり10リクエスト"],
    "README.ko.md": ["시간당 1,000건", "초당 10건"],
    "README.tr.md": ["saatte 1.000 istek", "saniyede 10 istek"],
  }
  const autoGuidance = {
    "README.md": [
      "the default when unset or empty",
      "tries Exa first",
      "fallback-eligible Exa failure",
      "Successful empty results",
      "authentication or permission failures",
      "non-retryable failures",
      "caller cancellation",
      "30 seconds per backend attempt",
      "exactly one `http` or `https` URL",
      "same search query to Keenable",
      "Select explicit `exa`",
      "native host web tools",
      "user-defined `websearch`",
    ],
    "README.zh-cn.md": [
      "未设置或为空时默认",
      "先调用 Exa",
      "符合回退条件的 Exa 失败",
      "成功的空结果",
      "身份验证或权限失败",
      "不可重试失败",
      "调用方取消",
      "每个后端尝试 30 秒",
      "恰好一个 `http` 或 `https` URL",
      "相同的搜索查询发送给 Keenable",
      "显式选择 `exa`",
      "宿主原生 Web 工具",
      "用户自定义的 `websearch`",
    ],
    "README.ja.md": [
      "未設定または空の場合のデフォルト",
      "最初にExaを呼び出し",
      "フォールバック対象のExa失敗",
      "成功した空の結果",
      "認証または権限の失敗",
      "再試行不可の失敗",
      "呼び出し元のキャンセル",
      "バックエンド試行ごとに30秒",
      "厳密に1つの`http`または`https` URL",
      "同じ検索クエリをKeenableに送信",
      "明示的に`exa`を選択",
      "ホストネイティブのWebツール",
      "ユーザー定義の`websearch`",
    ],
    "README.ko.md": [
      "설정하지 않았거나 비어 있을 때 기본값",
      "먼저 Exa를 호출",
      "fallback 대상 Exa 실패",
      "성공적인 빈 결과",
      "인증 또는 권한 실패",
      "재시도 불가 실패",
      "호출자 취소",
      "백엔드 시도당 30초",
      "정확히 하나의 `http` 또는 `https` URL",
      "동일한 검색 쿼리를 Keenable로 전송",
      "명시적으로 `exa`를 선택",
      "호스트 네이티브 Web 도구",
      "사용자 정의 `websearch`",
    ],
    "README.tr.md": [
      "ayarlanmadığında veya boş bırakıldığında varsayılan",
      "önce Exa'yı dener",
      "yedeklemeye uygun bir Exa hatası",
      "Başarılı boş sonuçlar",
      "kimlik doğrulama veya izin hataları",
      "yeniden denenemez açık hatalar",
      "çağıran iptalleri",
      "arka uç denemesi başına 30 saniyelik",
      "tam olarak bir adet `http` veya `https` URL'si",
      "aynı arama sorgusunu Keenable'a",
      "açıkça `exa` seçin",
      "yerel ortam web araçları",
      "kullanıcı tanımlı bir `websearch`",
    ],
  }
  for (const file of READMES) {
    const text = read(file)
    for (const required of [
      "OMAGENTS_SEARCH_PROVIDER",
      "KEENABLE_API_KEY",
      "https://api.keenable.ai/mcp",
      "https://api.keenable.ai/mcp-public",
      "X-API-Key",
      "X-Keenable-Title",
      "prompt",
      "`auto`",
      "`websearch_search`",
      "`websearch_fetch`",
      "`tools.websearch.search`",
      "`tools.websearch.fetch`",
      "`mcp__websearch__search`",
      "`mcp__websearch__fetch`",
      "opencode plugin update",
      "@omagents/omagents@latest",
      ...autoGuidance[file],
      ...rateLimits[file],
      'OMAGENTS_SEARCH_PROVIDER="keenable" npx @omagents/omagents-codex',
      "| `keenable` |",
    ]) {
      assert.ok(text.includes(required), `${file} omits ${required}`)
    }
    assert.match(text, /user[- ]agent/i, `${file} omits User-Agent logging`)
    assert.doesNotMatch(text, /OMAGENTS_KEENABLE/, file)
  }
  for (const file of ["AGENTS.md", "packages/codex/AGENTS.md"]) {
    const text = read(file)
    assert.ok(text.includes("OMAGENTS_SEARCH_PROVIDER"), file)
    assert.ok(text.includes("KEENABLE_API_KEY"), file)
    assert.ok(text.includes("X-API-Key"), file)
  }
})

test("built-in OpenCode websearch guidance stays synchronized across READMEs and agent docs", () => {
  const preservedPhrases = {
    "README.md": "is never overwritten",
    "README.zh-cn.md": "决不会被覆盖",
    "README.ja.md": "決して上書きされません",
    "README.ko.md": "절대 변경되지 않습니다",
    "README.tr.md": "hiçbir zaman üzerine yazılmaz",
  }
  for (const file of READMES) {
    const text = read(file)
    for (const required of [
      '"websearch": false',
      "`--keep-websearch`",
      "`websearch_search`",
      preservedPhrases[file],
    ]) {
      assert.ok(text.includes(required), `${file} omits ${required}`)
    }
  }
  for (const file of ["AGENTS.md", "packages/opencode/AGENTS.md"]) {
    const text = read(file)
    assert.ok(text.includes('"websearch": false'), file)
    assert.ok(text.includes("--keep-websearch"), file)
  }
})

const README_YOUCOM_CONTRACT = {
  "README.md": {
    providerList: "supports `auto`, `exa`, `keenable`, and `youcom`;",
    keylessTransport:
      "without one, it uses keyless `https://api.you.com/mcp/free` with no Authorization header or OAuth flow",
    keylessPrivacy:
      "Keyless means no account credential, not anonymous network traffic or an absence of provider logging.",
    rateLimit: "100 queries/day",
    timeout30: "30 seconds per backend attempt, including lazy initialization and the tool call",
    timeout90: "approximate 90-second backend upper bound",
    maxResults: "maps `maxResults` to `count`",
    urlOnly: "passes only `url` to `you-extract`",
    degradation:
      "You.com has no direct equivalent for `objective` or `maxCharacters`; the Proxy omits them only for that attempt",
    noRewrite: "without local query rewriting or response truncation",
    existingMetadata: "Exa and Keenable success metadata remains unchanged.",
    firstFallback: "retains `fallback` for the first failure",
    orderedFallbacks: "adds ordered `fallbacks` metadata",
    privacy: "same search query or optional objective to Exa, Keenable, and You.com",
    optOut: "explicit `keenable` and `youcom` are also single-provider opt-outs",
    codexOwner:
      '`github` uses `bearer_token_env_var = "GITHUB_TOKEN"`, while direct `youdotcom` uses `bearer_token_env_var = "YDC_API_KEY"`',
    codexProxyEnv:
      "For the automatic local Proxy, configured `YDC_API_KEY` remains a stdio `env` value in `.mcp.json`",
    reinstall: "rerun the installer",
    restart: "restart Codex",
  },
  "README.zh-cn.md": {
    providerList: "支持 `auto`、`exa`、`keenable` 和 `youcom`；",
    keylessTransport:
      "未设置时使用免密钥的 `https://api.you.com/mcp/free`，不发送 Authorization header，也不需要 OAuth 流程",
    keylessPrivacy: "免密钥表示不需要账户凭据，并不表示网络流量匿名或 provider 不记录日志。",
    rateLimit: "每天 100 次查询",
    timeout30: "每个后端尝试 30 秒的上限包括延迟初始化和工具调用",
    timeout90: "约 90 秒的后端总上限",
    maxResults: "将 `maxResults` 映射为 `count`",
    urlOnly: "只向 `you-extract` 传递 `url`",
    degradation:
      "You.com 没有与 `objective` 或 `maxCharacters` 直接对应的参数；Proxy 仅在该尝试中忽略它们",
    noRewrite: "不会在本地改写查询或截断响应",
    existingMetadata: "Exa 和 Keenable 的成功元数据保持不变。",
    firstFallback: "保留描述首次失败的 `fallback`",
    orderedFallbacks: "添加有序的 `fallbacks` 元数据",
    privacy: "相同的搜索查询或可选 `objective` 披露给 Exa、Keenable 和 You.com",
    optOut: "显式 `keenable` 和 `youcom` 也是单 provider 退出选项",
    codexOwner:
      '`github` 使用 `bearer_token_env_var = "GITHUB_TOKEN"`，而直连 `youdotcom` 使用 `bearer_token_env_var = "YDC_API_KEY"`',
    codexProxyEnv:
      "对于自动本地 Proxy，已配置的 `YDC_API_KEY` 仍是 `.mcp.json` 中的 stdio `env` 值",
    reinstall: "重新运行安装器",
    restart: "重启 Codex",
  },
  "README.ja.md": {
    providerList: "`auto`、`exa`、`keenable`、`youcom`をサポートし",
    keylessTransport:
      "ない場合はAuthorizationヘッダーやOAuthフローなしでキー不要の`https://api.you.com/mcp/free`を使用します",
    keylessPrivacy:
      "キー不要とはアカウント認証情報が不要という意味であり、ネットワークトラフィックの匿名性やproviderによるログ記録の不存在を意味しません。",
    rateLimit: "1日100クエリ",
    timeout30: "バックエンド試行ごとに30秒の上限には遅延初期化とツール呼び出しが含まれます",
    timeout90: "約90秒のバックエンド上限",
    maxResults: "`maxResults`を`count`にマッピング",
    urlOnly: "`you-extract`には`url`のみを渡し",
    degradation:
      "You.comには`objective`と`maxCharacters`に直接相当するものがないため、Proxyはその試行でのみこれらを省略し",
    noRewrite: "ローカルでクエリを書き換えたり応答を切り詰めたりしません",
    existingMetadata: "ExaとKeenableの成功メタデータは変更されません。",
    firstFallback: "最初の失敗を示す`fallback`を保持したまま",
    orderedFallbacks: "順序付き`fallbacks`メタデータ",
    privacy:
      "同じ検索クエリまたはオプションの`objective`がExa、Keenable、You.comに開示される可能性があります",
    optOut: "明示的な`keenable`と`youcom`も単一providerへのオプトアウトです",
    codexOwner:
      '`github`は`bearer_token_env_var = "GITHUB_TOKEN"`、直接の`youdotcom`は`bearer_token_env_var = "YDC_API_KEY"`を使用するため',
    codexProxyEnv:
      "自動ローカルProxyでは、設定された`YDC_API_KEY`は`.mcp.json`内のstdio `env`値のままです",
    reinstall: "インストーラーを再実行",
    restart: "Codexを再起動",
  },
  "README.ko.md": {
    providerList: "`auto`, `exa`, `keenable`, `youcom`을 지원하며",
    keylessTransport:
      "없으면 Authorization 헤더나 OAuth 흐름 없이 키가 필요 없는 `https://api.you.com/mcp/free`를 사용합니다",
    keylessPrivacy:
      "키가 필요 없다는 것은 계정 자격 증명이 필요 없다는 뜻이며 네트워크 트래픽이 익명이거나 provider 로깅이 없다는 뜻은 아닙니다.",
    rateLimit: "하루 100개 쿼리",
    timeout30: "백엔드 시도당 30초 제한에는 지연 초기화와 도구 호출이 포함됩니다",
    timeout90: "약 90초의 백엔드 상한",
    maxResults: "`maxResults`를 `count`로 매핑",
    urlOnly: "`you-extract`에는 `url`만 전달",
    degradation:
      "You.com에는 `objective` 또는 `maxCharacters`에 직접 대응하는 항목이 없으므로 Proxy는 해당 시도에서만 이를 생략하며",
    noRewrite: "로컬에서 쿼리를 다시 쓰거나 응답을 잘라내지 않습니다",
    existingMetadata: "Exa 및 Keenable 성공 메타데이터는 변경되지 않습니다.",
    firstFallback: "첫 번째 실패에 대한 `fallback`은 유지하면서",
    orderedFallbacks: "순서가 지정된 `fallbacks` 메타데이터",
    privacy:
      "동일한 검색 쿼리 또는 선택적 `objective`이 Exa, Keenable, You.com에 공개될 수 있습니다",
    optOut: "명시적 `keenable` 및 `youcom`도 단일 provider 옵트아웃입니다",
    codexOwner:
      '`github`는 `bearer_token_env_var = "GITHUB_TOKEN"`, 직접 `youdotcom`은 `bearer_token_env_var = "YDC_API_KEY"`를 사용하므로',
    codexProxyEnv:
      "자동 로컬 Proxy에서 설정된 `YDC_API_KEY`는 `.mcp.json`의 stdio `env` 값으로 유지됩니다",
    reinstall: "설치 프로그램을 다시 실행",
    restart: "Codex를 다시 시작",
  },
  "README.tr.md": {
    providerList: "`auto`, `exa`, `keenable` ve `youcom` değerlerini destekler;",
    keylessTransport:
      "Authorization başlığı veya OAuth akışı olmadan anahtarsız `https://api.you.com/mcp/free`",
    keylessPrivacy: "anonim ağ trafiği veya sağlayıcı günlüğünün olmaması anlamına gelmez",
    rateLimit: "günlük 100 sorgu",
    timeout30: "arka uç denemesi başına 30 saniyelik",
    timeout90: "yaklaşık 90 saniyelik bir arka uç üst sınırı",
    maxResults: "`maxResults` değerini `count` ile eşler",
    urlOnly: "`you-extract` aracına yalnızca `url` parametresini geçirir",
    degradation: "yalnızca o deneme için bunları çıkarır",
    noRewrite: "yerel sorgu yeniden yazma veya yanıt kırpma yapmadan",
    existingMetadata: "Exa ve Keenable başarı meta verileri değişmeden kalır.",
    firstFallback: "ilk hata için `fallback` bilgisini korur",
    orderedFallbacks: "sıralı `fallbacks` meta verisinin yanı sıra",
    privacy:
      "aynı arama sorgusunu veya isteğe bağlı `objective` bilgisini Exa, Keenable ve You.com'a",
    optOut: "tek sağlayıcılı kapsam dışı bırakma seçenekleridir",
    codexOwner:
      '`github`, `bearer_token_env_var = "GITHUB_TOKEN"` kullanırken doğrudan `youdotcom`, Bearer gizli anahtarını serileştirmek yerine `bearer_token_env_var = "YDC_API_KEY"` kullanır',
    codexProxyEnv:
      "Otomatik yerel Proxy için yapılandırılmış `YDC_API_KEY`, `.mcp.json` içinde bir stdio `env` değeri olarak kalır.",
    reinstall: "kurulum aracını yeniden çalıştırın",
    restart: "Codex'i o ortamla yeniden başlatın",
  },
}

const AGENT_GUIDE_YOUCOM_CONTRACT = {
  "AGENTS.md": {
    providerList:
      "`OMAGENTS_SEARCH_PROVIDER` accepts exactly `auto`, `exa`, `keenable`, and `youcom`;",
    timeout30:
      "Each backend attempt has a 30-second budget including lazy initialization and the tool call",
    timeout90: "approximate 90-second backend upper bound",
    keylessTransport:
      "keyless `https://api.you.com/mcp/free` sends no Authorization header and needs no OAuth flow",
    keylessPrivacy: "keyless does not imply anonymous traffic or no provider logging",
    degradation:
      "On You.com attempts, `you-search` forwards `query` and maps `maxResults` to `count`, while `you-extract` receives only `url`. Unsupported `objective` and `maxCharacters` are omitted only for that attempt without query rewriting or local response truncation.",
    existingMetadata: "Existing Exa and Keenable metadata is unchanged",
    firstFallback: "retains the first `fallback`",
    orderedFallbacks: "adds ordered `fallbacks`",
    codexOwner:
      '`github` uses `bearer_token_env_var = "GITHUB_TOKEN"`, while direct `youdotcom` uses `bearer_token_env_var = "YDC_API_KEY"`',
    codexProxyEnv: "automatic local Proxy `env` (including configured `YDC_API_KEY`)",
    reinstall: "rerun the installer",
    restart: "restart Codex",
  },
  "packages/core/AGENTS.md": {
    providerList:
      "`OMAGENTS_SEARCH_PROVIDER` accepts exactly `auto`, `exa`, `keenable`, and `youcom`;",
    timeout30:
      "Each backend attempt has a 30-second budget including lazy initialization and the tool call",
    timeout90: "approximate 90-second backend upper bound",
    keylessTransport:
      "keyless `https://api.you.com/mcp/free` without an Authorization header or OAuth flow",
    keylessPrivacy: "this does not imply anonymous traffic or no provider logging",
    degradation:
      "`you-search` forwards `query` and maps `maxResults` to `count`; `you-extract` receives only `url`. Unsupported `objective` and `maxCharacters` are omitted only for the You.com attempt without query rewriting or local truncation.",
    existingMetadata: "Existing Exa/Keenable metadata is unchanged",
    firstFallback: "retains the first `fallback`",
    orderedFallbacks: "adds ordered `fallbacks`",
  },
  "packages/opencode/AGENTS.md": {
    providerList: "Search configuration accepts exactly `auto`, `exa`, `keenable`, and `youcom`;",
    timeout30: "Each 30-second backend attempt includes lazy initialization and the tool call",
    timeout90: "approximate 90-second upper bound after three attempts",
    keylessTransport:
      "keyless `https://api.you.com/mcp/free` sends no Authorization header and requires no OAuth flow",
    keylessPrivacy: "which does not imply anonymous traffic or no logging",
    degradation:
      "Automatic You.com attempts map `maxResults` to `count`, forward `query` to `you-search`, pass only `url` to `you-extract`, and omit unsupported `objective` and `maxCharacters` without rewriting queries or truncating responses locally.",
    existingMetadata: "Existing Exa/Keenable metadata remains unchanged",
    firstFallback: "retaining the first `fallback`",
    orderedFallbacks: "adds ordered `fallbacks`",
  },
  "packages/codex/AGENTS.md": {
    providerList:
      "`OMAGENTS_SEARCH_PROVIDER` accepts exactly `auto`, `exa`, `keenable`, and `youcom`;",
    timeout30: "at most one 30-second attempt per provider",
    timeout90: "approximate 90-second backend upper bound after three attempts",
    keylessTransport:
      "keyless `https://api.you.com/mcp/free` without an Authorization header or OAuth flow",
    keylessPrivacy: "keyless does not imply anonymous traffic or no provider logging",
    degradation:
      "Automatic You.com attempts map `maxResults` to `count`, forward `query` to `you-search`, pass only `url` to `you-extract`, and omit unsupported `objective` and `maxCharacters` without local rewriting or truncation.",
    existingMetadata: "Existing Exa/Keenable metadata remains unchanged",
    firstFallback: "retains the first `fallback`",
    orderedFallbacks: "adds ordered `fallbacks`",
    codexOwner:
      '`github` uses `bearer_token_env_var = "GITHUB_TOKEN"`, while direct `youdotcom` uses `bearer_token_env_var = "YDC_API_KEY"`',
    codexProxyEnv: "automatic local Proxy `env` (including configured `YDC_API_KEY`)",
    reinstall: "rerun the installer",
    restart: "restart Codex",
  },
  "packages/dsh/AGENTS.md": {
    providerList: "Search configuration accepts exactly `auto`, `exa`, `keenable`, and `youcom`;",
    timeout30: "at most one 30-second attempt per provider",
    timeout90: "approximate 90-second backend upper bound after three attempts",
    keylessTransport:
      "keyless `https://api.you.com/mcp/free` sends no Authorization header and needs no OAuth flow",
    keylessPrivacy: "keyless does not imply anonymous traffic or no provider logging",
    degradation:
      "Automatic You.com attempts map `maxResults` to `count`, forward `query` to `you-search`, pass only `url` to `you-extract`, and omit unsupported `objective` and `maxCharacters` without local rewriting or truncation.",
    existingMetadata: "Existing Exa/Keenable metadata remains unchanged",
    firstFallback: "retains the first `fallback`",
    orderedFallbacks: "adds ordered `fallbacks`",
  },
  "packages/pi/AGENTS.md": {
    providerList:
      "`OMAGENTS_SEARCH_PROVIDER` accepts exactly `auto`, `exa`, `keenable`, and `youcom`;",
    timeout30:
      "Each backend attempt has a 30-second budget including lazy initialization and the tool call",
    timeout90: "approximate 90-second backend upper bound",
    keylessTransport:
      "keyless `https://api.you.com/mcp/free` sends no Authorization header and needs no OAuth flow",
    keylessPrivacy: "keyless does not imply anonymous traffic or no provider logging",
    degradation:
      "`you-search` forwards `query` and maps `maxResults` to `count`, while `you-extract` receives only `url`; unsupported `objective` and `maxCharacters` are omitted only for that attempt without local rewriting or truncation.",
    existingMetadata: "Existing Exa and Keenable metadata is unchanged",
    firstFallback: "retains the first `fallback`",
    orderedFallbacks: "adds ordered `fallbacks`",
  },
}

const COMMON_STALE_SEARCH_CONTRACTS = ["there is no third attempt"]
const README_STALE_SEARCH_CONTRACTS = {
  "README.md": [
    ...COMMON_STALE_SEARCH_CONTRACTS,
    "supports `auto`, `exa`, and `keenable`;",
    "tries Exa first and makes at most one Keenable attempt after a fallback-eligible Exa failure.",
    "Explicit `exa` and `keenable` retain their direct registrations and native provider tool names.",
    "Automatic Exa-first Proxy with eligible Keenable fallback",
  ],
  "README.zh-cn.md": [
    ...COMMON_STALE_SEARCH_CONTRACTS,
    "支持 `auto`、`exa` 和 `keenable`；",
    "先调用 Exa，并且只在出现符合回退条件的 Exa 失败后最多尝试一次 Keenable。",
    "显式 `exa` 和 `keenable` 保留其直连注册和 provider 原生工具名称。",
    "自动向第二个 provider 回退",
  ],
  "README.ja.md": [
    ...COMMON_STALE_SEARCH_CONTRACTS,
    "`auto`、`exa`、`keenable`をサポートし",
    "最初にExaを呼び出し、フォールバック対象のExa失敗後にのみKeenableを最大1回試行します。",
    "明示的な`exa`と`keenable`は、直接登録とproviderネイティブのツール名を保持します。",
    "第2 providerへの自動フォールバック",
  ],
  "README.ko.md": [
    ...COMMON_STALE_SEARCH_CONTRACTS,
    "`auto`, `exa`, `keenable`을 지원하며",
    "먼저 Exa를 호출하고 fallback 대상 Exa 실패 후에만 Keenable을 최대 한 번 시도합니다.",
    "명시적 `exa` 및 `keenable`은 직접 등록과 provider 네이티브 도구 이름을 유지합니다.",
    "두 번째 provider로의 자동 fallback",
  ],
  "README.tr.md": [
    ...COMMON_STALE_SEARCH_CONTRACTS,
    "`auto`, `exa` ve `keenable` değerlerini destekler;",
    "önce Exa'yı çağırır ve yedeklemeye uygun bir Exa hatasından sonra Keenable'ı en fazla bir kez dener.",
    "Açık `exa` ve `keenable` doğrudan kayıtlarını ve yerel sağlayıcı araç adlarını korur.",
    "ikinci sağlayıcıya otomatik yedekleme",
  ],
}
const AGENT_STALE_SEARCH_CONTRACTS = [
  ...COMMON_STALE_SEARCH_CONTRACTS,
  "accepts exactly `auto`, `exa`, and `keenable`;",
  "accepts `auto`, `exa`, and `keenable`;",
  "tries Exa once, and permits one Keenable attempt only for fallback-eligible failures",
  "Exa-to-Keenable policy",
  "tries Exa before eligible Keenable fallback",
  "same query or URL to the second provider",
  "explicit `exa` and `keenable` retain direct registration",
]

function assertReadmeYouComGuidance(file, text) {
  for (const required of [
    "`youcom`",
    "`youdotcom`",
    "`YDC_API_KEY`",
    "https://api.you.com/mcp",
    "https://api.you.com/mcp/free",
    YOUCOM_OFFICIAL_DOCS,
    "Exa → Keenable → You.com",
    "Authorization: Bearer",
    "`you-search`",
    "`you-extract`",
    'bearer_token_env_var = "YDC_API_KEY"',
  ]) {
    assert.ok(text.includes(required), `${file} omits common identifier ${required}`)
  }
  for (const [category, required] of Object.entries(README_YOUCOM_CONTRACT[file])) {
    assert.ok(text.includes(required), `${file} omits ${category}: ${required}`)
  }
  for (const stale of README_STALE_SEARCH_CONTRACTS[file]) {
    assert.ok(!text.includes(stale), `${file} retains obsolete search guidance: ${stale}`)
  }
}

function assertAgentGuideYouComGuidance(file, text) {
  for (const required of [
    "`youdotcom`",
    "`YDC_API_KEY`",
    "https://api.you.com/mcp",
    "https://api.you.com/mcp/free",
    YOUCOM_OFFICIAL_DOCS,
    "100 queries/day",
    "Exa → Keenable → You.com",
    "same query to Exa, Keenable, and You.com",
    "explicit `exa`, `keenable`, or `youcom`",
  ]) {
    assert.ok(text.includes(required), `${file} omits common identifier ${required}`)
  }
  for (const [category, required] of Object.entries(AGENT_GUIDE_YOUCOM_CONTRACT[file])) {
    assert.ok(text.includes(required), `${file} omits ${category}: ${required}`)
  }
  for (const stale of AGENT_STALE_SEARCH_CONTRACTS) {
    assert.ok(!text.includes(stale), `${file} retains obsolete search guidance: ${stale}`)
  }
}

function mutateSearchClause(text, category, required) {
  const replacements = {
    codexOwner: '`bearer_token_env_var = "YDC_API_KEY"`',
    keylessTransport: "`https://api.you.com/mcp/free`",
  }
  return text.replace(required, replacements[category] ?? "")
}

test("You.com search guidance stays synchronized across all README languages", () => {
  for (const file of READMES) {
    assertReadmeYouComGuidance(file, read(file))
  }
})

test("all agent guides preserve the three-provider search invariants", () => {
  for (const file of AGENT_GUIDES) {
    assertAgentGuideYouComGuidance(file, read(file))
  }
})

test("README and AGENTS search guards reject every retained legacy contract", () => {
  for (const file of READMES) {
    const text = read(file)
    for (const stale of README_STALE_SEARCH_CONTRACTS[file]) {
      assert.throws(
        () => assertReadmeYouComGuidance(file, `${text}\n${stale}\n`),
        /retains obsolete search guidance/,
        `${file} accepted appended stale guidance: ${stale}`
      )
    }
  }
  for (const file of AGENT_GUIDES) {
    const text = read(file)
    for (const stale of AGENT_STALE_SEARCH_CONTRACTS) {
      assert.throws(
        () => assertAgentGuideYouComGuidance(file, `${text}\n${stale}\n`),
        /retains obsolete search guidance/,
        `${file} accepted appended stale guidance: ${stale}`
      )
    }
  }
})

test("README and AGENTS search guards reject every removed semantic clause", () => {
  for (const [file, contract] of Object.entries(README_YOUCOM_CONTRACT)) {
    const text = read(file)
    for (const [category, required] of Object.entries(contract)) {
      const mutated = mutateSearchClause(text, category, required)
      assert.ok(!mutated.includes(required), `${file} ${category} mutation fixture is not unique`)
      assert.throws(
        () => assertReadmeYouComGuidance(file, mutated),
        new RegExp(`omits ${category}\\b`),
        `${file} accepted removal of ${category}`
      )
    }
  }
  for (const [file, contract] of Object.entries(AGENT_GUIDE_YOUCOM_CONTRACT)) {
    const text = read(file)
    for (const [category, required] of Object.entries(contract)) {
      const mutated = mutateSearchClause(text, category, required)
      assert.ok(!mutated.includes(required), `${file} ${category} mutation fixture is not unique`)
      assert.throws(
        () => assertAgentGuideYouComGuidance(file, mutated),
        new RegExp(`omits ${category}\\b`),
        `${file} accepted removal of ${category}`
      )
    }
  }
})

const INACTIVE_DURABLE_GUIDE_MODULES = {
  "packages/core/AGENTS.md": [
    "src/job-board/event-payload.js",
    "src/job-board/checkpoint.js",
    "src/job-board/job-board.js",
    "src/job-board/records.js",
    "src/storage/schema.js",
    "src/storage/json-job-store.js",
  ],
  "packages/opencode/AGENTS.md": [
    "src/durable-v2/host-port.js",
    "src/durable-v2/request-proof.js",
    "src/durable-v2/controller.js",
    "src/durable-v2/checkpoint-adapter.js",
    "src/durable-v2/instructions.js",
    "src/parallel.js",
    "not package-root exports",
  ],
}

test("inactive durable V2 guides preserve module ownership and both rollout blockers", () => {
  for (const [file, modules] of Object.entries(INACTIVE_DURABLE_GUIDE_MODULES)) {
    const text = read(file)
    for (const required of [
      ...modules,
      "internal/offline",
      "final successful-primary message IDs and hashes",
      "typed, attempt-correlated capacity errors",
      "No released-host compatibility or production activation is claimed.",
      "a candidate parent never falls back to legacy",
      "setupParallelV2(ctx)",
      "without a candidate port",
    ]) {
      assert.ok(text.includes(required), `${file} omits inactive candidate boundary: ${required}`)
    }
  }
})

const REDUCED_V2_GUIDES = ["AGENTS.md", "packages/core/AGENTS.md", "packages/opencode/AGENTS.md"]
const REDUCED_V2_GUIDE_CONTRACT = [
  "current terminal outcomes in both `pending` and `injected` notification states are V2-deliverable",
  "complete captured identifying outcome line and detail block",
  "live current-outcome fingerprint",
  "parent-scoped process-local presented set",
  'ctx.session.hook("experimental.idle")',
  "heuristic, best-effort acknowledgement",
  "deprecated `session.idle` is only an idempotent compatibility fallback",
  "does not prove final-request inclusion, provider success, model comprehension, or human reading",
  "Genuine equivalent-terminal result/error backfill",
  "reopens notification as `pending`",
  "without terminal execution-state regression",
  "diagnosed, non-durable in-memory fallback",
  "file-backed flush failure prevents new presentation and acknowledgement",
  "`parallel_status` remains the authoritative complete read of all retained records",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.revert.staged",
  "session.revert.cleared",
  "session.revert.committed",
  "session.forked",
  'ctx.session.hook("fork")',
  "remains nonterminal/active for later authoritative reconciliation",
  "not a claim that its child is still executing",
]

test("root, Core, and OpenCode guides document the reduced V2 current-record contract", () => {
  for (const file of REDUCED_V2_GUIDES) {
    const text = read(file)
    for (const required of REDUCED_V2_GUIDE_CONTRACT) {
      assert.ok(text.includes(required), `${file} omits reduced V2 contract: ${required}`)
    }
  }
})

const README_REDUCED_V2_CONTRACT = {
  "README.md": {
    heading: "## OpenCode V2 Job Board Delivery",
    clauses: [
      "an unacknowledged outcome can repeat across primary contexts",
      "Genuine late result/error backfill reopens the notification even after acknowledgement",
      "duplicates are possible after a crash or other uncertain delivery",
      "does not prove model comprehension or exactly-once delivery",
      "`parallel_status` for the authoritative complete read of all retained records",
    ],
  },
  "README.zh-cn.md": {
    heading: "## OpenCode V2 Job Board 投递",
    clauses: [
      "未确认的结果可能跨多个主上下文重复出现",
      "真正迟到的结果/错误补全会重新打开通知",
      "崩溃或其他投递结果不确定的情况可能产生重复通知",
      "不证明模型已理解内容",
      "不保证 exactly-once（恰好一次）投递",
      "`parallel_status` 是所有保留记录的权威完整读取接口",
    ],
  },
  "README.ja.md": {
    heading: "## OpenCode V2 Job Boardの配信",
    clauses: [
      "未確認の結果は複数のプライマリコンテキストで繰り返されることがあります",
      "真に遅れて到着したresult/errorの補完は、確認後でも通知を再開します",
      "クラッシュなど配信結果が不確かな場合には重複が発生する可能性があります",
      "モデルが内容を理解したことや、exactly-once（厳密に1回）の配信を証明しません",
      "`parallel_status`は保持されている全レコードの権威ある完全な読み取り手段",
    ],
  },
  "README.ko.md": {
    heading: "## OpenCode V2 Job Board 전달",
    clauses: [
      "확인되지 않은 결과는 여러 기본 컨텍스트에서 반복될 수 있습니다",
      "실제로 누락된 결과/오류가 나중에 보완되면 이미 확인된 후에도 알림이 다시 열립니다",
      "비정상 종료 등 전달 결과가 불확실한 경우 중복이 발생할 수 있습니다",
      "모델이 내용을 이해했음이나 exactly-once(정확히 한 번) 전달을 증명하지 않습니다",
      "`parallel_status`는 보존된 모든 레코드에 대한 권위 있는 완전한 읽기",
    ],
  },
  "README.tr.md": {
    heading: "## OpenCode V2 Job Board Teslimatı",
    clauses: [
      "onaylanmamış bir sonuç birincil bağlamlar arasında yinelenebilir",
      "Gerçek geç sonuç/hata geri doldurması, onaydan sonra bile bildirimi yeniden açar",
      "çökme veya teslimatın belirsiz kaldığı diğer durumlarda yinelenen bildirimler oluşabilir",
      "modelin içeriği anladığını veya exactly-once (tam olarak bir kez) teslimatı kanıtlamaz",
      "`parallel_status`, tutulan tüm kayıtların yetkili ve eksiksiz okumasıdır",
    ],
  },
}

function assertReadmeReducedV2Contract(file, text) {
  const contract = README_REDUCED_V2_CONTRACT[file]
  assert.ok(text.includes(contract.heading), `${file} omits ${contract.heading}`)
  for (const required of ["`pending`", "`injected`", ...contract.clauses]) {
    assert.ok(text.includes(required), `${file} omits reduced V2 semantics: ${required}`)
  }
}

test("all README languages explain best-effort V2 delivery in their own language", () => {
  for (const file of READMES) assertReadmeReducedV2Contract(file, read(file))
})

test("translated reduced V2 guards reject removal of every language-specific clause", () => {
  for (const file of READMES) {
    const text = read(file)
    for (const clause of README_REDUCED_V2_CONTRACT[file].clauses) {
      const mutated = text.replace(clause, "")
      assert.ok(!mutated.includes(clause), `${file} mutation fixture is not unique: ${clause}`)
      assert.throws(
        () => assertReadmeReducedV2Contract(file, mutated),
        /omits reduced V2 semantics/,
        `${file} accepted removal of ${clause}`
      )
    }
  }
})

test("DSH documentation preserves native acknowledgement while sharing genuine backfill reopening", () => {
  for (const file of ["packages/dsh/AGENTS.md", "packages/dsh/docs/job-board.md"]) {
    const text = read(file)
    for (const required of [
      "genuine equivalent-terminal result/error backfill",
      "even after injection or acknowledgement",
      "without changing its terminal execution state",
    ]) {
      assert.ok(text.includes(required), `${file} omits shared backfill behavior: ${required}`)
    }
  }
  for (const required of ["agent/turn-stopping", "complete ID and detail block"]) {
    assert.ok(
      read("packages/dsh/docs/job-board.md").includes(required),
      `DSH native acknowledgement contract regressed: ${required}`
    )
  }
})

test("candidate addendum narrowly supersedes the default decision and preserves both blockers", () => {
  const design = read("docs/specs/2026-12-10-opencode-v2-durable-job-board-design.md")
  const heading = "## 20. Addendum — Reduced Near-Term Default (2026-12-16)"
  const addendum = design.split(heading)[1] ?? ""
  assert.ok(addendum.length > 0, `candidate design omits ${heading}`)
  for (const required of [
    "supersedes only the rejection of a minimal intermediate **as the near-term default product decision**",
    "does not activate the full durable candidate",
    "Both full-candidate blockers remain",
    "final successful-primary message IDs and hashes after all context hooks",
    "typed, attempt-correlated capacity errors",
    "does not prove released-host candidate compatibility",
    "existing Board path and schema",
    "front/in-place formatter",
    "Board-tail/cache-layout R2 gate",
  ]) {
    assert.ok(addendum.includes(required), `candidate addendum omits ${required}`)
  }
})

test("0.21.0 changelog records every reduced V2 recovery fix", () => {
  const release = read("CHANGELOG.md").split("## [0.19.0]")[0]
  assert.match(release, /^## \[0\.21\.0\] - \d{4}-\d{2}-\d{2}$/m)
  assert.match(release, /^### Fixed$/m)
  for (const required of [
    "OpenCode V2 restart and multi-step recovery",
    "Conditional current-outcome fingerprints",
    "Equivalent-terminal backfill",
    "Interruption, compaction, revert, and fork handling",
    "Diagnosed non-durable fallback",
  ]) {
    assert.ok(release.includes(required), `0.21.0 changelog omits ${required}`)
  }
})

const REDUCED_PUBLIC_DOCUMENTATION = [
  ...READMES,
  ...REDUCED_V2_GUIDES,
  "packages/dsh/AGENTS.md",
  "packages/dsh/docs/job-board.md",
  "CHANGELOG.md",
]
const REDUCED_OVERCLAIM_PATTERNS = [
  ["candidate rollout switch", /\bOMAGENTS_(?:CANDIDATE|DURABLE_V2)\b/],
  [
    "candidate rollout switch",
    /\b(?:enable|activate)\s+(?:the\s+)?candidate\s+(?:mode|activation|protocol)\b/i,
  ],
  ["exactly-once promise", /\b(?:guarantees?|promises?)\s+(?:an\s+)?exactly[- ]once\b/i],
  [
    "final-request-proof claim",
    /\b(?:provides?|guarantees?|proves?)\s+final[- ]request[- ]proof\b/i,
  ],
  [
    "new Board path or schema",
    /\b(?:adds?|introduces?|uses?)\s+(?:a\s+)?new\s+(?:Board|storage)\s+(?:path|schema)\b/i,
  ],
  [
    "Board-tail or cache-layout change",
    /\b(?:Board-tail|cache-layout)\b[^\n.]{0,80}\b(?:changed|approved|adopted|replaced)\b/i,
  ],
]

function assertNoReducedContractOverclaim(file, text) {
  for (const [label, pattern] of REDUCED_OVERCLAIM_PATTERNS) {
    assert.doesNotMatch(text, pattern, `${file} contains a ${label}`)
  }
}

test("reduced public documentation makes no rollout, exact-delivery, storage, or cache-layout claim", () => {
  for (const file of REDUCED_PUBLIC_DOCUMENTATION) {
    assertNoReducedContractOverclaim(file, read(file))
  }
  for (const [fixture, label] of [
    ["Enable candidate mode with OMAGENTS_CANDIDATE=1.", "candidate rollout switch"],
    ["Delivery guarantees exactly-once notification.", "exactly-once promise"],
    ["This provides final-request-proof.", "final-request-proof claim"],
    ["This adds a new Board schema.", "new Board path or schema"],
    ["The Board-tail layout is changed.", "Board-tail or cache-layout change"],
    ["The cache-layout is changed.", "Board-tail or cache-layout change"],
  ]) {
    assert.throws(
      () => assertNoReducedContractOverclaim("overclaim fixture", fixture),
      new RegExp(label),
      `reduced-contract guard accepted: ${fixture}`
    )
  }
})

const PUBLIC_ROLLOUT_FILES = [...READMES, ...PACKAGE_MANIFESTS, "packages/opencode/bin/install.js"]

function assertNoUnsupportedRolloutClaim(file, text) {
  assert.doesNotMatch(
    text,
    /\b(?:candidate\s+(?:activation|mode|protocol)|durable[- ]candidate|durable[- ]v2)\b/i,
    `${file} must not advertise an unsupported candidate default or host`
  )
  for (const identifier of [
    "candidateHost",
    "onCandidateController",
    "lastSuccessfulPrimary",
    "typedCapacityErrors",
    "successfulPrimaryHash",
    "SESSION_INPUT_TOO_LARGE",
    "OMAGENTS_CANDIDATE",
    "OMAGENTS_DURABLE_V2",
  ]) {
    assert.ok(
      !text.includes(identifier),
      `${file} exposes internal candidate identifier ${identifier}`
    )
  }
}

test("public documentation and configuration expose no candidate rollout claim or switch", () => {
  for (const file of PUBLIC_ROLLOUT_FILES) assertNoUnsupportedRolloutClaim(file, read(file))
  for (const claim of [
    "Candidate mode is now the default.",
    "The durable candidate is supported on this host.",
    "Enable candidate activation with OMAGENTS_CANDIDATE=1.",
  ]) {
    assert.throws(
      () => assertNoUnsupportedRolloutClaim("rollout fixture", claim),
      /must not advertise|exposes internal candidate/
    )
  }
})

test("public-rollout guard rejects spaced Durable V2 claims only in candidate scope", async (t) => {
  for (const claim of [
    "Durable V2 is now the default.",
    "Durable V2 is supported on OpenCode 2.5.1.",
    "Enable Durable V2 with candidateMode=true.",
  ]) {
    await t.test(claim, () => {
      assert.throws(
        () => assertNoUnsupportedRolloutClaim("spaced rollout fixture", claim),
        /must not advertise/,
        `public-rollout guard accepted: ${claim}`
      )
    })
  }
  assert.doesNotThrow(() =>
    assertNoUnsupportedRolloutClaim(
      "unrelated documentation fixture",
      "OpenCode 2.5.1 remains supported and the default durable Board is unchanged."
    )
  )
})

test("release guidance keeps five versions aligned and publishes Core before sequential hosts", () => {
  const releaseVersion = readJson("package.json").version
  assert.deepEqual(
    PACKAGE_MANIFESTS.map((file) => readJson(file).version),
    Array(PACKAGE_MANIFESTS.length).fill(releaseVersion)
  )
  for (const file of HOST_MANIFESTS) {
    const pkg = readJson(file)
    assert.equal(pkg.dependencies["@omagents/core"], releaseVersion, file)
    for (const otherHost of PACKAGE_NAMES.slice(1)) {
      assert.equal(
        pkg.dependencies[otherHost],
        undefined,
        `${file} must not depend on ${otherHost}`
      )
    }
  }
  for (const file of ["AGENTS.md", "CONTRIBUTING.md", ...READMES]) {
    assert.ok(read(file).includes(RELEASE_ORDER), `${file} omits the deterministic release order`)
  }
  for (const file of ["AGENTS.md", "CONTRIBUTING.md"]) {
    assert.match(
      read(file),
      /build, test, pack, and publish all five/i,
      `${file} must require build, test, pack, and publish for every aligned release`
    )
  }
})

test("all README languages document Pi and on-demand loading", () => {
  const headings = {
    "README.md": ["## On-demand Loading", "## Pi Job Board Behavior"],
    "README.zh-cn.md": ["## 按需加载", "## Pi Job Board 行为"],
    "README.ja.md": ["## オンデマンド読み込み", "## Pi Job Boardの動作"],
    "README.ko.md": ["## 온디맨드 로딩", "## Pi Job Board 동작"],
    "README.tr.md": ["## İsteğe Bağlı Yükleme", "## Pi Job Board Davranışı"],
  }
  for (const file of READMES) {
    const text = read(file)
    for (const heading of headings[file]) {
      assert.ok(text.includes(heading), `${file} omits ${heading}`)
    }
    for (const required of [
      "npx @omagents/omagents-pi",
      "@omagents/omagents-pi",
      "resources_discover",
      "mcp__<server>__load_tools",
      "PI_CODING_AGENT_DIR",
      "~/.pi/agent",
      "job-board.json",
      "omagents/job-board.lock",
      "CHILD_TIMEOUT",
      "parallel_status",
      "wait_for_jobs",
      "no-active",
      "120000",
      "injected",
      "acknowledged",
    ]) {
      assert.ok(text.includes(required), `${file} omits Pi/on-demand detail: ${required}`)
    }
  }
})

test("root AGENTS guide pins the Pi host invariants", () => {
  const text = read("AGENTS.md")
  for (const required of [
    "## Pi Host (`packages/pi/`)",
    "@omagents/omagents-pi",
    "pi.extensions",
    "engine",
    "resources_discover",
    "OMAGENTS_PI_ROLE=subagent",
    "pi --mode json -p --no-session",
    "HOST_RESTARTED",
    "job-board.lock",
    "unwritable config directory",
    "grace window",
    "re-reads the lock",
    "CHILD_TIMEOUT",
    "injected",
    "acknowledged",
    "parallel_status",
    "wait_for_jobs",
    "no-active",
    "120000",
    "no acknowledgement boundary",
    "agent_settled",
    "omagents-board-wakeup",
    "agent-facing prompts",
    "user's input language",
  ]) {
    assert.ok(text.includes(required), `AGENTS.md omits Pi invariant: ${required}`)
  }
  const piGuide = read("packages/pi/AGENTS.md")
  for (const required of [
    "peerDependencies",
    "resources_discover",
    "pi.registerMcpServer",
    "OMAGENTS_PI_ROLE=subagent",
    "HOST_RESTARTED",
    "job-board.lock",
    "unwritable config directory",
    "grace window",
    "re-reads the lock",
    "CHILD_TIMEOUT",
    "injected",
    "parallel_status",
    "wait_for_jobs",
    "no-active",
    "120000",
    "agent_settled",
    "omagents-board-wakeup",
  ]) {
    assert.ok(piGuide.includes(required), `packages/pi/AGENTS.md omits: ${required}`)
  }
})

test("the newest released changelog version matches the package version", () => {
  const changelog = read("CHANGELOG.md")
  // `[Unreleased]` has no ` - <date>` suffix, so it is intentionally excluded:
  // only a genuinely released `## [x.y.z] - date` heading may match the version.
  const released = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\] - /gm)].map((match) => match[1])
  assert.ok(released.length > 0, "CHANGELOG must have at least one released version")
  assert.equal(
    released[0],
    readJson("package.json").version,
    "newest released CHANGELOG entry must equal the root package version"
  )
})

test("workspace guidance uses package paths and current verification commands", () => {
  for (const file of ["AGENTS.md", "CONTRIBUTING.md"]) {
    const text = read(file)
    assert.ok(text.includes("packages/opencode/src/parallel.js"), file)
    assert.doesNotMatch(text, /\.opencode\/plugins\/parallel\.js/, file)
    assert.ok(text.includes("npm test --workspaces --if-present"), file)
    assert.ok(text.includes(DSH_WORKSPACE_TEST), file)
    assert.ok(text.includes("npm run typecheck --workspace @omagents/omagents-dsh"), file)
    assert.ok(text.includes("npm run pack:all"), file)
    assert.ok(text.includes("npm run test:packed"), file)
    assert.ok(text.includes("npm run test:browser"), file)
    assert.ok(text.includes("packages/core/hooks/project-venv.js"), file)
  }
})

test("documentation keeps templates scoped and optional Python tools on demand", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "templates")), false)
  for (const file of ["AGENTS.md", "CONTRIBUTING.md", "packages/core/AGENTS.md", ...READMES]) {
    const text = read(file)
    assert.doesNotMatch(text, /^[├└]── templates\//m, file)
    assert.ok(text.includes("packages/core/skills/deep-research/templates/"), file)
    assert.ok(text.includes("jinja2"), file)
    assert.doesNotMatch(
      text,
      /(?:markitdown|playwright|officecli)[^\n.]*\b(?:are|is)\s+pre-?installed\b/i,
      file
    )
    assert.doesNotMatch(text, /optional Python (?:tools|packages)[^\n.]*\bpre-?installed\b/i, file)
  }
  for (const file of [
    "packages/core/AGENTS.md",
    "packages/dsh/AGENTS.md",
    "packages/dsh/README.md",
  ]) {
    assert.ok(read(file).includes("agents-python-tools"), `${file} must reference the Python skill`)
  }
})

test("DSH documentation covers installation, native UI, cancellation, recovery, security, and troubleshooting", () => {
  const readme = read("packages/dsh/README.md")
  const jobBoard = read("packages/dsh/docs/job-board.md")
  for (const heading of [
    "## Installation",
    "## Native Web Job Board",
    "## Cancellation",
    "## Recovery",
    "## Authorization and Security",
    "## Troubleshooting",
  ]) {
    assert.ok(readme.includes(heading), `DSH README omits ${heading}`)
  }
  for (const heading of [
    "## UI",
    "## Cancellation",
    "## Recovery",
    "## Authorization and Security",
    "## Troubleshooting",
  ]) {
    assert.ok(jobBoard.includes(heading), `Job Board guide omits ${heading}`)
  }
  const combined = `${readme}\n${jobBoard}`
  const recoveryTriggers =
    "Recovery triggers are startup after live-Agent and Session-query capabilities activate, manual refresh through `listJobs`, every new `watchJobs` stream (including reconnection), and authoritative lifecycle events. Startup reconciliation waits for those query capabilities; Remote refreshes and initial/reconnect baselines reconcile only authorized active jobs, while lifecycle events apply their native outcomes directly. Cold Remote queries also defer until the query capabilities are available. There is no periodic running-job poll:"
  for (const [file, text] of [
    ["packages/dsh/README.md", readme],
    ["packages/dsh/docs/job-board.md", jobBoard],
  ]) {
    assert.ok(text.includes(recoveryTriggers), `${file} has stale or incomplete recovery triggers`)
    assert.match(
      text,
      /observed active external run/i,
      `${file} omits the observed-active exception`
    )
    assert.match(
      text,
      /cold[^\n]*(?:session-not-found|missing Session read)/i,
      `${file} omits the cold-miss exception`
    )
  }
  assert.ok(
    readme.includes("no active run is authoritatively observable"),
    "DSH README must qualify missing/unreadable interrupted recovery"
  )
  for (const required of [
    "dsh plugin --profile web add @omagents/omagents-dsh",
    "31 skills",
    "current turn",
    "descendants continue",
    "External one-shot",
    "cannot resume",
    "Viewing details never acknowledges",
    "whole-set",
    "baseline",
    "remote-access/denied",
    "active DSH profile",
    "job-board.json",
    "interrupted",
    "parallel_status",
    "cancel_task",
    "/ps",
  ]) {
    assert.ok(combined.includes(required), `DSH documentation omits ${required}`)
  }
})

test("root READMEs qualify interrupted recovery with the observed-active cold-miss exception", () => {
  const qualifiers = new Map([
    ["README.md", "no active run is authoritatively observable"],
    ["README.zh-cn.md", "没有可权威观测到的活动运行"],
    ["README.ja.md", "権威的に観測可能なアクティブな実行がない場合にのみ"],
    ["README.ko.md", "권위 있게 관찰 가능한 활성 실행이 없을 때만"],
    ["README.tr.md", "yetkili olarak gözlemlenebilir etkin bir çalıştırma olmadığında"],
  ])
  for (const file of READMES) {
    const text = read(file)
    assert.ok(
      text.includes(qualifiers.get(file)),
      `${file} omits the no-authoritative-active-run qualifier`
    )
    assert.ok(text.includes("active external"), `${file} omits the observed active external run`)
    assert.ok(text.includes("cold session-not-found"), `${file} omits the cold-miss exception`)
    assert.ok(text.includes("interrupted"), `${file} omits interrupted recovery`)
  }
})

test("changelog has a versioned Windows physical traversal fix", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.18.1]")[0]
  assert.match(release, /^## \[0\.18\.2\] - 2026-12-02$/m)
  for (const required of [
    "Windows symlink/junction parent traversal",
    "lexical parent",
    "internal run/loop storage",
    "ordinary parent traversal",
  ]) {
    assert.ok(release.includes(required), `0.18.2 changelog omits ${required}`)
  }
})

test("changelog has a versioned deep-research state safety release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.18.0]")[0]
  assert.match(release, /^## \[0\.18\.1\] - 2026-12-02$/m)
  for (const required of [
    "Shared loop queue integrity",
    "same-directory atomic replacement",
    "exact run ID",
    "Evidence-backed completion",
    "exact consumed queue snapshot",
    "pre-3",
  ]) {
    assert.ok(release.includes(required), `0.18.1 changelog omits ${required}`)
  }
})

test("changelog has a versioned host audit release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.17.1]")[0]
  assert.match(release, /^## \[0.18\.0\] - 2026-11-30$/m)
  for (const required of [
    "tools.websearch.search",
    "2026-07-28",
    "skills.max_context_tokens",
    "0.2.2-rc.5",
  ]) {
    assert.ok(release.includes(required), `0.18.0 changelog omits ${required}`)
  }
})

test("changelog has a versioned doas non-interactive fix release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.17.0]")[0]
  assert.match(release, /^## \[0.17.1\] - 2026-11-27$/m)
  for (const required of ["doas -n <command>", "decision-tree line"]) {
    assert.ok(release.includes(required), `0.17.1 changelog omits ${required}`)
  }
})

test("changelog has a versioned privilege escalation skill release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.16.3]")[0]
  assert.match(release, /^## \[0.17.0\] - 2026-11-27$/m)
  for (const required of [
    "Privilege escalation skill",
    "privilege-escalation",
    "--disable-internal-agent",
    "19 OmAgents / 34 total",
  ]) {
    assert.ok(release.includes(required), `0.17.0 changelog omits ${required}`)
  }
})

test("changelog has a versioned built-in websearch defaulting release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.16.2]")[0]
  assert.match(release, /^## \[0.16.3\] - 2026-11-27$/m)
  for (const required of [
    "Built-in OpenCode websearch defaulting",
    '"websearch": false',
    "--keep-websearch",
    "never overwritten",
    "already installed",
  ]) {
    assert.ok(release.includes(required), `0.16.3 changelog omits ${required}`)
  }
})

test("changelog has a versioned Superpowers 7.0.2 release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.16.1]")[0]
  assert.match(release, /^## \[0.16.2\] - 2026-11-27$/m)
  for (const required of [
    "Superpowers upgraded from 6.4.2 to 7.0.2",
    "pinned to `22f0b46`",
    "compaction",
    "generate",
    "brainstorming",
  ]) {
    assert.ok(release.includes(required), `0.16.2 changelog omits ${required}`)
  }
})

test("changelog has a versioned process-scoped Exa deprioritization release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.16.0]")[0]
  assert.match(release, /^## \[0.16.1\] - 2026-11-25$/m)
  for (const required of [
    "Process-scoped Exa deprioritization",
    "Keenable → You.com → Exa",
    "memory-only",
    "no cooldown or persistence",
    "provider-neutral routing language",
  ]) {
    assert.ok(release.includes(required), `0.16.1 changelog omits ${required}`)
  }
})

test("changelog has a versioned automatic Search Proxy and You.com release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.15.0]")[0]
  assert.match(release, /^## \[0.16.0\] - 2026-11-25$/m)
  for (const required of [
    "Automatic search MCP Proxy",
    "You.com search provider",
    "Exa → Keenable → You.com",
    "YDC_API_KEY",
    "fallbacks",
  ]) {
    assert.ok(release.includes(required), `0.16.0 changelog omits ${required}`)
  }
})

test("changelog has a versioned Superpowers documentation-path release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.14.2]")[0]
  assert.match(release, /^## \[0.15.0\] - 2026-11-20$/m)
  for (const required of [
    "Superpowers documentation paths",
    "OpenCode V2",
    "V1 injects the equivalent path preference",
    "not migrated automatically",
  ]) {
    assert.ok(release.includes(required), `0.15.0 changelog omits ${required}`)
  }
})

test("changelog has a versioned OpenCode compatibility release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.14.1]")[0]
  assert.match(release, /^## \[0.14.2\] - 2026-11-17$/m)
  for (const required of [
    "OpenCode 2.3 native subagent compatibility",
    "DSH plugin discovery metadata",
    "Release registry confirmation",
  ]) {
    assert.ok(release.includes(required), `0.14.2 changelog omits ${required}`)
  }
})

test("changelog has a versioned multi-host and full-DSH release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.13.1]")[0]
  assert.match(release, /^## \[0.14.0\] - 2026-11-15$/m)
  for (const required of [
    "@omagents/core",
    "@omagents/omagents-codex",
    "@omagents/omagents-dsh",
    "Job Board",
    "33",
    "npm workspaces",
  ]) {
    assert.ok(release.includes(required), `0.14.0 changelog omits ${required}`)
  }
})

test("changelog has a versioned DSH compatibility release entry", () => {
  const changelog = read("CHANGELOG.md")
  const release = changelog.split("## [0.14.0]")[0]
  assert.match(release, /^## \[0.14.1\] - 2026-11-16$/m)
  for (const required of [
    "0.2.2-rc.3",
    "cordis.patch.yml",
    "insert",
    "mcpManager",
    "resolveName",
    "parentSessionId",
  ]) {
    assert.ok(release.includes(required), `0.14.1 changelog omits ${required}`)
  }
})

test("scoped package guides and approved multi-host design artifacts are present", () => {
  for (const file of [
    "packages/core/AGENTS.md",
    "packages/opencode/AGENTS.md",
    "packages/codex/AGENTS.md",
    "packages/dsh/AGENTS.md",
    "docs/specs/2026-11-13-multi-host-packages-dsh-design.md",
    "docs/plans/2026-11-13-multi-host-packages-dsh.md",
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} must be included`)
    assert.ok(read(file).length > 0, `${file} must not be empty`)
  }
  assert.ok(read("packages/opencode/AGENTS.md").includes("npx @omagents/omagents"))
  assert.ok(read("packages/codex/AGENTS.md").includes("npx @omagents/omagents-codex"))
  assert.ok(read("packages/dsh/AGENTS.md").includes(DSH_WORKSPACE_TEST))
})

test("verification notes include the confirmed cross-platform CI run", () => {
  for (const file of [
    "AGENTS.md",
    "CONTRIBUTING.md",
    "packages/dsh/README.md",
    "packages/dsh/AGENTS.md",
  ]) {
    const text = read(file)
    assert.ok(text.includes("Linux x64"), file)
    assert.ok(text.includes("chromium_headless_shell-1259"), file)
    assert.ok(text.includes("46791326081"), file)
    assert.ok(text.includes("Linux"), file)
    assert.ok(text.includes("Windows"), file)
    assert.doesNotMatch(
      text,
      /require first CI confirmation|still require first CI confirmation/,
      file
    )
  }
})

test("secure LSP and research reads document their platform limits", () => {
  const platformMarkers = {
    "README.md": ["Linux-only", "macOS and Windows", "`recovery_required`", "profile-tenure"],
    "README.zh-cn.md": ["仅限 Linux", "macOS 和 Windows", "`recovery_required`", "profile-tenure"],
    "README.ja.md": ["Linux限定", "macOSとWindows", "`recovery_required`", "profile-tenure"],
    "README.ko.md": ["Linux 전용", "macOS와 Windows", "`recovery_required`", "profile-tenure"],
    "README.tr.md": ["yalnızca Linux", "macOS ve Windows", "`recovery_required`", "profile-tenure"],
  }
  for (const [file, markers] of Object.entries(platformMarkers)) {
    const text = read(file)
    for (const marker of markers) {
      assert.ok(text.includes(marker), `${file} omits platform/recovery marker: ${marker}`)
    }
  }
  for (const file of [
    "AGENTS.md",
    "packages/core/AGENTS.md",
    "packages/opencode/README.md",
    "packages/opencode/AGENTS.md",
    "packages/codex/README.md",
    "packages/codex/AGENTS.md",
    "packages/dsh/README.md",
    "packages/dsh/AGENTS.md",
    "packages/pi/README.md",
    "packages/pi/AGENTS.md",
  ]) {
    const text = read(file)
    for (const marker of ["Linux-only", "macOS", "Windows", "unsupported"]) {
      assert.ok(text.includes(marker), `${file} omits secure-read platform marker: ${marker}`)
    }
  }
})

test("durable Board recovery and refcounted singleton are documented", () => {
  const recoveryMarkers = {
    "README.md": ["refcounted runtime", "profile-tenure", "recovery_required"],
    "README.zh-cn.md": ["带引用计数的 singleton", "profile-tenure", "recovery_required"],
    "README.ja.md": ["参照カウント付きsingleton", "profile-tenure", "recovery_required"],
    "README.ko.md": ["참조 카운트 singleton", "profile-tenure", "recovery_required"],
    "README.tr.md": ["referans sayımlı singleton", "profile-tenure", "recovery_required"],
  }
  for (const [file, markers] of Object.entries(recoveryMarkers)) {
    const text = read(file)
    for (const marker of markers) {
      assert.ok(text.includes(marker), `${file} omits Board recovery marker: ${marker}`)
    }
    assert.doesNotMatch(
      text,
      /second runtime, in the same process or another, keeps an instance-local/i,
      `${file} must not describe every same-process runtime as a non-owner`
    )
  }
  for (const file of ["AGENTS.md", "packages/pi/README.md", "packages/pi/AGENTS.md"]) {
    const text = read(file)
    assert.ok(text.includes("profile-tenure"), file)
    assert.ok(text.includes("recovery_required"), file)
    assert.doesNotMatch(text, /delete only `job-board\.lock`/i, file)
  }
})

test("current verification lists the eval/seal sequence and records the passing browser gate", () => {
  for (const file of [
    "AGENTS.md",
    "CONTRIBUTING.md",
    "packages/opencode/README.md",
    "packages/codex/README.md",
    "packages/dsh/README.md",
    "packages/dsh/AGENTS.md",
  ]) {
    const text = read(file)
    for (const command of [
      "npm run test:eval -- --suite all",
      "npm run cache:seal:offline",
      "npm run pack:all",
      "npm run test:packed",
      "npm run test:browser",
    ]) {
      assert.ok(text.includes(command), `${file} omits final gate command: ${command}`)
    }
  }
  for (const file of [
    "AGENTS.md",
    "CONTRIBUTING.md",
    "packages/opencode/README.md",
    "packages/codex/README.md",
    "packages/dsh/README.md",
    "packages/dsh/AGENTS.md",
  ]) {
    const text = read(file)
    for (const marker of [
      "Node v24.22.3",
      "chromium_headless_shell-1260",
      "1 test / 1 pass / 0 fail",
    ]) {
      assert.ok(text.includes(marker), `${file} omits current browser evidence: ${marker}`)
    }
    assert.ok(!text.includes("UNPROVEN"), `${file} still marks the current browser gate unproven`)
  }
})

test("DSH publish allowlist documentation includes the doctor bin surface", () => {
  for (const file of ["AGENTS.md", "packages/dsh/AGENTS.md"]) {
    const text = read(file)
    assert.ok(text.includes("`dist/`, `bin/`, and `cordis.patch.yml`"), file)
  }
})

test("root AGENTS pins the technical-debt prevention rules and their enforcement", () => {
  const text = read("AGENTS.md")
  assert.ok(text.includes("## Technical-Debt Prevention Rules"))
  for (const required of [
    "One authoritative contract per surface",
    "Every workspace's authored sources must be inside the root gates",
    "No floating runtime dependency",
    "Every long-lived child process declares its lifetime, environment, and teardown",
    "Liveness comes from a kernel lock, never from a file's existence",
    "Complexity is ratcheted on named hotspots",
    "The public surface is a budget",
    "Release preparation is a transaction",
    "explicitly semantics-changing",
    "Test through the boundary you ship, and await async boundaries",
    "Platform support is declared, not inferred",
    "Docs are part of the contract",
    "Blocked work is recorded with evidence, never forced",
    "No unrequested files, scripts, or scope",
  ]) {
    assert.ok(text.includes(required), `AGENTS.md must state: ${required}`)
  }
  // A rule without a named enforcing mechanism is aspirational, not a rule.
  for (const mechanism of [
    "tests/format-coverage.test.js",
    "packages/core/test/board-service-platform.test.js",
    "tests/platform-path-hygiene.test.js",
    "tests/architecture-governance.test.js",
    "tests/release-workflow.test.js",
    "tests/documentation.test.js",
  ]) {
    assert.ok(text.includes(mechanism), `AGENTS.md must name the enforcing mechanism ${mechanism}`)
  }
})

test("root AGENTS pins the branch and merge workflow", () => {
  const text = read("AGENTS.md")
  assert.ok(text.includes("## Branch and Merge Workflow"))
  for (const required of [
    "Work on a topic branch",
    "Validate on the branch before integrating",
    "Integrate as clean commits",
    "Never force-push `main`",
    "No commit, push, tag or publish without explicit authorization",
  ]) {
    assert.ok(text.includes(required), `AGENTS.md must state: ${required}`)
  }
})

test("the routing guide pins effective metadata, task boundaries, evidence, and Pi shadows", () => {
  const text = read("docs/skill-routing.md")
  for (const required of [
    "# Language-Neutral Skill Routing",
    "16 OmAgents + 15 Superpowers = 31",
    "`opencode-v1`, `opencode-v2`, `codex`, `dsh`, and `pi`",
    "`description-overrides.js`",
    "`applySkillDescriptionOverride`",
    "never edit `node_modules/superpowers`",
    "/^Use (?:when|for|only when)\\b|\\bTrigger\\b/",
    "320 JavaScript UTF-16 code units",
    "## Decision table",
    "Structural Office creation, inspection, or editing",
    "Explicit Python-library workflows",
    "evaluation the installed CLI cannot perform",
    "Read-only technical-debt assessment",
    "Behavior-preserving restructuring",
    "Reachability-proven deletion",
    "Evidence-backed generated-code cleanup",
    "Ambiguous requirements or design exploration",
    "Approved requirements/design to implementation plan",
    "Execute an existing plan inline",
    "Request a new review",
    "Evaluate review feedback already received",
    "Declared release-readiness gates",
    "Completion evidence before commit or PR",
    "Code bug or test failure",
    "Superpowers session or skill-route diagnosis",
    "## Evidence boundaries",
    "Corpus validation is not behavioral evidence",
    "fresh session",
    "catalogSha256",
    "policySha256",
    "active skill path and raw-byte SHA-256",
    "incident was not reproduced",
    "root cause remains `unknown`",
    "no causal improvement claim",
    "## Pi shadow semantics",
    "`shadowedSkills`",
    "`config-skills`",
    "`user-agents`",
    "`project-pi`",
    "`project-agents`",
    "not missing or stale",
    "physical paths",
    "`not_checked`",
    "never mutates user skills",
  ]) {
    assert.ok(text.includes(required), `docs/skill-routing.md omits: ${required}`)
  }
})

test("observation evidence separates probe modes and retains incomplete attempts", () => {
  for (const file of ["evals/skill-routing/README.md", "docs/skill-routing.md"]) {
    const text = read(file)
    for (const required of [
      "`probeType`",
      "`natural`",
      "`explicit`",
      "`completion`",
      "`completed`",
      "`incomplete`",
      "`incompleteReason`",
      "raw events",
      "incomplete attempts are excluded from matched counts",
      "natural and explicit results are reported separately",
      "inseparable per-attempt sidecar",
      "Historical observations",
    ]) {
      assert.ok(text.includes(required), `${file} omits observation-evidence rule: ${required}`)
    }
  }
})

test("all five README languages link the routing contract without claiming causal improvement", () => {
  const contracts = {
    "README.md": {
      heading: "## Language-Neutral Skill Routing",
      limitation:
        "The original incident was not reproduced, so no causal routing improvement is claimed.",
    },
    "README.zh-cn.md": {
      heading: "## 语言中立的技能路由",
      limitation: "原始事件未被复现，因此不声称路由得到因果改进。",
    },
    "README.ja.md": {
      heading: "## 言語に中立なスキルルーティング",
      limitation: "元の事象は再現されなかったため、因果的なルーティング改善は主張しません。",
    },
    "README.ko.md": {
      heading: "## 언어 중립적 스킬 라우팅",
      limitation: "원래 사건은 재현되지 않았으므로 인과적 라우팅 개선을 주장하지 않습니다.",
    },
    "README.tr.md": {
      heading: "## Dilden Bağımsız Beceri Yönlendirmesi",
      limitation:
        "Özgün olay yeniden üretilemediği için nedensel bir yönlendirme iyileşmesi iddia edilmez.",
    },
  }
  for (const [file, contract] of Object.entries(contracts)) {
    const text = read(file)
    for (const required of [
      contract.heading,
      contract.limitation,
      "docs/skill-routing.md",
      "31",
      "officecli",
      "agents-python-tools",
      "node_modules/superpowers",
      "320",
      "UTF-16",
    ]) {
      assert.ok(text.includes(required), `${file} omits routing contract: ${required}`)
    }
  }
})

test("agent and Pi guides preserve effective-routing and sanitized-shadow contracts", () => {
  for (const file of ["AGENTS.md", "packages/core/AGENTS.md"]) {
    const text = read(file)
    for (const required of [
      "docs/skill-routing.md",
      "description-overrides.js",
      "/^Use (?:when|for|only when)\\b|\\bTrigger\\b/",
      "320 JavaScript UTF-16 code units",
      "node_modules/superpowers",
      "exactly 31",
    ]) {
      assert.ok(text.includes(required), `${file} omits effective-routing contract: ${required}`)
    }
  }
  for (const file of ["packages/pi/AGENTS.md", "packages/pi/README.md"]) {
    const text = read(file)
    for (const required of [
      "../../docs/skill-routing.md",
      "shadowedSkills",
      "config-skills",
      "user-agents",
      "project-pi",
      "project-agents",
      "not missing or stale",
      "physical paths",
      "not_checked",
      "never mutates user skills",
    ]) {
      assert.ok(text.includes(required), `${file} omits Pi shadow contract: ${required}`)
    }
  }
})

test("the changelog records routing delivery without an unsupported improvement claim", () => {
  const unreleased = read("CHANGELOG.md").split("## [0.24.0]")[0]
  const entry = "**Language-neutral skill routing and effective-catalog verification:**"
  assert.equal(unreleased.split(entry).length - 1, 1, "expected one routing CHANGELOG entry")
  for (const required of [
    entry,
    "31 effective descriptions",
    "docs/skill-routing.md",
    "Pi shadow diagnostics",
    "The original incident was not reproduced, so no measured model-routing improvement is claimed.",
  ]) {
    assert.ok(unreleased.includes(required), `CHANGELOG routing entry omits: ${required}`)
  }
})

// The host evidence record claims to describe the *pinned* DSH line. Nothing
// automatically re-probes an upgraded host, so the pin and the record are kept
// in agreement by this check: a bump that forgets the record fails the gate
// instead of leaving a silently stale capability claim.
function staleDshEvidenceVersion(document, pinnedVersion) {
  const heading = /^### DSH `([^`]+)`$/m.exec(document)
  if (!heading) return "the DSH evidence section is missing"
  if (heading[1] !== pinnedVersion)
    return `the DSH evidence section records ${heading[1]} but the pin is ${pinnedVersion}`
  const start = heading.index
  const rest = document.slice(start + heading[0].length)
  const end = rest.search(/^###? /m)
  const section = end === -1 ? rest : rest.slice(0, end)
  const stale = [...section.matchAll(/0\.3\.0-rc\.\d+/g)]
    .map((match) => match[0])
    .filter((version) => version !== pinnedVersion)
  return stale.length === 0
    ? null
    : `the DSH evidence body still names ${[...new Set(stale)].join(", ")}`
}

test("the host evidence record names the pinned DSH line", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "packages/dsh/package.json"), "utf8"))
  // The host CLI is a dev dependency; the profile plugins are dependencies.
  const pinned =
    manifest.devDependencies?.["@deepseek-ai/dsh"] ?? manifest.dependencies?.["@deepseek-ai/dsh"]
  assert.equal(typeof pinned, "string", "the DSH host pin must be an exact version")
  const document = fs.readFileSync(path.join(ROOT, "docs/host-evidence-channels.md"), "utf8")
  assert.equal(staleDshEvidenceVersion(document, pinned), null)
})

test("a stale host evidence record is rejected", () => {
  const lines = (...parts) => parts.join(String.fromCharCode(10))
  const staleHeading = lines(
    "### DSH `0.3.0-rc.3`",
    "",
    "- reports `0.3.0-rc.3` and `0.3.0-rc.4`",
    "",
    "### Next"
  )
  assert.match(staleDshEvidenceVersion(staleHeading, "0.3.0-rc.4"), /records 0\.3\.0-rc\.3/)
  const staleBody = lines("### DSH `0.3.0-rc.4`", "", "- reports `0.3.0-rc.3`", "")
  assert.match(staleDshEvidenceVersion(staleBody, "0.3.0-rc.4"), /body still names 0\.3\.0-rc\.3/)
  const current = lines("### DSH `0.3.0-rc.4`", "", "- ok", "")
  assert.equal(staleDshEvidenceVersion(current, "0.3.0-rc.4"), null)
  assert.match(staleDshEvidenceVersion("## nothing here", "0.3.0-rc.4"), /section is missing/)
})
