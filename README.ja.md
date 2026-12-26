# OmAgents

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-Plugin-blue)](https://opencode.ai)
[![npm version](https://img.shields.io/npm/v/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![npm downloads](https://img.shields.io/npm/dm/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![GitHub stars](https://img.shields.io/github/stars/omagents/omagents?style=social)](https://github.com/omagents/omagents/stargazers)

[English](README.md) | [简体中文](README.zh-cn.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

**儀式を減らし、能力を増やす。**

OmAgentsは、**OpenCode**、**Codex**、**DeepSeek Harness (DSH)**、**Pi**に**31個のskills（OmAgents 16 + Superpowers 15）**、MCP統合、永続的なバックグラウンドジョブ、適応型Deep Research、Pythonツールを追加します。共有Coreパッケージが状態とホスト非依存の動作を統一します。

- **デフォルトはネイティブ。** ホストのツール、subagents、インターフェースが主導権を保ち、第二のagent loop、第二のLLM router、必須の方法論はありません。
- **重要な部分は決定論的に。** コードが状態、予算、リース、検証を担当し、モデルが意味と叙事を判断します。
- **プロンプトを膨らませずに能力を拡張。** コンパクトなガイド付きルーティングとBoard/状態コンテキストだけを常駐させ、完全なskillsと大規模なMCP schemasはオンデマンドで読み込みます。

---

## インストール

使用するホストのパッケージを選択してください。インストーラーにホストの位置引数はありません。

```bash
# OpenCode
npx @omagents/omagents

# Codex
npx @omagents/omagents-codex

# DeepSeek Harness
dsh plugin --profile web add @omagents/omagents-dsh

# Pi
npx @omagents/omagents-pi
```

インストール後にホストを再起動してください。`@omagents/core`は依存関係として自動的にインストールされるため、**pluginとして別途インストールしないでください**。現在のリリース候補では、5つのパッケージすべてが**0.27.0**に揃っています。

Pythonを使用するskillsには、PATH上のPython 3.11+が必要です。DSHにはNode.js `^24.22.3 || >=26.13.1`とDSH `>=0.3.0-rc.4 <0.3.1-0`が必要です。PiにはPi `>=1.10.0 <2`が必要です。プロファイルごとのBoard ServiceはホストのNode.js/Bunランタイム上で動作し、Piのようなパッケージ化されたBunホストは内蔵Bun（`BUN_BE_BUN=1`）を使うため、共有BoardのためにNode.jsやBunを別途インストールする必要はありません。

## サポートマトリクス

| ホストまたは役割                           | パッケージ                 | インストール                                          | Skills                               | バックグラウンド実行と復旧                                                                                                              | 管理サーフェス                                                                    |
| :----------------------------------------- | :------------------------- | :---------------------------------------------------- | :----------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------- |
| **OpenCode 1.xおよびOpenCode 2.x**         | `@omagents/omagents`       | `npx @omagents/omagents`                              | **31**：OmAgents 16 + Superpowers 15 | V1は`task(background: true)`、V2は常にバックグラウンドで実行されるネイティブ`subagent(...)`を使用。永続Core Job Board、完了配信、復旧。 | `/ps`、`parallel_status`、`cancel_task`、親コンテキストへの結果、OpenCode TUI状態 |
| **Codex**                                  | `@omagents/omagents-codex` | `npx @omagents/omagents-codex`                        | **31**：OmAgents 16 + Superpowers 15 | Codexネイティブsubagents。OpenCode並列エンジンとDSH Web Job Boardはインストールされません。                                             | Codexネイティブインターフェースとskills                                           |
| **DeepSeek Harness (DSH)**                 | `@omagents/omagents-dsh`   | `dsh plugin --profile web add @omagents/omagents-dsh` | **31**：OmAgents 16 + Superpowers 15 | ネイティブ非同期`subagent`ライフサイクル、永続`job-board.json`、キャンセル、復旧、`/ps`、`parallel_status`、`cancel_task`               | 認可されたRemote `watchJobs`ストリームとネイティブReact Web Job Board             |
| **Pi**                                     | `@omagents/omagents-pi`    | `npx @omagents/omagents-pi`                           | **31**：OmAgents 16 + Superpowers 15 | 共有Core Job Boardを使う実際のバックグラウンド`pi`子session。`job-board.json`に永続化し、キャンセルと再起動復旧に対応                   | `/ps`、`parallel_status`、`cancel_task`、親コンテキストへの結果                   |
| **共有ライブラリ（ホストpluginではない）** | `@omagents/core`           | 自動依存関係。ユーザーによる個別インストール不要      | 共有skill定義とSuperpowersアセット   | ホスト非依存の実行状態、永続化、MCP解決、researchアセット、Python環境                                                                   | スタンドアロンUIなし                                                              |

各ホストパッケージは、揃ったバージョンのCoreだけに依存し、他のホストパッケージには依存しません。

**OpenCode 1.xは凍結されています。** 上流は公開を停止し（最終リリース`v1.19.6`、2026-11-17）、そのインストーラーはV1プラグインを読み込めないOpenCode 2へのアップグレードを案内します。OmAgentsは1.x利用者が動作し続けるために二重エントリーポイントを維持するだけで、V1専用機能は追加せず、**2027-05-01**以降の最初のリリースでこのサポートを削除します。

## アップデート

OmAgentsのOpenCodeプラグインはOpenCodeのプラグイン更新ルールに従います。

- インストーラーはプラグインを裸のパッケージ名（`@omagents/omagents`）として記録します。裸の名前はOpenCodeがインストールしたバージョンのままとなり、自動更新されません。`npx @omagents/omagents`を再実行しても設定（`websearch`のデフォルトを含む）が更新されるだけで、インストール済みプラグイン本体は更新されません。
- いつでも手動で更新を確認・インストールできます：

  ```bash
  opencode plugin check                      # 利用可能な更新を報告
  opencode plugin update @omagents/omagents  # 最新の公開バージョンをインストール
  ```

- 自動更新（起動時と24時間ごとにチェック、その場でリロード、新しいバージョンのロードに失敗した場合は以前のバージョンを実行し続ける）を有効にするには、`opencode.json`でバージョンを追跡します：

  ```json
  { "plugins": ["@omagents/omagents@latest"] }
  ```

  `@omagents/omagents@^0.17`のようなバージョン範囲は範囲内のみ移動します。エントリを編集した後はOpenCodeを再起動してください。

- Codex、DSH、Piはそれぞれのインストーラーをもう一度実行して更新します：`npx @omagents/omagents-codex`はコピーされたSearch Proxyとprovider/資格情報スナップショットを更新し、`dsh plugin --profile web add @omagents/omagents-dsh`はDSHバンドル行を更新し、`npx @omagents/omagents-pi`は`~/.pi/agent/settings.json`のPiパッケージエントリを更新します。

## プロンプトキャッシュ互換性

キャッシュはホストのAIレイヤーとモデルルートが担当し、OmAgentsは自身のターンごとの内容の位置だけを制御します。この表はその配置を記録するもので、実測の削減量を示すものではありません。

| ホスト       | トークンキャッシュ最適化 | ターンごとのOmAgents内容                              | 配置                                                         |
| :----------- | :----------------------- | :---------------------------------------------------- | :----------------------------------------------------------- |
| **OpenCode** | ✅                       | Job Boardのtext part                                  | 最後のuserメッセージの先頭。以前の履歴はバイト単位で不変     |
| **DSH**      | ✅                       | runtime-contextスナップショット（固定ノート + Board） | 独立した末尾のuserメッセージ。内容が変わったときだけコミット |
| **Pi**       | ✅                       | Job Boardノート                                       | 最後のuserターン内、またはtool結果の後に追加                 |
| **Codex**    | —                        | なし                                                  | インストール時に生成される静的なskillsとMCP設定              |

✅ は、OmAgentsのターンごとの内容がキャッシュ済みの履歴プレフィックスを無効化しないことを示します。キャッシュヒット率、トークン削減、コスト削減を保証するものではありません。

## オンデマンド読み込み

OpenCode、DSH、Piは、コンパクトなガイド付きルーティングと現在のBoard/状態ガイダンスを保ちながら、大規模なカタログを常駐プロンプトに含めません。Codexにはインストール時に静的なskillsとMCP設定を生成するため、リクエストごとのOmAgentsルーティング契約やJob Boardはありません。

- **Skills：**すべてのホストが同じ31個のskillsを受け取ります。DSHはネイティブskill providerを、Piは`resources_discover`を通じてネイティブの遅延カタログを登録します。どちらもまず各skillの名前、説明、絶対パスを提示し、モデルが選択したときだけレンダリング済みの`SKILL.md`本文を読み込みます。`using-superpowers`のワークフロー全体は常駐しません。優先度の高いユーザーレベルのskillディレクトリ、または信頼済みプロジェクトのプロジェクトレベルディレクトリが同名のskillを既に提供している場合、PiはOmAgentsのコピーをmaterializeせず、そのskillを衝突警告なしで保持します。
- **MCPツール：**組み込みserverは各ホストのネイティブMCPサポートを通じて登録されます。DSHは大規模なカタログ（`agentmemory`、`github`）を`on-demand`として扱うため、`mcp__<server>__load_tools`が呼ばれるまでそのschemaはどのagentのツールリストにも含まれません。小規模でresearchに重要なserverはeagerのままです。Piは同じカタログを`mcp__<server>__<tool>`として公開し、server単位の`exposure`（大規模な2つのカタログは`deferred`、それ以外は`direct`）を宣言します。
- **Python：**自動で入るのは`jinja2`だけですが、provisionのタイミングはホストごとに異なります。OpenCode V2ではplugin setup時に永続baseのprovisionをノンブロッキングで開始し、V1では`session.created`でprovisionを実行し、DSHは選択されたskill本文がbase interpreterを参照するまで待ち、Piは`session_start`で最初のsessionをブロックせずに開始します。Codexは生成されたSessionStart provisioning hookを使用します。project overlayはprojectが必要としたときだけ作成されます。
- **ルーティング契約：**OpenCode、DSH、PiはproviderリクエストごとにコンパクトなSuperpowersとOmAgentsの契約を注入します。完全なskill本文を埋め込まず、必須のワークフローも課さずに、適切なツールとskillへのガイド付きルーティングを提供します。ネイティブツールの直接使用がデフォルトです。Piで上流のSuperpowersと共存する場合、OmAgentsは安定した上流マーカーを保持して上流を譲らせ、上流が先に実行された場合はレガシーな完全bootstrapを削除してからコンパクトな契約を挿入します。マーカーだけでOmAgentsをスキップするのではなく、重複するガイダンスを置き換えて統一します。
- **並行委譲：**Coreポリシーは、ファイルごとに機械的に分割するのではなく、有用で準備の整った独立した問題領域を見極め、冗長な偵察を避け、同形の小さな編集をまとめ、完全なowner briefとリスクに基づく検証を要求します。Piの子タスクは呼び出し側のモデルと思考レベルを継承し、follow-upは以前の結果と正確なフィードバックを持つ新しいone-shot子タスクで行い、依存関係または統合のバリアでjoinします。
- **Pi Job Board：**`subagent`は実際の`pi`子プロセスを起動し、Job Board IDを即座に返します。終端結果は一度だけ`injected`として注入されます。Piにはacknowledgement境界がないため、OmAgentsが`acknowledged`を主張することはありません。

## 言語に中立なスキルルーティング

31個すべてのskillが各ホストで同じ言語に中立な能力境界を共有し、locale suffix付きのskill文書や言語別カタログ variantは存在しません。Coreはdiscoveryとrenderingの前に1つのeffective-description overlayを適用し、上流のSuperpowers本文とresourceを保持します。contributorは`node_modules/superpowers`を決して編集しません。各effective descriptionは宣言済みの`Use`/`Trigger`文法に一致し、最大320 JavaScript UTF-16 code unitsでなければなりません。

[ルーティングと証拠のガイド](docs/skill-routing.md)では、構造的なOffice編集（`officecli`）と明示的なPythonワークフローまたは未対応の評価（`agents-python-tools`）、読み取り専用auditとrefactoring/deletion/cleanup、要件探索とplanning/execution、review依頼と受領済みfeedback、release gateとcompletion check、コードdebuggingとSuperpowers session diagnosisを区別します。

静的corpus検証は宣言を確認するもので、モデル動作の証拠ではありません。live observationにはfresh session、実際のskill-load event、active path/hashの証拠が必要です。元の事象は再現されなかったため、因果的なルーティング改善は主張しません。Piのshadow warningはCoreコピーがinactiveであることを示すだけで、優先されたuserコピーがmissingまたはstaleという意味ではなく、user skillの変更を許可するものでもありません。

## 主な機能

| 機能                        | 内容                                                                                                                                   |
| :-------------------------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| **Loop Engineering**        | 反復skills向けの永続タスクキュー、retry、検証、再開可能な状態                                                                          |
| **Superpowers**             | Brainstorming、TDD、体系的debugging、plan、code review、worktree、検証                                                                 |
| **Deep Research**           | 厳密な予算の`auto`/`quick`/`standard`/`deep`モード、leaseによる安全な再開、ソース裏付けのある証拠、決定論的audit、Jinja2レポート       |
| **Parallel Execution**      | OpenCode、DSH、Piで共有Core実行モデルを使うホストネイティブbackground agents                                                           |
| **Durable Job Board**       | profileごとに単一writer、スコープ付き`read_artifact`アクセス、typed result同一性、明示的なrecovery/unsupported状態                     |
| **DSH Web Job Board**       | ネイティブReactのフィルター、詳細、通知状態、確認付きキャンセル、再接続、health表示                                                    |
| **Pi Background Subagents** | 実際の`pi`子プロセス、即時のJob Board ID、キャンセル昇格、再起動照合                                                                   |
| **組み込みMCPs**            | agentmemory、codegraph、context7、websearch/keenable/youdotcom、github/grep_app                                                        |
| **Python Tooling**          | 永続agent baseとオンデマンドproject overlay。既存project `.venv`は変更しません                                                         |
| **文書・Webツール**         | MarkItDown変換、OfficeCLI文書、Playwright scraping                                                                                     |
| **Code Intelligence**       | 共有のネイティブ`lsp`ツール（Codexは`mcp__lsp__lsp`）、プレビュー優先編集、MCP経由のcodegraph、grepフォールバック付きAST検索・書き換え |
| **HyperplanとRefactor**     | 0-3人の有用な独立reviewerを選ぶリスク適応型plan reviewと、証拠に基づく挙動保持refactoring                                              |

## Python環境

永続agent baseで自動provisionされるのは`jinja2`だけです。MarkItDownやPlaywrightなどのオプションPythonツールは、対応するskillが必要とするときに**オンデマンドでインストール**され、自動セットアップには含まれません。project依存関係はオンデマンドoverlayを使用し、既存project `.venv`を変更する必要はありません。

環境の選択、クロスプラットフォームパス、CLI手順は`agents-python-tools` skillを参照してください。このリポジトリのprojectコマンドは`packages/core/hooks/project-venv.js`に実装されています。baseとproject環境のどちらも自動削除されません。

base環境はバージョン管理ツールのラッパーではなく具体的なinterpreterから作成されるため、nix/Homebrewの更新で既存環境が別のPythonを指すことはありません。すでにずれている場合は、次にPythonを使うリクエストが`pyvenv.cfg`に基づいてinterpreterのリンクをその場で修復します。修復できない場合は`No module named pip`だけで終わらせず、正確な再作成コマンドを返します。`omagents-pi-doctor`も同じずれを報告します。Piは起動時にも何も出力しません。縮退状態（メモリ上のJob Board、skillやMCPの失敗、Pythonのprovisioning失敗）は`omagents`フッターのチップと`/ps`にだけ現れ、TUIの上に行が表示されることはありません。

## Loop EngineeringとDeep Research

小さく境界の明確なタスクは直接実行します。Deep Researchはrun別queueを使用し、コード保守の変更モードでは、検証済みplanが本当に大規模なcampaignに対して`plan.campaign.required`を設定した場合だけ永続batchを作成します。queue状態は`.omagents/loops/<skill>/tasks.json`に保存され、context clear後も再開できます。`init`は新しいqueueだけを作成し、既存queueの上書きを拒否します。`ensure --plan`は正確なplanバイトに再開を結び付け、既存の結果をリセットしません。`maxAttempts`を使い切ると、ユーザーによるレビューと上限引き上げまで新規選択を停止します。`maxTasks`は後から追加する行だけを制限し、どちらの制限でも完了済みの証拠は保持されます。`next`は行を読むだけでclaimしないため、信頼される変更batchはproject rootごとに直列実行します。

構造化された失敗は`transient`、`permanent`、`interrupted`、`cancelled`を区別します。新しい仮説または証拠のあるtransientだけが再queueされ、同じ失敗keyの繰り返しは進展のないretryを早期に止めます。レガシーな文字列失敗も合計3回の失敗でblockedになります。`complete --evidence`は正確なplan identity、一致するresult bytes、同じ操作で検証された証拠を要求します。`status --json`は`noPending`、`allRowsCompleted`、`allRowsVerified`を区別します。空のqueue、blocked行、または`next = null`は成功ではなく、成功した証拠campaignには`allRowsVerified: true`が必要です。共有コード保守ツールは型付きfindingsを検証し、正確なargvで宣言済みのチェックを実行してログとハッシュを保持し、失敗をfail-closedで扱います。lintだけの証拠は、挙動が保持されたことの証明にはなりません。

Deep Researchでは、`--workspace <dir>`を公開成果物だけに使用します。plan、raw findings、checkpoint、派生artifact、provenance、run別queueは`.omagents/deep-research/<run-id>/`に保存されます。これらの内部状態を含むworkspaceでは新規runが拒否されます。legacy workspaceは自動移行せず、そのまま読み取り・再開できます。Jinja2テンプレートは`packages/core/skills/deep-research/templates/`にあり、ルートレベルの`templates/`ディレクトリはありません。

### 適応型Researchモードと証拠

`--mode auto`は、明示的な`quick`/`brief`/`simple`/`fact[-\s]?check`リクエストに`quick`を、明示的な`deep dive`/`exhaustive`/`comprehensive`/`multi[-\s]round`/`full research`リクエストに`deep`を選択し、それ以外では`standard`を使用します。明示的に指定したモードが常に優先されます。すべてのモードに、検証される厳密な予算があります。

| 予算                             | `quick` | `standard` |  `deep` |
| :------------------------------- | ------: | ---------: | ------: |
| Items / 初期tasks                |   1 / 1 |      6 / 6 | 24 / 24 |
| taskごとのsources                |       2 |          4 |       8 |
| 同時children                     |       1 |          3 |       6 |
| taskごとのsearch / fetch呼び出し |   3 / 2 |      8 / 6 | 16 / 12 |
| 証拠assignmentごとの秒数         |     300 |      1,800 |   7,200 |
| デフォルトのgap rounds           |       0 |          1 |       3 |

Landscape discoveryと現在年の検索ガイダンスは、クエリがdiscoveryまたは最新性を必要とする場合だけ実行されます。quickが自動的にdiscoveryを開始することはありません。`--discover`はdiscoveryを強制し、`--skip-pre-research`は抑制します。安定した歴史的・設計上の質問に自動的な年フィルターは追加されません。

Dispatch leaseはtask、attempt、dispatch、ネイティブjobの同一性を保持するため、再開時には既存のleaseを返し、重複した作業を再dispatchしません。再queueを明示的に許可されるのは、権威ある`failed`、`interrupted`、`cancelled`の結果を実際に観測した場合だけで、新しいdispatch IDとインクリメントされたattemptを使用します。`completed`と`no_evidence`は失敗した作業として再queueできません。

Taskを完了できるのは、ソースに裏付けられた使用可能な証拠がある場合、またはattempted queries、理由、予算内で検証されたsearch/fetch/elapsed `usage`を含む明示的な`no_evidence`結果がある場合だけです。決定論的auditが合成前に証拠を検査し、最終検証が合成後にcitations、必須sections、chart blocks、checkpoint/runの同一性を確認します。意味上の競合、ソースの独立性、追加のgapは、文字列比較ではなく親モデルが判断します。

### 信頼済みResearchのdispatch

Piは信頼済みresearch経路をネイティブツールとしても公開します。`research_create_run`は現在のproject root内で正確なrun同一性を登録し、`research_seal_run`は正規planバイトをsealし、`research_dispatch`はキー付きbackground childで1つの不変actionを開始し、`research_status`は作業を開始せずに登録とattempt状態を読み取ります。completion exportは信頼済み取り込みの前にfindingsと証拠を再検証し、決定論的なartifact同一性でtyped resultを記録します。同じdispatchの再実行は元のattemptを再利用し、権威ある終端結果だけが新しいgenerationを開きます。OpenCodeとDSHは`research_dispatch`を明示的な`unsupported`能力としてのみ公開します。モデルが呼び出すsubagentサーフェスではdurableな起動前バリアを証明できないためで、上記の通常のdeep-researchフローは変わりません。

信頼済み登録読み取りは、証拠とseal済みplanバイトをdescriptor相対の祖先読み取りで固定する必要があるためLinux限定です。JavaScriptリーダーはLinuxの`/proc/self/fd`を必要とし、Pythonの登録読み取りは祖先固定ができない場合（Windowsを含む）にフェイルクローズします。したがってmacOSとWindowsでは信頼済み登録パスが`unsupported`を返します。登録/statusは既存状態を報告できますが、固定読み取りを必要とするcompletion取り込みは利用できません。従来の非登録deep-researchは単一FDフォールバックを維持し、変更されません。

### Boardの所有権とスコープ付き結果

永続profile Boardのownerは常に1つで、Core tenureディレクトリとして取得します。tenureを取得したruntimeが永続ライターです。profileごとのBoard Serviceがそのtenureを保持し、OpenCode・DSH・Piの唯一の永続ライターであるため、同じprofile上のすべてのホストプロセスがリビジョン付きRPCミラーを通じて同じ永続Boardを読み書きします。DSHはプロセス内のprofileパスごとに参照カウント付きsingletonを1つ使うため、2番目のloaderは競合せず同じBoardに参加します。serviceが起動できない、またはprofileを所有できない場合、OpenCodeとDSHはfail closedで動作します。永続的に見えるホストローカルBoardを作らず、永続化healthで劣化を報告し、BoardとRemoteの操作を利用不可にします。Piは自身のunkeyed child用にインスタンスローカルの非永続Boardだけを保持し、有界のinline結果を返します。共有Boardへの書き込み、共有artifactの書き込みやGC、keyed/research作業の開始は行いません。クラッシュ、ownerファイルが読めない場合、所有権が不明な場合は、永続状態は読み取り専用の`recovery_required`になります。このrolloutには自動のstale lock/tenure回復はありません。回復には、すべての可能性のあるwriterが停止したことをoperatorが確認したメンテナンスウィンドウでtenureを明示的にクリアする必要があります。すべてのホストが停止している状態で、ホストのdoctorの`--repair --yes`（Coreの`recoverBoardServiceProfile()`）がBoard Serviceのクラッシュ証跡をアーカイブしてstale tenureをクリアし、稼働中のserviceがprofileを保持している場合は`ERR_BOARD_SERVICE_RECOVERY_BUSY`を返します。serviceがまずPiの従来`job-board.lock`を取得し、次に同じ`profile-tenure`ディレクトリを取得して両方を逆順に解放します。従来lockだけを削除してもtenure失敗後の永続性は回復しません。混在バージョンの同時writerはどのホストでもサポートされません。

結果は不透明IDでartifactを参照でき、OpenCode・DSH・Piでは`read_artifact`で読み取ります。offsetはバイト単位で、1回の呼び出しは最大64 KiB、呼び出しごとにjob scopeを再確認し、存在しないIDとscope外のIDは同じnot-foundを返します。typed resultはcontent hashで識別されるため、同じsummaryで異なるpayloadは再配信され、従来のsummaryが上書きすることはありません。終端状態はプロセスツリーの回収を証明しません。Piは直接leaderの証拠を記録し、descendantの状態は`unknown`のままです。

### コードインテリジェンス（LSP）

すべてのホストが同じCore LSPエンジンを共有します。OpenCode・DSH・Piではネイティブの`lsp`ツール、Codexでは`mcp__lsp__lsp`です。`diagnostics`、`definition`、`type_definition`、`implementation`、`references`、`hover`、`symbols`、`status`、`capabilities`、`reload`に加え、プレビュー優先の編集アクション`format`、`rename`、`rename_file`、`code_actions`と、永続トランザクションの`recovery`検査を提供します。リクエストがprincipal・root・grantを運ぶことはなく、権限は常にホストのセッションに由来します。

サーバーは`~/.omagents/lsp.json`（ユーザー）または`<project>/.omagents/lsp.json`（信頼済みプロジェクトのみ、承認済みコマンドが必要）で設定します。検証済みのTypeScript 6.0.x／7.1.xレイアウトは自動検出されます。言語サーバー自体は常にユーザーが導入するもので自動ダウンロードは行わず、サーバーが解決できないワークスペースにはツールもプロセスも存在しません。読み取りはワークスペース内に限定され、結果確定時に再ハッシュされるため、古い結果は捏造されず報告されます。

書き込みアクションは必ずapply token付きのプレビューを返します。実際の適用には、そのプレビューに厳密に束縛されたホスト発行のgrantと、ホストが証明できる安全な変更能力の両方が必要です。どちらかが欠ける場合、apply・rollback・recoveryはワークスペースに触れず`unsupported`を返し、パスベースのフォールバックは存在しません。

登録、`status`、`capabilities`はサーバーが解決できる場所で利用できます。ワークスペース文書を読み取りまたは再ハッシュする必要があるアクション——ナビゲーション、hover、symbols、診断検証、reload同期、すべての編集プレビューまたは適用——はdescriptor相対のsecure readを必要とし、JavaScriptエンジンはLinux（`/proc/self/fd`）でのみ提供します。macOSとWindowsではこれらのアクションはパスチェックにフォールバックせず`unsupported`を返します。編集の適用にはさらにLinux限定のsecure mutationプリミティブと帯域外grantが必要です。Codexはプラグインキャッシュへコピーされたstdio MCPサーバー経由で同じエンジンに接続し、「1つのstdio接続がちょうど1つのセッションに対応する」こととセッションロール・正規化されたワークスペースルートをホストが明示的に証明した場合にのみツールを公開します。既定のインストーラーはその証拠を提供しないため、ホストが提供するまでCodexはフェイルクローズドのままです。

## SkillsとMCP Servers

16個のOmAgents skillsは次のとおりです。

`deep-research`、`privilege-escalation`、`agents-python-tools`、`markitdown-converter`、`officecli`、`playwright-web-scraping`、`init-deep`、`remove-ai-slops`、`remove-deadcode`、`github-triage`、`tech-debt-audit`、`ast-grep`、`work-with-pr`、`pre-publish-review`、`hyperplan`、`refactor`。

診断には決定論的なスタンドアロンdoctor/health CLIを使用します。OpenCodeでは`omagents-doctor`、Codexでは`omagents-codex-doctor`、DSHでは`omagents-dsh-doctor`、Piでは`omagents-pi-doctor`です。デフォルトは読み取り専用かつオフラインで、`--json`は構造化されたhealth情報を出力し、DSHでは`--runtime-health <path>`でエクスポート済みネイティブhealthも読み込めます。各レポートの`health`マップは`ready`/`degraded`/`unknown`を使用し、診断は有界な`code`/`reason`/`remediation`だけを持ちます。未証明のcapabilityは`unknown`のままで、health/doctorテキストから物理パス・URI・認証情報の値は除去されます。Piは`parallel_status`で同じマップを公開し、DSHでも`parallel_status`と`/ps`で確認できます。モデル呼び出し可能な診断skillは不要です。ネイティブのbackground実行、`/ps`、`parallel_status`、`cancel_task`、共有の`lsp`ツール、MCP経由のcodegraphは、専用のルーティングskillがなくても直接利用できます。

Superpowersはさらに15個のプロセスskillsを提供します。Coreは`opencode-v1`、`opencode-v2`、`codex`、`dsh`、`pi`向けに共有skillsをレンダリングし、制御フローが異なる場合は完全なホスト別overrideを使用します。Superpowers skillsでは、`docs/superpowers`をルートとするドキュメントパスをすべて`docs`をルートとするパスにレンダリングし、後続のディレクトリ（例：`docs/specs/`や`docs/plans/`）を保持します。レンダリングされたすべてのSuperpowers skillにはドキュメントパスに関する注意書きも付きます。フラット化以前の移行対象外ディレクトリツリーは読み取り専用の履歴として扱われ、新しいドキュメントは必ずフラット化後の`docs/`パスに保存されます。既存のドキュメントが自動的に移行・移動・削除されることはありません。OpenCode V2、DSH、Piは、いずれも`background`引数を付けないネイティブ`subagent`セマンティクスを使用します。

<!-- prettier-ignore -->
| MCP                   | 種類                                          | 動作                                                                                                           |
| :-------------------- | :-------------------------------------------- | :------------------------------------------------------------------------------------------------------------- |
| `agentmemory`         | ローカル                                      | Session memoryとaudit                                                                                          |
| `codegraph`           | ローカル                                      | コードベースsymbol graphと探索                                                                                 |
| `context7`            | ローカル                                      | `@upstash/context7-mcp`によるドキュメント検索                                                                  |
| `websearch`           | `auto`ではローカル、明示的な`exa`ではリモート | 自動`Exa → Keenable → You.com` Proxy、または匿名/`EXA_API_KEY`認証の直接ホスト型Exa MCP                        |
| `keenable` | リモート                                      | `keenable` provider選択時はキー付きプライベートMCPまたはキー不要の公開エンドポイントを利用                     |
| `youdotcom`           | リモート                                      | `youcom` provider選択時はキー付き`https://api.you.com/mcp`またはキー不要の`https://api.you.com/mcp/free`を利用 |
| `github` / `grep_app` | リモート                                      | tokenがある場合はGitHub Copilot MCP、ない場合は`mcp.grep.app`で公開コード検索                                  |

ユーザー定義のMCP設定は組み込み登録より優先されます。

## 検索ProviderとオプションのAPI Keys

```bash
export OMAGENTS_SEARCH_PROVIDER="auto"  # デフォルト。単一providerへの直接接続には "exa"、"keenable"、または "youcom"
export EXA_API_KEY="your-exa-key"
export KEENABLE_API_KEY="your-keenable-key"  # オプション
export YDC_API_KEY="your-youcom-key"  # オプション
export CONTEXT7_API_KEY="your-context7-key"
export GITHUB_TOKEN="your-github-token"
```

- **`OMAGENTS_SEARCH_PROVIDER`**：`auto`、`exa`、`keenable`、`youcom`をサポートし、`auto`は未設定または空の場合のデフォルトです。認証情報がproviderを切り替えることはなく、未対応の値は明示的なエラーになります。
- **`EXA_API_KEY`**：ホスト型Exaを`x-api-key`で認証します。未設定でも同じエンドポイントを匿名で利用できます。これは自動Proxyと明示的な直接Exa登録の両方に適用されます。
- **`KEENABLE_API_KEY`**：自動フォールバックと明示的な`keenable`の両方でオプションです。キーがある場合は`X-API-Key`で`https://api.keenable.ai/mcp`を使用し、ない場合はキー不要の`https://api.keenable.ai/mcp-public`を使用します。公開層はIPごとに1時間あたり1,000リクエスト、1秒あたり10リクエストに制限され、検索クエリまたは取得URLとprompt、IP、User-Agent、`X-Keenable-Title`が記録されます。Codexでは、設定したキーはExaと同様に`.mcp.json`に書き込まれます。
- **`YDC_API_KEY`**：自動フォールバックと明示的な`youcom`の両方でオプションで、直接登録名は`youdotcom`です。キーがある場合は`Authorization: Bearer <YDC_API_KEY>`で`https://api.you.com/mcp`を使用し、ない場合はAuthorizationヘッダーやOAuthフローなしでキー不要の`https://api.you.com/mcp/free`を使用します。公式の[You.com MCPドキュメント](https://you.com/docs/agents/mcp-server#choose-your-setup)では、キー不要エンドポイントの上限は1日100クエリとされています。キー不要とはアカウント認証情報が不要という意味であり、ネットワークトラフィックの匿名性やproviderによるログ記録の不存在を意味しません。
- **`CONTEXT7_API_KEY`**：ローカル`@upstash/context7-mcp` serverのレート制限を緩和するオプションの認証情報です。
- **`GITHUB_TOKEN`**：GitHub Copilot MCPを有効にします。未設定の場合、OmAgentsは`mcp.grep.app`で公開コードを検索します。

`auto`では、1つのローカル`websearch` Search MCP Proxyが初期には**Exa → Keenable → You.com**の順で動作します。最初にExaを呼び出し、フォールバック対象のExa失敗後にのみKeenableを最大1回試行し、その後フォールバック対象のKeenable失敗時にのみYou.comを最大1回試行します。フォールバック対象のExa失敗が発生すると、同じProxyプロセスでは、その後のすべての呼び出し（そのプロセスを共有する他のsessionからの呼び出しを含む）で**Keenable → You.com → Exa**の順を使用します。Proxyを再作成すると（通常はホストserviceの再起動）、初期順序に戻ります。この状態はメモリ内だけに保持され、クールダウンはありません。成功した空の結果、認証または権限の失敗、無効なパラメータ、明示的な再試行不可の失敗、呼び出し元のキャンセルでは、フォールバックも順序変更も行いません。各providerの試行は呼び出しごとに最大1回で、バックエンド試行ごとに30秒の上限には遅延初期化とツール呼び出しが含まれます。3回すべてを試行する呼び出しでは約90秒のバックエンド上限となり、わずかなローカル処理時間は含みません。

Proxyは汎用の`search`と`fetch`を公開し、`fetch`は厳密に1つの`http`または`https` URLを受け付けます。OpenCode 1.xでは`websearch_search`と`websearch_fetch`、OpenCode 2.xではMCPツールがCode Mode経由で`tools.<server>.<tool>`の形で公開されるため`tools.websearch.search`と`tools.websearch.fetch`となり、CodexとDSHでは`mcp__websearch__search`と`mcp__websearch__fetch`という名前になります。明示的な`exa`、`keenable`、`youcom`は、直接登録とproviderネイティブのツール名を保持します。You.comの直接登録では`youdotcom`と`you-search`/`you-extract`を使用します（OpenCode 2.xのCode Modeでは`tools.youdotcom.you-search`と`tools.youdotcom.you-extract`になります）。

You.comの試行では、汎用searchが`you-search`にマッピングされ、`query`を変更せずに転送し、`maxResults`を`count`にマッピングします（デフォルト10、範囲1～50）。汎用fetchは、キー付きとキー不要に共通するサブセットを使い、`you-extract`には`url`のみを渡します。You.comには`objective`と`maxCharacters`に直接相当するものがないため、Proxyはその試行でのみこれらを省略し、ローカルでクエリを書き換えたり応答を切り詰めたりしません。ExaとKeenableの成功メタデータは変更されません。2回のフォールバック対象の失敗後にYou.comが成功した場合、`provider: "youcom"`を報告し、最初の失敗を示す`fallback`を保持したまま、順序付き`fallbacks`メタデータと、以前のフォールバック対象の失敗ごとの可読な`Fallback`行を追加します。

**OpenCode内蔵websearch：**OpenCode 2.xには、Proxyのルーティング済みツール（OpenCode 1.xでは`websearch_search`や`websearch_fetch`、OpenCode 2.xでは`tools.websearch.search`や`tools.websearch.fetch`）と名前が近い独自の`websearch`ツールも同梱されており、エージェントが誤って選択する可能性があり、内蔵ツールにはOmAgentsのフォールバック保証がありません。そこでインストーラーは、解決された`opencode.json`に`websearch`キーが存在しない場合、`"websearch": false`を書き込んで内蔵ツールを取り除き、Proxyのルーティング済みツールを唯一のwebsearchにします。明示的に設定された`websearch`値は決して上書きされません。`--keep-websearch`を渡すとこのデフォルトをスキップでき、キーを削除（または自分で戻す）して再起動すると内蔵ツールが復元されます。OpenCode 1.xには内蔵websearchツールがないため、この設定は1.xでは何もしません。OpenCodeの`webfetch`には影響しません。

**プライバシーとオプトアウト：**自動フォールバックでは、同じ検索クエリまたはオプションの`objective`がExa、Keenable、You.comに開示される可能性があります。特にフォールバック対象のExa失敗では、同じ検索クエリをKeenableに送信する場合があり、Keenableキーが未設定の場合は公開層のログ記録も適用されます。その後のフォールバック対象のKeenable失敗では、クエリがYou.comに送信される場合があります。You.comは`objective`をネイティブ引数として受け取りませんが、前のproviderが受け取っている場合があります。直接のExa動作を維持して自動フォールバックを防ぐには、明示的に`exa`を選択してください。明示的な`keenable`と`youcom`も単一providerへのオプトアウトです。このフォールバック保証は内蔵Proxy経由の呼び出しだけに適用されます。ホストネイティブのWebツールは対象外です（プラグインが実行時に無効化することはできず、OpenCodeについてはインストーラーが上記のとおり内蔵`websearch`ツールをツールセットから取り除きます）。ユーザー定義の`websearch`または`youdotcom` MCPはユーザー所有のまま優先され、ラップされません。

**Codexの設定タイミング：** Codexはインストーラーの実行時にproviderと認証情報の設定を取り込みます。インストール前に環境変数を設定してください。providerまたはキー（`YDC_API_KEY`を含む）を変更した後は、`OMAGENTS_SEARCH_PROVIDER="keenable" npx @omagents/omagents-codex`のようにインストーラーを再実行し、同じ環境でCodexを再起動してください。再インストールではコピーされたProxyが更新され、古いproviderエントリと認証情報が置き換えられます。

Codexでは、Bearer環境変数の間接参照はMCP serverの所有者ごとに決まり、`github`は`bearer_token_env_var = "GITHUB_TOKEN"`、直接の`youdotcom`は`bearer_token_env_var = "YDC_API_KEY"`を使用するため、Bearerシークレットはシリアライズされません。自動ローカルProxyでは、設定された`YDC_API_KEY`は`.mcp.json`内のstdio `env`値のままです。Codex pluginの`.mcp.json`契約には、Exaの`x-api-key`、Keenableの`X-API-Key`、Context7のstdio `env`に相当する間接参照がないため、設定されたExa、Keenable、Context7の値はこのファイルに書き込まれます。POSIXモードを尊重するプラットフォームでは、インストーラーは非公開ディレクトリを`0700`で作成し、`.mcp.json`を`0600`で書き込み・再書き込みします。

## OpenCode V2 Job Boardの配信

OpenCode V2では、ヒューリスティックなアイドル確認まで、`pending`および以前に`injected`だった結果をプライマリコンテキストで配信対象にし続けるため、未確認の結果は複数のプライマリコンテキストで繰り返されることがあります。真に遅れて到着したresult/errorの補完は、確認後でも通知を再開します。配信はベストエフォートであり、クラッシュなど配信結果が不確かな場合には重複が発生する可能性があります。確認はモデルが内容を理解したことや、exactly-once（厳密に1回）の配信を証明しません。`parallel_status`は保持されている全レコードの権威ある完全な読み取り手段であり、プロンプトのプレビューはその代替ではありません。

## DSH Job Boardの動作

DSHパッケージは、skillsだけのpluginではなく、完全なHostとWeb Clientをインストールします。Web Job Boardはrevision付きのRemote whole-set framesを消費し、再接続後は新しいbaselineから開始します。実行中jobのpollingは行いません。all/running/attention/finishedフィルター、結果・エラー詳細、通知状態、キャンセル確認、stale/permission/degraded表示、DSHテーマ統合を提供します。

キャンセル要求の受理は、終了の確認ではありません。ローカル中断は子agentの**現在のturn**だけを停止し、その**descendantsは個別にキャンセルしない限り実行を継続**します。**External one-shot**の実行は完全に停止し、**再開できません**。UIで詳細を表示しても、モデル通知がacknowledgeされることはありません。

再起動後、DSHは永続化されたjobsをホストの権威ある状態と照合します。**権威的に観測可能なアクティブな実行がない場合にのみ**、結果が見つからない、または読み取れないjobは`interrupted`になり、成功が偽装されることはありません。観測済みの**active external**実行は、**cold session-not-found**（コールド開始時のSession欠落）でもアクティブなまま維持され、中断と誤分類されません。Remoteアクセスは、アクティブなDSH profileと認可されたparent-session scopeによって制限されます。UI、キャンセル、復旧、認可、セキュリティ、トラブルシューティングについては、[DSHパッケージガイド](packages/dsh/README.md)と[Job Boardガイド](packages/dsh/docs/job-board.md)を参照してください。

## Pi Job Boardの動作

Piパッケージは`subagent`、`subagent_log`、`wait_for_jobs`、`parallel_status`、`cancel_task`、`/ps`を登録します。各`subagent`呼び出しは`OMAGENTS_PI_ROLE=subagent`で独立した`pi`子プロセスを起動して即座に返るため、1つのassistantメッセージから複数のlaneを開始できます。レコードは`<config-dir>/omagents/job-board.json`に永続化されます。configディレクトリは`PI_CODING_AGENT_DIR`または`~/.pi/agent`です。また、有界で認可された子トランスクリプトを読む`subagent_log`を登録し、失敗ジョブのBoard noteと`wait_for_jobs`に短い失敗トレースを追加し、TUIエディタ上部に非モーダルのライブ活動を表示します。`/ps <jobRef>`でジョブを固定し、`/ps history <jobRef>`でトランスクリプトのオーバーレイを開きます。トランスクリプトは有界な派生artifact（生のstdout/stderr artifactが引き続き正本）で、ライブ活動は起動プロセス内に限られ、完了した信頼済み研究ジョブはトランスクリプトをメモリにのみ保持します。

`wait_for_jobs`は現在のセッションのjobsを待機し、既定のタイムアウトは120000ミリ秒で、`settled`、`timeout`、`aborted`、`no-active`を返します。タイムアウトは子タスクの失敗ではありません。Boardの変化と15秒のheartbeatがpartial resultでツール行を更新しますが、それらは会話に入らず、結果本文は引き続きBoard noteで配信されます。待機を中止しても子プロセスはキャンセルされません。明示的なjoinに使うことも、TUIでターンを終了してwake-on-idleにワークフローの再開を任せることもできます。ネイティブの`agent_start`/`agent_settled`は、pending outcomesがあるアイドル状態のTUI親にだけ、重複しない軽量な`omagents-board-wakeup`を1件送ります。内容はエイリアスと状態だけで結果本文は含みません。busyまたは待機中の親は通常のBoard noteを使い、非TUIと起動時の照合では自動wakeしません。`sleep`ポーリングは常に禁止です。

実際の子プロセスの結果が完了を決定し、無活動だけでタスクが完了になることはありません。子プロセスが明示的な`OMAGENTS_PI_TASK_TIMEOUT_MS`の期限（既定は1時間、出力があると再計時、0以下で無効）の間、出力を出さない場合は`CHILD_TIMEOUT`の失敗として記録されます。期限で`SIGTERM`を送り、5秒後に`SIGKILL`を送ります。キャンセルは`SIGTERM`を送り、5秒後に`SIGKILL`へ昇格し、子プロセスが終了するまで`cancelling`のままです。受理だけでは`cancelled`になりません。profile BoardはprofileごとのBoard Serviceが所有します。serviceがまず従来の`omagents/job-board.lock`を取得し、次にCoreの`omagents/profile-tenure`ディレクトリを取得し、両方を逆順に解放します。従来lockは所有者が消えた場合に引き継がれることがありますが、それだけでは永続性は回復しません。残存または読み取れないCore tenureがある場合、すべてのwriterが停止した静止メンテナンスウィンドウをoperatorが確認してtenureを明示的にクリアするまで、Boardは読み取り専用の`recovery_required`のままです。すべてのPiセッションが停止している状態で、`omagents-pi-doctor --repair --yes`がその明示的なメンテナンス操作を実行します。`job-board.lock`だけを削除しても回復ではありません。2つ目の稼働中Piプロセスは同じserviceに接続して永続Boardを共有します。serviceが起動できない、またはprofileを所有できない場合、Piは自分のjobだけをインスタンスローカルの非永続Boardで扱います。親の再起動は未完了jobを`interrupted`に照合します。OmAgentsは古いプロセスへ再接続したり、成功を推測したりしません。Piにはacknowledgement境界がないため、終端結果は一度だけ注入され`injected`のままです。`parallel_status`が権威ある完全な読み取り手段です。

## Pi のセッションとファイル履歴

Pi は `OMAGENTS_PI_FILE_HISTORY=1` で会話とファイルの統合遷移をオプトインできます。管理対象の `/tree`、`/fork`、`/clone`、`/resume` は会話位置と Git ワークツリー状態を同時に復元し、`/new` は新しいベースラインを記録します。ファイルのみの復元、`/rewind`、モデルツールはありません。スナップショットはワークツリーごとのプライベートな bare Git リポジトリ `<config-dir>/omagents/file-history/<workspace-id>/snapshot.git` に保存され、バインディングは隠し Pi custom entry と fork 系譜に保持されます。ユーザーリポジトリの HEAD、index、refs、stash、object database は変更されません。ストアには平文の機密性あるローカルデータが含まれ、バックアップではありません。遷移は TUI 確認が必要で、ヘッドレス復元、空でないファイル復元を伴う要約、クロスワークツリー resume、サブモジュール、未バインドの旧位置では fail closed になります。人間専用の `omagents-pi-history` CLI は dry-run 既定の到達可能性 GC（`--apply --yes` は全 Pi プロセス停止の確認が必要）、明示的な `forget`、recovery の inspect/accept/rollback を提供します。保持されたセッションや fork から参照されるスナップショットは、古いだけでは削除されません。

## アーキテクチャ

```text
┌─────────────────────────────────────────────────┐
│ ユーザー選択レイヤー（非同梱）                   │
│ OpenSpec · gstack · custom workflows · none     │
├─────────────────────────────────────────────────┤
│ プロセスskillsレイヤー（同梱Superpowers）         │
├─────────────────────────────────────────────────┤
│ OmAgentsインフラと共有Core                       │
│ Skills · MCP · Job Board · research · Python    │
├─────────────────────────────────────────────────┤
│ OpenCode · Codex · DeepSeek Harness · Pi        │
└─────────────────────────────────────────────────┘
```

OmAgentsはインフラとガイド付きルーティングを提供し、開発方法論を強制しません。ネイティブツールの直接使用がデフォルトです。Superpowersは再利用可能なプロセスskillsを提供します。OpenSpecやgstackなどの方法論は、引き続きユーザーが個別に選択できます。

## 開発

このリポジトリは、`packages/core`、`packages/opencode`、`packages/codex`、`packages/dsh`、`packages/pi`を含む非公開npm-workspacesルートです。リポジトリの`.opencode/plugins/index.js`は開発専用のre-exportだけで、製品コードは各パッケージにあります。Deep Researchテンプレートは`packages/core/skills/deep-research/templates/`にあります。

```bash
# すべてのルート・workspaceテスト
npm test

# オフラインのライフサイクル評価（core、LSP navigation/recovery、またはall）
npm run test:eval -- --suite all

# DSHをビルドしてテスト
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh

# オフラインcache sealを検証してから、パック済みartifactとブラウザーフローを検証
npm run cache:seal:offline
npm run pack:all
npm run test:packed
npm run test:browser
```

ネットワークを使用できるのは明示的な準備コマンド`npm run cache:seed`と`npm run browser:install`だけです。`npm run test:packed`は既存のオフラインsealを必要とし、依存関係やfingerprintが欠けている場合は即座に失敗します。`npm run test:browser`は`OMAGENTS_PLAYWRIGHT_EXECUTABLE`または事前準備済みの固定Chromiumのみを受け付けます。

すべてのリリースで1つの揃ったバージョンを使用し、**5つのパッケージすべてをまとめてビルド、テスト、パック、公開**する必要があります。順序は次で固定です。

`@omagents/core → @omagents/omagents → @omagents/omagents-codex → @omagents/omagents-dsh → @omagents/omagents-pi`

すべてのホストがCoreに依存するため、Coreを最初に公開します。ホストを順次公開するのは、ログと失敗処理を決定的にするためだけで、ホスト間の依存関係はありません。検証要件と現在のプラットフォーム/ブラウザー確認範囲は[CONTRIBUTING.md](CONTRIBUTING.md)を参照してください。

## アンインストール

選択したホストのplugin管理機能を使って、対応するOmAgentsパッケージを削除または無効にしてください。DSHでは、パッケージルートを指す`@omagents/omagents-dsh` Loader行を無効にすると、HostとWeb Clientの両方が無効になります。Piでは`pi remove @omagents/omagents-pi`を実行するか、`~/.pi/agent/settings.json`からエントリを削除します。Coreはインストール済みホストの依存関係としてのみ残ります。Python環境は自動削除されません。

## ライセンス

MIT — [LICENSE](LICENSE)を参照してください。
