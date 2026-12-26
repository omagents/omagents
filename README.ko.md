# OmAgents

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-Plugin-blue)](https://opencode.ai)
[![npm version](https://img.shields.io/npm/v/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![npm downloads](https://img.shields.io/npm/dm/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![GitHub stars](https://img.shields.io/github/stars/omagents/omagents?style=social)](https://github.com/omagents/omagents/stargazers)

[English](README.md) | [简体中文](README.zh-cn.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

**의례는 줄이고, 능력은 더하다.**

OmAgents는 **OpenCode**, **Codex**, **DeepSeek Harness (DSH)**, **Pi**에 **31개 skills(OmAgents 16개 + Superpowers 15개)**, MCP 통합, 영구 백그라운드 작업, 적응형 Deep Research, Python 도구를 더합니다. 공유 Core 패키지가 상태와 호스트 독립 동작을 일관되게 유지합니다.

- **기본은 네이티브.** 호스트 도구, subagents, 인터페이스가 주도권을 유지하며 두 번째 agent loop, 두 번째 LLM router, 강제 방법론이 없습니다.
- **중요한 곳은 결정론적으로.** 코드가 상태, 예산, 리스, 검증을 담당하고 모델은 의미와 서술을 판단합니다.
- **프롬프트 부피 없이 역량 확장.** 간결한 가이드 라우팅과 Board/상태 컨텍스트만 상주시키고 전체 skills와 대규모 MCP schemas는 온디맨드로 로드합니다.

---

## 설치

사용하는 호스트에 맞는 패키지를 선택하세요. 설치 프로그램에는 호스트 위치 인자가 없습니다.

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

설치 후 호스트를 다시 시작하세요. `@omagents/core`는 의존성으로 자동 설치되므로 **plugin으로 별도 설치하지 마세요**. 현재 릴리스 후보는 다섯 패키지 모두 **0.27.0**로 정렬되어 있습니다.

Python 기반 skills를 사용하려면 PATH에서 Python 3.11+를 사용할 수 있어야 합니다. DSH에는 Node.js `^24.22.3 || >=26.13.1` 및 DSH `>=0.3.0-rc.4 <0.3.1-0`이 필요합니다. Pi에는 Pi `>=1.10.0 <2`가 필요합니다. 프로필별 Board Service는 호스트의 Node.js/Bun 런타임에서 실행되며, Pi처럼 패키징된 Bun 호스트는 내장 Bun(`BUN_BE_BUN=1`)을 사용하므로 공유 Board를 위해 Node.js나 Bun을 별도로 설치할 필요가 없습니다.

## 지원 매트릭스

| 호스트 또는 역할                        | 패키지                     | 설치                                                  | Skills                               | 백그라운드 실행 및 복구                                                                                                                 | 관리 화면                                                                        |
| :-------------------------------------- | :------------------------- | :---------------------------------------------------- | :----------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------- |
| **OpenCode 1.x 및 OpenCode 2.x**        | `@omagents/omagents`       | `npx @omagents/omagents`                              | **31**: OmAgents 16 + Superpowers 15 | V1은 `task(background: true)`, V2는 항상 백그라운드에서 실행되는 네이티브 `subagent(...)` 사용. 영구 Core Job Board, 완료 전달 및 복구. | `/ps`, `parallel_status`, `cancel_task`, 부모 컨텍스트 결과 및 OpenCode TUI 상태 |
| **Codex**                               | `@omagents/omagents-codex` | `npx @omagents/omagents-codex`                        | **31**: OmAgents 16 + Superpowers 15 | Codex 네이티브 subagents. OpenCode 병렬 엔진과 DSH Web Job Board는 설치되지 않습니다.                                                   | Codex 네이티브 인터페이스와 skills                                               |
| **DeepSeek Harness (DSH)**              | `@omagents/omagents-dsh`   | `dsh plugin --profile web add @omagents/omagents-dsh` | **31**: OmAgents 16 + Superpowers 15 | 네이티브 비동기 `subagent` 생명주기, 영구 `job-board.json`, 취소, 복구, `/ps`, `parallel_status`, `cancel_task`                         | 권한이 부여된 Remote `watchJobs` 스트림과 네이티브 React Web Job Board           |
| **Pi**                                  | `@omagents/omagents-pi`    | `npx @omagents/omagents-pi`                           | **31**: OmAgents 16 + Superpowers 15 | 공유 Core Job Board를 통한 실제 백그라운드 `pi` 자식 세션, `job-board.json`에 영구 저장, 취소 및 재시작 복구 지원                       | `/ps`, `parallel_status`, `cancel_task`, 부모 컨텍스트 결과                      |
| **공유 라이브러리(호스트 plugin 아님)** | `@omagents/core`           | 자동 의존성이며 사용자가 별도 설치하지 않음           | 공유 skill 정의와 Superpowers 자산   | 호스트 독립 실행 상태, 영속성, MCP 해석, research 자산 및 Python 환경                                                                   | 독립 UI 없음                                                                     |

모든 호스트 패키지는 동일 버전의 Core에만 의존하며 다른 호스트 패키지에는 의존하지 않습니다.

**OpenCode 1.x는 동결되었습니다.** 업스트림은 배포를 중단했고(마지막 릴리스 `v1.19.6`, 2026-11-17) 해당 설치 프로그램은 V1 플러그인을 로드할 수 없는 OpenCode 2로의 업그레이드를 안내합니다. OmAgents는 1.x 사용자가 계속 동작하도록 이중 엔트리포인트만 유지하며 V1 전용 기능은 추가하지 않고, **2027-05-01** 이후 첫 릴리스에서 이 지원을 제거합니다.

## 업데이트

OmAgents의 OpenCode 플러그인은 OpenCode의 플러그인 업데이트 규칙을 따릅니다.

- 설치 프로그램은 플러그인을 bare 패키지 이름(`@omagents/omagents`)으로 기록합니다. bare 이름은 OpenCode가 설치한 버전에 머무르며 자동 업데이트되지 않습니다. `npx @omagents/omagents`를 다시 실행해도 구성(`websearch` 기본값 포함)만 새로고침될 뿐 설치된 플러그인 본체는 업데이트되지 않습니다.
- 언제든지 수동으로 업데이트를 확인하고 설치할 수 있습니다:

  ```bash
  opencode plugin check                      # 사용 가능한 업데이트 보고
  opencode plugin update @omagents/omagents  # 최신 게시 버전 설치
  ```

- 자동 업데이트(시작 시와 24시간마다 확인, 그 자리에서 다시 로드, 새 버전 로드 실패 시 이전 버전 계속 실행)를 활성화하려면 `opencode.json`에서 버전을 따르세요:

  ```json
  { "plugins": ["@omagents/omagents@latest"] }
  ```

  `@omagents/omagents@^0.17`과 같은 버전 범위는 범위 내에서만 이동합니다. 항목을 편집한 후 OpenCode를 다시 시작하세요.

- Codex, DSH, Pi는 각 설치 프로그램을 재실행하여 업데이트합니다: `npx @omagents/omagents-codex`는 복사된 Search Proxy와 provider/자격 증명 스냅샷을 새로 고치고, `dsh plugin --profile web add @omagents/omagents-dsh`는 DSH 번들 행을 새로 고치며, `npx @omagents/omagents-pi`는 `~/.pi/agent/settings.json`의 Pi 패키지 항목을 새로 고칩니다.

## 프롬프트 캐시 호환성

캐시는 호스트의 AI 계층과 모델 경로가 담당하며, OmAgents는 자체 턴별 콘텐츠의 위치만 제어합니다. 이 표는 그 배치를 기록한 것이며 측정된 절감량을 뜻하지 않습니다.

| 호스트       | 토큰 캐시 최적화 | 턴별 OmAgents 콘텐츠                      | 배치                                                              |
| :----------- | :--------------- | :---------------------------------------- | :---------------------------------------------------------------- |
| **OpenCode** | ✅               | Job Board 텍스트 part                     | 마지막 user 메시지 맨 앞. 이전 기록은 바이트 단위로 동일하게 유지 |
| **DSH**      | ✅               | runtime-context 스냅샷(고정 노트 + Board) | 별도의 마지막 user 메시지. 내용이 바뀔 때만 커밋                  |
| **Pi**       | ✅               | Job Board 노트                            | 마지막 user 턴 안, 또는 tool 결과 뒤에 추가                       |
| **Codex**    | —                | 없음                                      | 설치 시 생성되는 정적 skills 및 MCP 구성                          |

✅는 OmAgents의 턴별 콘텐츠가 캐시된 기록 프리픽스를 무효화하지 않는다는 뜻입니다. 캐시 적중률, 토큰 절감, 비용 절감을 보장하지 않습니다.

## 온디맨드 로딩

OpenCode, DSH, Pi는 간결한 가이드 라우팅과 현재 Board/상태 안내를 유지하면서 대규모 카탈로그를 상주 프롬프트에 포함하지 않습니다. Codex는 설치 시 생성되는 정적 skills 및 MCP 구성을 사용하며, 요청마다 주입되는 OmAgents 라우팅 계약이나 Job Board는 없습니다.

- **Skills:** 모든 호스트가 동일한 31개 skills를 받습니다. DSH는 네이티브 skill provider를, Pi는 `resources_discover`를 통해 네이티브 지연 카탈로그를 등록합니다. 둘 다 먼저 각 skill의 이름, 설명, 절대 경로를 제공하고 모델이 선택할 때만 렌더링된 `SKILL.md` 본문을 로드합니다. 전체 `using-superpowers` 워크플로는 상주하지 않습니다. 우선순위가 더 높은 사용자 수준 skill 디렉터리 또는 신뢰된 프로젝트의 프로젝트 수준 디렉터리에 같은 이름의 skill이 이미 있으면 Pi는 OmAgents 사본을 materialize하지 않으므로, 해당 skill을 충돌 경고 없이 유지합니다.
- **MCP 도구:** 내장 server는 각 호스트의 네이티브 MCP 지원을 통해 등록됩니다. DSH는 대규모 카탈로그(`agentmemory`, `github`)를 `on-demand`로 표시하므로 `mcp__<server>__load_tools`가 호출되기 전까지 해당 schema는 어떤 agent의 도구 목록에도 포함되지 않습니다. 작고 연구에 중요한 server는 eager로 유지됩니다. Pi는 동일한 카탈로그를 `mcp__<server>__<tool>`로 노출하고 server 수준 `exposure`(두 대형 카탈로그는 `deferred`, 나머지는 `direct`)를 선언합니다.
- **Python:** 자동 설치되는 것은 `jinja2`뿐이지만 프로비저닝 시점은 호스트마다 다릅니다. OpenCode V2에서는 plugin setup 시 영구 base 프로비저닝을 논블로킹으로 시작하고, V1에서는 `session.created`에서 프로비저닝하며, DSH는 선택된 skill 본문이 base 인터프리터를 참조할 때까지 기다리며, Pi는 `session_start`에서 첫 세션을 차단하지 않고 시작합니다. Codex는 생성된 SessionStart 프로비저닝 훅을 사용합니다. 프로젝트 overlay는 프로젝트가 요청할 때만 생성됩니다.
- **라우팅 계약:** OpenCode, DSH, Pi는 각 provider 요청마다 간결한 Superpowers 및 OmAgents 계약을 주입합니다. 전체 skill 본문을 포함하거나 필수 워크플로를 강제하지 않으면서 올바른 도구와 skill로 안내하며 네이티브 도구 직접 사용이 기본입니다. Pi에서 업스트림 Superpowers와 공존할 때 OmAgents는 안정적인 업스트림 마커를 포함해 업스트림 확장이 양보하게 하고, 업스트림 확장이 먼저 실행된 경우 레거시 전체 bootstrap을 제거한 뒤 간결한 계약을 삽입합니다. 마커가 있다고 단순히 OmAgents를 건너뛰는 것이 아니라 중복 안내를 대체하고 통합합니다.
- **병렬 위임:** Core 정책은 파일 단위로 기계적으로 나누지 않고 유용하고 준비된 독립 문제 영역을 식별하며, 중복 정찰을 피하고 동일 형태의 작은 편집을 일괄 처리하고, 완전한 owner brief와 위험 기반 검증을 요구합니다. Pi 자식 작업은 호출자의 모델과 thinking level을 상속하며, 후속 작업은 이전 결과와 정확한 피드백을 담은 새로운 one-shot 자식 작업으로 수행하고 의존성 또는 합성 장벽에서 join합니다.
- **Pi Job Board:** `subagent`는 실제 `pi` 자식 프로세스를 시작하고 즉시 Job Board ID를 반환합니다. 종료 결과는 한 번만 `injected`로 주입됩니다. Pi에는 acknowledgement 경계가 없으므로 OmAgents는 `acknowledged`를 주장하지 않습니다.

## 언어 중립적 스킬 라우팅

31개 모든 스킬은 각 호스트에서 동일한 언어 중립적 기능 경계를 공유하며 locale 접미사가 붙은 스킬 문서나 언어별 카탈로그 variant는 존재하지 않습니다. Core는 discovery와 rendering 전에 하나의 effective-description overlay를 적용하면서 업스트림 Superpowers 본문과 resource를 보존합니다. 기여자는 `node_modules/superpowers`를 절대 편집하지 않습니다. 모든 effective description은 선언된 `Use`/`Trigger` 문법을 만족해야 하며 최대 320 JavaScript UTF-16 code units여야 합니다.

[라우팅 및 증거 가이드](docs/skill-routing.md)는 구조적 Office 편집(`officecli`)과 명시적 Python 워크플로 또는 지원되지 않는 평가(`agents-python-tools`), 읽기 전용 audit와 refactoring/deletion/cleanup, 요구 사항 탐색과 planning/execution, review 요청과 이미 받은 feedback, release gate와 completion check, 코드 debugging과 Superpowers session diagnosis를 구분합니다.

정적 corpus 검증은 선언을 확인할 뿐 모델 동작의 증거가 아닙니다. live observation에는 fresh session, 실제 skill-load event, active path/hash 증거가 필요합니다. 원래 사건은 재현되지 않았으므로 인과적 라우팅 개선을 주장하지 않습니다. Pi shadow warning은 Core 사본이 비활성이라는 뜻일 뿐, 우선 적용된 user 사본이 missing 또는 stale이라는 뜻이 아니며 user skill 변경을 허가하지도 않습니다.

## 주요 기능

| 기능                        | 제공 내용                                                                                                                              |
| :-------------------------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| **Loop Engineering**        | 반복 skills를 위한 영구 작업 큐, 재시도, 검증 및 재개 가능한 상태                                                                      |
| **Superpowers**             | Brainstorming, TDD, 체계적 debugging, plan, code review, worktree 및 검증                                                              |
| **Deep Research**           | 엄격한 예산의 `auto`/`quick`/`standard`/`deep` 모드, lease 기반 안전한 재개, 소스 기반 증거, 결정론적 audit 및 Jinja2 보고서           |
| **Parallel Execution**      | OpenCode, DSH, Pi에서 공유 Core 실행 모델을 사용하는 호스트 네이티브 백그라운드 에이전트                                               |
| **Durable Job Board**       | profile당 단일 writer, 범위 지정 `read_artifact` 접근, 타입화된 결과 식별자, 명시적 복구/미지원 상태                                   |
| **DSH Web Job Board**       | 네이티브 React 필터, 세부 정보, 알림 상태, 확인 기반 취소, 재연결 및 health 표시                                                       |
| **Pi 백그라운드 Subagents** | 실제 `pi` 자식 프로세스, 즉시 Job Board ID, 취소 escalation, 재시작 조정                                                               |
| **내장 MCPs**               | agentmemory, codegraph, context7, websearch/keenable/youdotcom, github/grep_app                                                        |
| **Python Tooling**          | 영구 agent base와 온디맨드 project overlay를 제공하며 기존 project `.venv`를 수정하지 않음                                             |
| **문서 및 Web 도구**        | MarkItDown 변환, OfficeCLI 문서, Playwright scraping                                                                                   |
| **Code Intelligence**       | 공유 네이티브 `lsp` 도구(Codex는 `mcp__lsp__lsp`), 미리보기 우선 편집, MCP를 통한 codegraph, grep fallback이 있는 AST 인식 검색/재작성 |
| **Hyperplan 및 Refactor**   | 0-3명의 유용한 독립 reviewer를 선택하는 위험 적응형 plan review와 증거 기반 동작 보존 refactoring                                      |

## Python 환경

영구 agent base에서는 `jinja2`만 자동으로 provision됩니다. MarkItDown과 Playwright 같은 선택적 Python 도구는 해당 skill이 필요로 할 때 **온디맨드로 설치**되며 자동 설정에 포함되지 않습니다. 프로젝트 의존성은 온디맨드 overlay를 사용하며 기존 프로젝트 `.venv`를 수정할 필요가 없습니다.

환경 선택, 크로스 플랫폼 경로 및 CLI 지침은 `agents-python-tools` skill을 참조하세요. 이 저장소의 프로젝트 명령은 `packages/core/hooks/project-venv.js`에 구현되어 있습니다. base와 프로젝트 환경 모두 자동 삭제되지 않습니다.

base 환경은 버전 관리자 래퍼가 아니라 구체적인 interpreter로 생성되므로, nix/Homebrew 업그레이드로 기존 환경이 다른 Python을 가리키게 되지 않습니다. 이미 어긋난 경우 다음 Python 사용 요청이 `pyvenv.cfg`를 근거로 interpreter 링크를 그 자리에서 복구하며, 복구할 수 없으면 `No module named pip`만 남기지 않고 정확한 재생성 명령을 반환합니다. `omagents-pi-doctor`도 동일한 불일치를 보고합니다. Pi는 시작할 때도 아무것도 출력하지 않습니다. 저하 상태(메모리 Job Board, skill 또는 MCP 실패, Python provisioning 실패)는 `omagents` footer 칩과 `/ps`에만 나타나며 TUI 위에 줄이 출력되지 않습니다.

## Loop Engineering 및 Deep Research

작고 범위가 명확한 작업은 직접 수행합니다. Deep Research는 run별 queue를 사용하며, 코드 유지보수 변경 모드는 검증된 plan이 실제로 대규모 campaign에 대해 `plan.campaign.required`를 설정할 때만 영구 batch를 생성합니다. queue 상태는 `.omagents/loops/<skill>/tasks.json`에 저장되어 컨텍스트가 지워진 후에도 재개할 수 있습니다. `init`은 새 queue만 생성하고 기존 queue의 덮어쓰기를 거부하며, `ensure --plan`은 정확한 plan 바이트에 재개를 바인딩하면서 기존 결과를 재설정하지 않습니다. `maxAttempts`가 소진되면 사용자 검토와 상향 전까지 새 작업 선택을 멈추고, `maxTasks`는 이후에 추가하는 행만 제한합니다. 두 한계 모두 완료된 증거는 유지됩니다. `next`는 행을 읽기만 하고 claim하지 않으므로 신뢰되는 변경 batch는 프로젝트 루트별로 직렬 실행합니다.

구조화된 실패는 `transient`, `permanent`, `interrupted`, `cancelled`를 구분합니다. 새 가설이나 증거가 있는 transient 실패만 다시 queue에 넣고, 반복된 실패 key는 진전 없는 재시도를 조기에 차단합니다. 레거시 문자열 실패도 총 세 번 실패하면 blocked가 됩니다. `complete --evidence`는 정확한 plan identity, 일치하는 result bytes, 동일 작업에서 검증된 증거를 요구합니다. `status --json`은 `noPending`, `allRowsCompleted`, `allRowsVerified`를 구분합니다. 빈 queue, blocked 행 또는 `next = null`은 성공이 아니며, 성공적인 증거 campaign에는 `allRowsVerified: true`가 필요합니다. 공유 코드 유지보수 도구는 타입이 지정된 findings를 검증하고 정확한 argv로 선언된 검사를 실행하며 로그와 해시를 보존하고 실패를 fail-closed로 처리합니다. lint만으로는 동작 보존을 증명할 수 없습니다.

Deep Research에서 `--workspace <dir>`는 공개 결과물에만 사용합니다. plan, raw findings, checkpoint, 파생 artifact, provenance 및 run별 queue는 `.omagents/deep-research/<run-id>/`에 저장됩니다. 이러한 상태를 포함하는 workspace에서는 새 run이 거부됩니다. legacy workspace는 자동 마이그레이션 없이 계속 읽고 재개할 수 있습니다. Jinja2 템플릿은 `packages/core/skills/deep-research/templates/`에 있으며 루트 수준 `templates/` 디렉터리는 없습니다.

### 적응형 Research 모드와 증거

`--mode auto`는 명시적인 `quick`/`brief`/`simple`/`fact[-\s]?check` 요청에 `quick`을, 명시적인 `deep dive`/`exhaustive`/`comprehensive`/`multi[-\s]round`/`full research` 요청에 `deep`을 선택하고 그 외에는 `standard`를 사용합니다. 명시적으로 지정한 모드가 항상 우선합니다. 모든 모드에는 검증되는 엄격한 예산이 있습니다.

| 예산                       | `quick` | `standard` |  `deep` |
| :------------------------- | ------: | ---------: | ------: |
| Items / 초기 tasks         |   1 / 1 |      6 / 6 | 24 / 24 |
| task당 sources             |       2 |          4 |       8 |
| 동시 children              |       1 |          3 |       6 |
| task당 search / fetch 호출 |   3 / 2 |      8 / 6 | 16 / 12 |
| 증거 assignment당 초       |     300 |      1,800 |   7,200 |
| 기본 gap rounds            |       0 |          1 |       3 |

Landscape discovery와 현재 연도 검색 지침은 쿼리에 discovery나 최신성이 필요할 때만 실행됩니다. quick은 자동으로 discovery를 시작하지 않습니다. `--discover`는 discovery를 강제하고 `--skip-pre-research`는 억제합니다. 안정적인 역사 또는 아키텍처 질문에는 자동 연도 필터를 추가하지 않습니다.

Dispatch lease는 task, attempt, dispatch, 네이티브 job의 식별자를 보존하므로 재개 시 기존 lease를 반환하며 중복 작업을 다시 dispatch하지 않습니다. 권위 있는 `failed`, `interrupted`, `cancelled` 결과를 실제로 관찰한 경우에만 새 dispatch ID와 증가한 attempt로 명시적 requeue가 가능합니다. `completed`와 `no_evidence`는 실패한 작업으로 requeue할 수 없습니다.

Task는 소스가 뒷받침하는 사용 가능한 증거가 있거나, attempted queries, 이유, 예산 내에서 검증된 search/fetch/elapsed `usage`를 포함한 명시적 `no_evidence` 결과가 있을 때만 완료됩니다. 결정론적 audit는 synthesis 전에 증거를 검사하고, 최종 검증은 synthesis 후 citations, 필수 sections, chart blocks, checkpoint/run 식별자를 확인합니다. 의미 충돌, 소스 독립성, 추가 gap은 문자열 비교가 아니라 부모 모델이 판단합니다.

### 신뢰된 Research dispatch

Pi는 신뢰된 research 경로를 네이티브 도구로도 노출합니다. `research_create_run`은 현재 project root 안에서 정확한 run 식별자를 등록하고, `research_seal_run`은 정규 plan 바이트를 seal하며, `research_dispatch`는 키가 지정된 background child에서 하나의 불변 action을 시작하고, `research_status`는 작업을 시작하지 않고 등록과 attempt 상태를 읽습니다. completion export는 신뢰된 수집 전에 findings와 증거를 다시 검증한 뒤 결정론적 artifact 식별자로 타입화된 결과를 기록합니다. 같은 dispatch를 반복하면 원래 attempt를 재사용하고, 권위 있는 최종 결과만 새 generation을 엽니다. OpenCode와 DSH는 `research_dispatch`를 명시적 `unsupported` 능력으로만 노출합니다. 모델이 호출하는 subagent 표면으로는 지속적인 시작 전 배리어를 증명할 수 없기 때문이며, 위의 일반 deep-research 흐름은 바뀌지 않습니다.

신뢰된 등록 읽기는 증거와 seal된 plan 바이트를 descriptor 상대 조상 읽기로 고정할 때 Linux 전용입니다. JavaScript 리더는 Linux `/proc/self/fd`가 필요하고, Python 등록 읽기는 조상 고정이 불가능한 경우(Windows 포함) 실패 폐쇄합니다. 따라서 macOS와 Windows에서 신뢰된 등록 경로는 `unsupported`를 반환합니다. 등록/status는 기존 상태를 보고할 수 있지만 고정 읽기가 필요한 completion 수집은 사용할 수 없습니다. 기존 비등록 deep-research는 단일 FD 폴백을 유지하며 변경되지 않습니다.

### Board 소유권과 범위 지정 결과

영속 profile Board의 owner는 항상 하나이며 Core tenure 디렉터리로 획득합니다. tenure를 획득한 runtime이 영구 기록자입니다. profile별 Board Service가 그 tenure를 보유하며 OpenCode·DSH·Pi의 유일한 영구 기록자이므로, 같은 profile의 모든 호스트 프로세스가 리비전 RPC 미러를 통해 같은 영속 Board를 읽고 씁니다. DSH는 프로세스 내 profile 경로마다 참조 카운트 singleton 하나를 사용하므로 두 번째 loader는 경쟁하지 않고 같은 Board에 참여합니다. service가 시작하지 못하거나 profile을 소유하지 못하면 OpenCode와 DSH는 fail closed로 동작합니다. 영속적으로 보이는 호스트 로컬 Board를 만들지 않고 영속화 health로 저하를 보고하며 Board와 Remote 작업을 사용할 수 없게 합니다. Pi는 자신의 unkeyed child를 위한 인스턴스 로컬 비영속 Board만 유지하고 유계 inline 결과를 반환합니다. 공유 Board 쓰기, 공유 artifact 쓰기나 GC, keyed/research 작업 시작은 하지 않습니다. 크래시, owner 파일을 읽을 수 없음, 소유권 불확실은 영속 상태를 읽기 전용 `recovery_required`로 만듭니다. 이 rollout에는 자동 stale lock/tenure 복구가 없습니다. 복구에는 모든 가능한 writer가 중지되었음을 operator가 확인한 유지보수 창에서 tenure를 명시적으로 지워야 합니다. 모든 호스트를 중지한 상태에서 호스트 doctor의 `--repair --yes`(Core `recoverBoardServiceProfile()`)가 Board Service 크래시 증거를 보관하고 오래된 tenure를 지우며, 살아 있는 service가 아직 profile을 보유하고 있으면 `ERR_BOARD_SERVICE_RECOVERY_BUSY`로 거부합니다. service가 먼저 Pi의 기존 `job-board.lock`을 획득한 뒤 같은 `profile-tenure` 디렉터리를 획득하고 둘을 역순으로 해제합니다. 기존 lock만 삭제해도 tenure 실패 후 영속성이 복구되지 않습니다. 버전이 섞인 동시 writer는 모든 호스트에서 지원되지 않습니다.

결과는 불투명 ID로 artifact를 참조할 수 있고 OpenCode·DSH·Pi에서는 `read_artifact`로 읽습니다. offset은 바이트 단위이며 한 번의 호출은 최대 64 KiB를 반환하고, 호출마다 job scope를 다시 확인하며, 없는 ID와 scope 밖 ID는 동일한 not-found를 반환합니다. 타입화된 결과는 content hash로 식별되므로 같은 summary의 다른 payload는 다시 전달되고 기존 summary가 덮어쓰지 않습니다. 최종 상태는 프로세스 트리 회수를 증명하지 않습니다. Pi는 직접 leader의 증거를 기록하고 descendant 상태는 `unknown`으로 유지합니다.

### 코드 인텔리전스(LSP)

모든 호스트가 하나의 Core LSP 엔진을 공유합니다. OpenCode·DSH·Pi는 네이티브 `lsp` 도구를, Codex는 `mcp__lsp__lsp`를 사용합니다. `diagnostics`, `definition`, `type_definition`, `implementation`, `references`, `hover`, `symbols`, `status`, `capabilities`, `reload`와 함께 미리보기 우선 편집 액션 `format`, `rename`, `rename_file`, `code_actions`, 그리고 지속 트랜잭션용 `recovery` 조회를 제공합니다. 요청은 principal·root·grant를 담지 않으며 권한은 항상 호스트 세션에서 나옵니다.

서버는 `~/.omagents/lsp.json`(사용자) 또는 `<project>/.omagents/lsp.json`(신뢰된 프로젝트 전용, 승인된 명령 필요)으로 설정합니다. 검증된 TypeScript 6.0.x와 7.1.x 레이아웃은 자동 감지됩니다. 언어 서버 자체는 항상 사용자가 설치하며 자동 다운로드하지 않고, 서버가 확인되지 않는 워크스페이스에는 도구도 프로세스도 존재하지 않습니다. 읽기는 워크스페이스 내부로 제한되고 결과 확정 시 다시 해시되므로 오래된 결과가 조작되지 않고 그대로 보고됩니다.

모든 쓰기 액션은 apply token이 포함된 미리보기를 먼저 반환합니다. 실제 적용에는 해당 미리보기에 정확히 바인딩된 호스트 발급 grant와 호스트가 증명한 안전한 변경 능력이 모두 필요합니다. 둘 중 하나라도 없으면 apply·rollback·recovery는 워크스페이스를 건드리지 않고 `unsupported`를 반환하며 경로 기반 대체 경로는 없습니다.

등록, `status`, `capabilities`는 서버가 확인되는 곳에서 사용할 수 있습니다. 워크스페이스 문서를 읽거나 다시 해시해야 하는 액션—탐색, hover, symbols, 진단 검증, reload 동기화, 모든 편집 미리보기 또는 적용—은 descriptor 상대 secure read가 필요하며 JavaScript 엔진은 Linux(`/proc/self/fd`)에서만 제공합니다. macOS와 Windows에서는 이러한 액션이 경로 검사로 폴백하지 않고 `unsupported`를 반환합니다. 편집 적용에는 추가로 Linux 전용 secure mutation primitive와 대역 외 grant가 필요합니다. Codex는 플러그인 캐시에 복사된 stdio MCP 서버로 같은 엔진에 접속하고, "하나의 stdio 연결이 정확히 하나의 세션을 처리한다"는 사실과 세션 역할·정규화된 워크스페이스 루트를 호스트가 명시적으로 증명할 때만 도구를 노출합니다. 기본 설치 프로그램은 그러한 증거를 제공하지 않으므로 호스트가 제공할 때까지 Codex는 실패 폐쇄 상태로 유지됩니다.

## Skills 및 MCP Servers

16개 OmAgents skills는 다음과 같습니다.

`deep-research`, `privilege-escalation`, `agents-python-tools`, `markitdown-converter`, `officecli`, `playwright-web-scraping`, `init-deep`, `remove-ai-slops`, `remove-deadcode`, `github-triage`, `tech-debt-audit`, `ast-grep`, `work-with-pr`, `pre-publish-review`, `hyperplan`, `refactor`.

진단에는 결정론적 독립 실행형 doctor/health CLI를 사용합니다. OpenCode는 `omagents-doctor`, Codex는 `omagents-codex-doctor`, DSH는 `omagents-dsh-doctor`, Pi는 `omagents-pi-doctor`입니다. 기본적으로 읽기 전용 오프라인으로 동작하며 `--json`은 구조화된 health 출력을 제공하고, DSH는 `--runtime-health <path>`로 내보낸 네이티브 health도 읽습니다. 각 보고서의 `health` 맵은 `ready`/`degraded`/`unknown`을 사용하고 진단은 제한된 `code`/`reason`/`remediation`만 포함합니다. 입증되지 않은 capability는 `unknown`으로 유지되며 health/doctor 텍스트에서 물리 경로, URI, 자격 증명 값은 제거됩니다. Pi는 `parallel_status`로 같은 맵을 제공하고 DSH도 `parallel_status`와 `/ps`에서 제공합니다. 모델이 호출하는 진단 skill은 필요하지 않습니다. 네이티브 백그라운드 실행, `/ps`, `parallel_status`, `cancel_task`, 공유 `lsp` 도구, MCP를 통한 codegraph는 전용 라우팅 skill 없이도 직접 사용할 수 있습니다.

Superpowers는 15개 프로세스 skills를 추가로 제공합니다. Core는 `opencode-v1`, `opencode-v2`, `codex`, `dsh`, `pi`용으로 공유 skills를 렌더링하며, 제어 흐름이 다른 경우 완전한 호스트별 override를 사용합니다. Superpowers skills에서는 `docs/superpowers`를 루트로 하는 모든 문서 경로를 `docs`를 루트로 하는 경로로 렌더링하며, 이후 디렉터리(예: `docs/specs/`, `docs/plans/`)를 유지합니다. 렌더링된 모든 Superpowers skill에는 문서 경로에 관한 안내도 함께 전달됩니다. 평탄화 이전의 레거시 디렉터리 트리는 읽기 전용 기록으로 취급되며, 새 문서는 항상 평탄화된 `docs/` 경로에 작성됩니다. 기존 문서는 자동으로 마이그레이션, 이동 또는 삭제되지 않습니다. OpenCode V2, DSH, Pi는 모두 `background` 인자 없이 네이티브 `subagent` 의미를 사용합니다.

<!-- prettier-ignore -->
| MCP                   | 유형                                       | 동작                                                                                                                  |
| :-------------------- | :----------------------------------------- | :-------------------------------------------------------------------------------------------------------------------- |
| `agentmemory`         | 로컬                                       | Session memory 및 audit                                                                                               |
| `codegraph`           | 로컬                                       | 코드베이스 symbol graph 및 탐색                                                                                       |
| `context7`            | 로컬                                       | `@upstash/context7-mcp`를 통한 문서 검색                                                                              |
| `websearch`           | `auto`에서는 로컬, 명시적 `exa`에서는 원격 | 자동 `Exa → Keenable → You.com` Proxy 또는 익명/`EXA_API_KEY` 인증의 호스팅된 Exa MCP 직접 연결                       |
| `keenable` | 원격                                       | `keenable` provider 선택 시 키가 있는 비공개 MCP 또는 키가 필요 없는 공개 엔드포인트 사용                             |
| `youdotcom`           | 원격                                       | `youcom` provider 선택 시 키가 있는 `https://api.you.com/mcp` 또는 키가 필요 없는 `https://api.you.com/mcp/free` 사용 |
| `github` / `grep_app` | 원격                                       | token이 있으면 GitHub Copilot MCP, 없으면 `mcp.grep.app` 공개 코드 검색                                               |

사용자 정의 MCP 설정은 내장 등록보다 우선합니다.

## 검색 Provider 및 선택적 API Keys

```bash
export OMAGENTS_SEARCH_PROVIDER="auto"  # 기본값. 단일 provider 직접 연결은 "exa", "keenable" 또는 "youcom"
export EXA_API_KEY="your-exa-key"
export KEENABLE_API_KEY="your-keenable-key"  # 선택 사항
export YDC_API_KEY="your-youcom-key"  # 선택 사항
export CONTEXT7_API_KEY="your-context7-key"
export GITHUB_TOKEN="your-github-token"
```

- **`OMAGENTS_SEARCH_PROVIDER`**: `auto`, `exa`, `keenable`, `youcom`을 지원하며 `auto`는 설정하지 않았거나 비어 있을 때 기본값입니다. 자격 증명이 provider를 바꾸지 않으며 지원하지 않는 값은 명시적인 오류가 발생합니다.
- **`EXA_API_KEY`**: 호스팅된 Exa를 `x-api-key`로 인증합니다. 설정하지 않아도 같은 엔드포인트를 익명으로 사용할 수 있으며 자동 Proxy와 명시적 Exa 직접 등록에 모두 적용됩니다.
- **`KEENABLE_API_KEY`**: 자동 fallback과 명시적 `keenable`에서 선택 사항입니다. 키가 있으면 `X-API-Key`로 `https://api.keenable.ai/mcp`를 사용하고, 없으면 키가 필요 없는 `https://api.keenable.ai/mcp-public`을 사용합니다. 공개 등급은 IP별로 시간당 1,000건, 초당 10건으로 제한되며 검색 쿼리 또는 가져온 URL과 prompt, IP, User-Agent, `X-Keenable-Title`이 기록됩니다. Codex에서는 설정한 키가 Exa와 마찬가지로 `.mcp.json`에 기록됩니다.
- **`YDC_API_KEY`**: 자동 fallback과 명시적 `youcom`에서 선택 사항이며 직접 등록 이름은 `youdotcom`입니다. 키가 있으면 `Authorization: Bearer <YDC_API_KEY>`로 `https://api.you.com/mcp`를 사용하고, 없으면 Authorization 헤더나 OAuth 흐름 없이 키가 필요 없는 `https://api.you.com/mcp/free`를 사용합니다. [공식 You.com MCP 문서](https://you.com/docs/agents/mcp-server#choose-your-setup)는 키가 필요 없는 엔드포인트의 한도를 하루 100개 쿼리로 안내합니다. 키가 필요 없다는 것은 계정 자격 증명이 필요 없다는 뜻이며 네트워크 트래픽이 익명이거나 provider 로깅이 없다는 뜻은 아닙니다.
- **`CONTEXT7_API_KEY`**: 로컬 `@upstash/context7-mcp` server의 rate limit을 완화하는 선택적 자격 증명입니다.
- **`GITHUB_TOKEN`**: GitHub Copilot MCP를 활성화합니다. 설정하지 않으면 OmAgents가 `mcp.grep.app`으로 공개 코드를 검색합니다.

`auto`에서는 하나의 로컬 `websearch` Search MCP Proxy가 초기에 **Exa → Keenable → You.com** 순서로 동작합니다. 먼저 Exa를 호출하고 fallback 대상 Exa 실패 후에만 Keenable을 최대 한 번 시도한 다음, fallback 대상 Keenable 실패 후에만 You.com을 최대 한 번 시도합니다. fallback 대상 Exa 실패가 발생하면 같은 Proxy 프로세스의 이후 모든 호출(해당 프로세스를 공유하는 다른 session의 호출 포함)은 **Keenable → You.com → Exa** 순서를 사용합니다. Proxy를 다시 만들면(일반적으로 호스트 service 재시작) 초기 순서로 돌아갑니다. 이 상태는 메모리에만 유지되며 cooldown이 없습니다. 성공적인 빈 결과, 인증 또는 권한 실패, 잘못된 매개변수, 명시적인 재시도 불가 실패, 호출자 취소는 fallback이나 순서 변경을 유발하지 않습니다. 각 provider는 호출당 최대 한 번만 시도하며 백엔드 시도당 30초 제한에는 지연 초기화와 도구 호출이 포함됩니다. 세 번 모두 시도하는 호출은 약 90초의 백엔드 상한을 가지며 약간의 로컬 처리 시간은 제외됩니다.

Proxy는 범용 `search` 및 `fetch` 도구를 제공하며 `fetch`는 정확히 하나의 `http` 또는 `https` URL을 받습니다. OpenCode 1.x에서는 `websearch_search` 및 `websearch_fetch`, OpenCode 2.x에서는 Code Mode를 통해 MCP 도구가 `tools.<server>.<tool>` 형태로 노출되어 `tools.websearch.search` 및 `tools.websearch.fetch`로 표시되며, Codex와 DSH에서는 `mcp__websearch__search` 및 `mcp__websearch__fetch`로 표시됩니다. 명시적 `exa`, `keenable` 및 `youcom`은 직접 등록과 provider 네이티브 도구 이름을 유지합니다. You.com 직접 등록은 `youdotcom`과 `you-search`/`you-extract`를 사용하며, OpenCode 2.x Code Mode에서는 `tools.youdotcom.you-search`와 `tools.youdotcom.you-extract`가 됩니다.

You.com 시도에서 범용 search는 `you-search`로 매핑되어 `query`를 변경 없이 전달하고 `maxResults`를 `count`로 매핑합니다(기본값 10, 범위 1–50). 범용 fetch는 keyed/keyless 공통 하위 집합을 사용하여 `you-extract`에는 `url`만 전달합니다. You.com에는 `objective` 또는 `maxCharacters`에 직접 대응하는 항목이 없으므로 Proxy는 해당 시도에서만 이를 생략하며 로컬에서 쿼리를 다시 쓰거나 응답을 잘라내지 않습니다. Exa 및 Keenable 성공 메타데이터는 변경되지 않습니다. 두 번의 fallback 대상 실패 후 You.com이 성공하면 `provider: "youcom"`을 보고하고 첫 번째 실패에 대한 `fallback`은 유지하면서 순서가 지정된 `fallbacks` 메타데이터와 이전 fallback 대상 실패마다 읽기 가능한 `Fallback` 행을 추가합니다.

**OpenCode 내장 websearch:** OpenCode 2.x에는 Proxy의 라우팅 도구(OpenCode 1.x에서는 `websearch_search` 및 `websearch_fetch`, OpenCode 2.x에서는 `tools.websearch.search` 및 `tools.websearch.fetch`)와 이름이 비슷한 자체 `websearch` 도구도 포함되어 있어 에이전트가 잘못 선택할 수 있으며 내장 도구에는 OmAgents fallback 보장이 없습니다. 따라서 설치 프로그램은 확인된 `opencode.json`에 `websearch` 키가 없을 때 `"websearch": false`를 기록하여 내장 도구를 제거하고 Proxy의 라우팅 도구만 남깁니다. 명시적으로 설정한 `websearch` 값은 절대 변경되지 않습니다. `--keep-websearch`를 전달하면 이 기본 동작을 건너뛸 수 있으며, 키를 삭제(또는 직접 복원)하고 다시 시작하면 내장 도구가 복원됩니다. OpenCode 1.x에는 내장 websearch 도구가 없으므로 이 설정은 1.x에서 아무 효과가 없습니다. OpenCode의 `webfetch`는 영향을 받지 않습니다.

**개인 정보 보호 및 자동 fallback 해제:** 자동 fallback에서는 동일한 검색 쿼리 또는 선택적 `objective`이 Exa, Keenable, You.com에 공개될 수 있습니다. 특히 fallback 대상 Exa 실패 시 동일한 검색 쿼리를 Keenable로 전송할 수 있으며 Keenable 키가 없으면 공개 등급 로깅도 적용됩니다. 이후 fallback 대상 Keenable 실패 시 쿼리가 You.com으로 전송될 수 있습니다. You.com은 `objective`를 네이티브 인수로 받지 않지만 이전 provider는 받았을 수 있습니다. Exa 직접 동작을 유지하고 자동 fallback을 방지하려면 명시적으로 `exa`를 선택하세요. 명시적 `keenable` 및 `youcom`도 단일 provider 옵트아웃입니다. 이 fallback 보장은 내장 Proxy를 통한 호출에만 적용됩니다. 호스트 네이티브 Web 도구는 범위 밖입니다(플러그인이 런타임에 비활성화할 수 없으며, OpenCode의 경우 설치 프로그램이 위에 설명된 대로 내장 `websearch` 도구를 도구 집합에서 제거합니다). 사용자 정의 `websearch` 또는 `youdotcom` MCP는 사용자 소유로 유지되고 우선 적용되며 래핑되지 않습니다.

**Codex 구성 시점:** Codex는 설치 프로그램을 실행할 때 provider와 자격 증명 구성을 저장합니다. 설치 전에 환경 변수를 설정하세요. provider 또는 키(`YDC_API_KEY` 포함)를 변경한 후에는 `OMAGENTS_SEARCH_PROVIDER="keenable" npx @omagents/omagents-codex`처럼 설치 프로그램을 다시 실행한 다음 동일한 환경에서 Codex를 다시 시작하세요. 재설치하면 복사된 Proxy가 갱신되고 오래된 provider 항목과 자격 증명을 새 값으로 바꿉니다.

Codex에서 Bearer 환경 변수 간접 참조는 MCP server 소유자별로 결정되며 `github`는 `bearer_token_env_var = "GITHUB_TOKEN"`, 직접 `youdotcom`은 `bearer_token_env_var = "YDC_API_KEY"`를 사용하므로 Bearer 비밀 값은 직렬화되지 않습니다. 자동 로컬 Proxy에서 설정된 `YDC_API_KEY`는 `.mcp.json`의 stdio `env` 값으로 유지됩니다. Codex plugin `.mcp.json` 계약은 Exa의 `x-api-key`, Keenable의 `X-API-Key` 또는 Context7의 stdio `env`에 해당하는 간접 참조를 제공하지 않으므로, 설정된 Exa, Keenable 및 Context7 값은 이 파일에 기록됩니다. POSIX 모드를 지원하는 플랫폼에서 설치 프로그램은 비공개 디렉터리를 `0700`으로 만들고 `.mcp.json`을 `0600`으로 쓰거나 다시 씁니다.

## OpenCode V2 Job Board 전달

OpenCode V2는 휴리스틱 유휴 확인 전까지 `pending` 및 이전에 `injected`였던 결과를 기본 컨텍스트에서 계속 전달 대상으로 유지하므로 확인되지 않은 결과는 여러 기본 컨텍스트에서 반복될 수 있습니다. 실제로 누락된 결과/오류가 나중에 보완되면 이미 확인된 후에도 알림이 다시 열립니다. 전달은 최선형(best-effort)이며 비정상 종료 등 전달 결과가 불확실한 경우 중복이 발생할 수 있습니다. 확인은 모델이 내용을 이해했음이나 exactly-once(정확히 한 번) 전달을 증명하지 않습니다. `parallel_status`는 보존된 모든 레코드에 대한 권위 있는 완전한 읽기이며 프롬프트 미리보기는 이를 대체하지 않습니다.

## DSH Job Board 동작

DSH 패키지는 skills만 제공하는 plugin이 아니라 완전한 Host와 Web Client를 설치합니다. Web Job Board는 revision이 있는 Remote whole-set frames를 사용하고 재연결 후 새 baseline에서 시작하며 실행 중인 job을 polling하지 않습니다. all/running/attention/finished 필터, 결과 및 오류 세부 정보, 알림 상태, 취소 확인, stale/permission/degraded 보기와 DSH 테마 통합을 제공합니다.

취소 요청이 수락되었다는 것은 종료가 확인되었다는 뜻이 아닙니다. 로컬 중단은 자식 에이전트의 **현재 turn**만 중지하며 **descendants는 별도로 취소하지 않는 한 계속 실행**됩니다. **External one-shot** 실행은 영구적으로 중지되며 **재개할 수 없습니다**. UI에서 세부 정보를 보아도 모델 알림이 acknowledge되지 않습니다.

재시작 후 DSH는 저장된 jobs를 호스트의 권위 있는 상태와 대조합니다. **권위 있게 관찰 가능한 활성 실행이 없을 때만** 결과가 없거나 읽을 수 없는 job이 `interrupted`가 되며 성공이 꾸며지지 않습니다. 관찰된 **active external** 실행은 **cold session-not-found**(콜드 시작 시 Session 누락)에서도 활성 상태로 유지되며 중단으로 잘못 분류되지 않습니다. Remote 접근은 활성 DSH profile과 권한이 부여된 parent-session scope로 제한됩니다. UI, 취소, 복구, 권한 부여, 보안 및 문제 해결은 [DSH 패키지 가이드](packages/dsh/README.md)와 [Job Board 가이드](packages/dsh/docs/job-board.md)를 참조하세요.

## Pi Job Board 동작

Pi 패키지는 `subagent`, `subagent_log`, `wait_for_jobs`, `parallel_status`, `cancel_task`, `/ps`를 등록합니다. 각 `subagent` 호출은 `OMAGENTS_PI_ROLE=subagent`로 독립적인 `pi` 자식 프로세스를 시작하고 즉시 반환하므로 하나의 assistant 메시지에서 여러 lane을 시작할 수 있습니다. 레코드는 `<config-dir>/omagents/job-board.json`에 영구 저장되며, config 디렉터리는 `PI_CODING_AGENT_DIR` 또는 `~/.pi/agent`입니다. 또한 승인된 유계 자식 트랜스크립트를 읽는`subagent_log`를 등록하고, 실패한 작업의 Board note와 `wait_for_jobs`에 짧은 실패 추적을 추가하며, TUI 편집기 위에 비모달 실시간 활동을 표시합니다. `/ps <jobRef>`는 작업을 고정하고 `/ps history <jobRef>`는 트랜스크립트 오버레이를 엽니다. 트랜스크립트는 유계 파생 아티팩트이며(원본 stdout/stderr 아티팩트가 계속 정본), 실시간 활동은 실행 프로세스에만 국한되고 완료된 신뢰 연구 작업은 트랜스크립트를 메모리에만 유지합니다.

`wait_for_jobs`는 현재 세션의 jobs를 기다리며 기본 제한 시간은 120000밀리초이고 `settled`, `timeout`, `aborted`, `no-active`를 반환합니다. 제한 시간 초과가 자식 작업의 실패를 뜻하지는 않습니다. Board 변경과 15초 heartbeat는 partial result로 도구 행을 갱신하며 이 갱신은 대화에 들어가지 않습니다. 결과 본문은 계속 Board note로 전달됩니다. 대기를 중단해도 자식은 취소되지 않습니다. 명시적 join에 사용하거나 TUI에서 턴을 끝내고 wake-on-idle이 워크플로를 재개하도록 할 수 있습니다. 네이티브 `agent_start`/`agent_settled`는 pending outcomes가 있는 유휴 TUI 부모에게만 중복 없는 경량 `omagents-board-wakeup` 하나를 보냅니다. 여기에는 별칭과 상태만 있고 결과 본문은 없습니다. 바쁘거나 대기 중인 부모는 일반 Board note를 사용하며 비TUI 세션과 시작 조정은 자동으로 깨우지 않습니다. `sleep` 폴링은 항상 금지됩니다.

실제 자식 프로세스 결과가 완료를 결정하며 비활성 상태만으로 작업이 완료되지 않습니다. 자식이 명시적인 `OMAGENTS_PI_TASK_TIMEOUT_MS` 기한(기본 1시간, 출력이 있으면 재설정, 0 이하는 비활성) 동안 출력을 내지 않으면 `CHILD_TIMEOUT` 실패로 기록합니다. 기한에는 `SIGTERM`이, 5초 후에는 `SIGKILL`이 실행됩니다. 취소 역시 `SIGTERM` 후 5초 뒤 `SIGKILL`로 escalate하며 자식이 종료될 때까지 `cancelling` 상태를 유지합니다. 취소 접수만으로 `cancelled`가 되지는 않습니다. profile Board는 profile별 Board Service가 소유합니다. service가 먼저 기존 `omagents/job-board.lock`을 획득하고 Core의 `omagents/profile-tenure` 디렉터리를 획득하며, 둘을 역순으로 해제합니다. 기존 lock은 소유자가 사라진 경우 인계될 수 있지만 그것만으로 영속성이 복구되지는 않습니다. 남아 있거나 읽을 수 없는 Core tenure가 있으면 모든 writer가 중지된 정지 유지보수 창을 operator가 확인하고 tenure를 명시적으로 지울 때까지 Board는 읽기 전용 `recovery_required`로 유지됩니다. 모든 Pi 세션이 중지된 상태에서 `omagents-pi-doctor --repair --yes`가 그 명시적 유지보수 작업을 수행합니다. `job-board.lock`만 삭제하는 것은 복구가 아닙니다. 두 번째 실행 중 Pi 프로세스는 같은 service에 연결해 영속 Board를 공유합니다. service가 시작하지 못하거나 profile을 소유하지 못하면 Pi는 자신의 job만 인스턴스 로컬 비영속 Board로 다룹니다. 부모 재시작은 미완료 job을 `interrupted`로 조정합니다. OmAgents는 이전 프로세스에 다시 연결하거나 성공을 추론하지 않습니다. Pi에는 acknowledgement 경계가 없으므로 종료 결과는 한 번만 주입되고 `injected`로 유지됩니다. `parallel_status`가 권위 있는 전체 읽기입니다.

## Pi 세션 및 파일 기록

Pi는 `OMAGENTS_PI_FILE_HISTORY=1`로 대화와 파일의 결합 전환을 선택할 수 있습니다. 관리되는 `/tree`, `/fork`, `/clone`, `/resume`는 대화 위치와 Git 작업 트리 상태를 함께 복원하며 `/new`는 새 기준선을 기록합니다. 파일 전용 복원, `/rewind`, 모델 도구는 제공하지 않습니다. 스냅샷은 워크트리별 전용 bare Git 저장소 `<config-dir>/omagents/file-history/<workspace-id>/snapshot.git`에 저장되고, 바인딩은 숨겨진 Pi custom entry와 fork 계보에 기록됩니다. 사용자 저장소의 HEAD, index, refs, stash, object database는 수정되지 않습니다. 저장소에는 평문의 민감한 로컬 데이터가 포함되며 백업이 아닙니다. 전환은 TUI 확인이 필요하며 헤드리스 복원, 비어 있지 않은 파일 복원과 분기 요약의 결합, 교차 워크트리 resume, 서브모듈, 바인딩 없는 기존 위치에서 fail closed 합니다. 사람 전용 `omagents-pi-history` CLI는 기본 dry-run인 도달 가능성 GC(`--apply --yes`는 모든 Pi 프로세스 중지 확인 필요), 명시적 `forget`, recovery inspect/accept/rollback을 제공합니다. 유지된 세션 또는 fork가 참조하는 스냅샷은 오래되었다는 이유만으로 삭제되지 않습니다.

## 아키텍처

```text
┌─────────────────────────────────────────────────┐
│ 사용자 선택 계층(미포함)                          │
│ OpenSpec · gstack · custom workflows · none     │
├─────────────────────────────────────────────────┤
│ 프로세스 skills 계층(포함된 Superpowers)          │
├─────────────────────────────────────────────────┤
│ OmAgents 인프라 및 공유 Core                     │
│ Skills · MCP · Job Board · research · Python    │
├─────────────────────────────────────────────────┤
│ OpenCode · Codex · DeepSeek Harness · Pi        │
└─────────────────────────────────────────────────┘
```

OmAgents는 인프라와 가이드 라우팅을 제공하며 개발 방법론을 강제하지 않습니다. 네이티브 도구를 직접 사용하는 것이 기본입니다. Superpowers는 재사용 가능한 프로세스 skills를 제공합니다. OpenSpec과 gstack 같은 방법론은 계속해서 사용자가 별도로 선택할 수 있습니다.

## 개발

이 저장소는 `packages/core`, `packages/opencode`, `packages/codex`, `packages/dsh`, `packages/pi`를 포함하는 비공개 npm-workspaces 루트입니다. 저장소의 `.opencode/plugins/index.js`는 개발 전용 re-export이며 제품 코드는 각 패키지에 있습니다. Deep Research 템플릿은 `packages/core/skills/deep-research/templates/`에 있습니다.

```bash
# 모든 루트 및 workspace 테스트
npm test

# 오프라인 라이프사이클 평가(core, LSP navigation/recovery 또는 all)
npm run test:eval -- --suite all

# DSH 빌드 및 테스트
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh

# 오프라인 cache seal 검증 후 패킹된 artifact와 브라우저 흐름 검증
npm run cache:seal:offline
npm run pack:all
npm run test:packed
npm run test:browser
```

네트워크를 사용할 수 있는 것은 명시적 준비 명령 `npm run cache:seed`와 `npm run browser:install`뿐입니다. `npm run test:packed`는 기존 오프라인 seal을 요구하며 종속성이나 fingerprint가 없으면 즉시 실패합니다. `npm run test:browser`는 `OMAGENTS_PLAYWRIGHT_EXECUTABLE` 또는 미리 준비된 고정 Chromium만 허용합니다.

모든 릴리스는 하나의 정렬된 버전을 사용하고 **다섯 패키지를 모두 함께 빌드, 테스트, 패킹 및 게시**해야 합니다. 순서는 다음으로 고정됩니다.

`@omagents/core → @omagents/omagents → @omagents/omagents-codex → @omagents/omagents-dsh → @omagents/omagents-pi`

모든 호스트가 Core에 의존하므로 Core를 먼저 게시합니다. 호스트를 순차적으로 게시하는 것은 로그와 실패 처리를 결정적으로 하기 위해서만이며 호스트 간 의존성은 없습니다. 검증 요구 사항과 현재 플랫폼/브라우저 확인 범위는 [CONTRIBUTING.md](CONTRIBUTING.md)를 참조하세요.

## 제거

선택한 호스트의 plugin 관리 기능으로 해당 OmAgents 패키지를 제거하거나 비활성화하세요. DSH에서는 패키지 루트를 가리키는 `@omagents/omagents-dsh` Loader 행을 비활성화하면 Host와 Web Client가 모두 비활성화됩니다. Pi에서는 `pi remove @omagents/omagents-pi`를 실행하거나 `~/.pi/agent/settings.json`에서 해당 항목을 삭제하세요. Core는 설치된 호스트의 의존성으로만 남습니다. Python 환경은 자동 삭제되지 않습니다.

## 라이선스

MIT — [LICENSE](LICENSE)를 참조하세요.
