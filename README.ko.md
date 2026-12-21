# Plastic SCM Diff Viewer

[English](./README.md)

Plastic SCM (Unity Version Control) 의 pending 변경 사항을 Git 스타일 diff로 보여주는 VS Code 확장 — 개별 파일 클릭과 **Multi Diff Editor**(변경된 모든 파일을 한 뷰에서 스크롤)를 지원한다.

## 기능

- **소스 제어 그래프** — VS Code에서 Plastic 브랜치와 병합선을 탐색한다. 판본을 펼치면 파일별 비교가 열리고 **Open Changes**로 해당 판본의 변경 전체를 볼 수 있다.
- **Multi Diff Editor** — 모든 pending 변경을 한 스크롤 뷰에서 (Git의 "Open All Changes"와 동일)
- **단일 파일 diff** — SCM 사이드바에서 파일 클릭 시 표준 diff 창
- **Git 스타일 Added / Deleted 표시** — 추가된 파일은 "빈 상태 → 새 내용", 삭제된 파일은 "원본 → 빈 상태"
- **지연 base 로딩** — diff로 연 파일의 historical content만 가져옴
- **관리형 콘텐츠 캐시** — 열었던 historical revision을 워크스페이스와 changeset 기준으로 VS Code 재시작 후에도 재사용
- **Changeset diff** — 임의의 두 changeset 번호 간 비교
- **자동 새로 고침** — 변경 목록이 워크스페이스 상태와 동기화 유지

## 요구사항

- VS Code 1.86+
- [Plastic SCM / Unity Version Control](https://www.plasticscm.com/) CLI (`cm`) 이 설치되어 있고 `PATH`에 등록되어 있어야 함

## 설치

### Linux / macOS

```bash
curl -fsSL https://raw.githubusercontent.com/youngwoocho02/plastic-scm-diff-viewer/master/install.sh | sh
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/youngwoocho02/plastic-scm-diff-viewer/master/install.ps1 | iex
```

### 기타 방법

[Releases 페이지](https://github.com/youngwoocho02/plastic-scm-diff-viewer/releases)에서 `plastic-scm-diff-viewer.vsix` 를 직접 내려받아:

```bash
code --install-extension plastic-scm-diff-viewer.vsix
```

또는 소스에서 직접 빌드 — [빌드](#빌드) 참고.

## 사용법

기본 그래프는 확장 0.2.0부터 지원한다. VS Code의 [실험 기능 사용 설정](https://code.visualstudio.com/api/advanced-topics/using-proposed-api)이 필요하다. **Preferences: Configure Runtime Arguments**에서 `enable-proposed-api` 배열에 `fedtop.plastic-scm-diff-viewer`를 추가하고 VS Code를 완전히 종료한 뒤 다시 연다. 권한이 없으면 기존 브랜치 이력 목록이 표시된다. 공개 설치본이 이전 버전이면 아래 빌드 절차를 사용한다.

1. Plastic SCM 워크스페이스가 있는 폴더를 연다. 상위 폴더여도 됨 — 하위 디렉터리의 `.plastic/` 마커를 자동 탐지한다.
2. VS Code의 Source Control 사이드바에 **Plastic SCM** 그룹이 나타나며 모든 pending 변경이 나열된다.
3. SCM 제목 표시줄의 **diff-multiple** (🗂) 아이콘을 눌러 Multi Diff Editor를 열거나, 개별 파일을 클릭하면 단일 diff 창.
4. **Graph**의 **Auto**는 저장소 전체의 최근 이력을 표시한다. 브랜치를 선택하면 그 브랜치에서 만든 판본만 표시한다. **Workspace**는 현재 작업 판본을 가리키며 병합 판본은 첫 번째 부모와 비교한다.

### 명령어

| 명령어 | 설명 |
|---|---|
| `Plastic SCM: View All Changes (Multi Diff)` | 모든 pending 변경을 Multi Diff Editor에서 표시 |
| `Plastic SCM: View Changeset Diff` | 두 changeset 번호를 입력해 비교 |
| `Plastic SCM: Refresh` | 변경 목록 수동 새로 고침 |
| `Plastic SCM: Clear Content Cache` | 메모리와 디스크 콘텐츠 캐시 삭제 (문제 진단용) |

## 설정

| 설정 | 기본값 | 설명 |
|---|---|---|
| `plasticDiff.cmPath` | `cm` | `cm` CLI 실행 파일 경로 |
| `plasticDiff.hidePureRenames` | `true` | 내용 변경 없는 Moved(순수 rename) 숨김 |
| `plasticDiff.hideMetaFiles` | `true` | Unity `.meta` 변경 숨김 |
| `plasticDiff.autoRefreshInterval` | `10000` | 자동 새로 고침 주기(ms). 새로 고침은 변경 목록만 갱신하고, 파일 내용은 diff를 열 때 가져온다. `0`이면 자동 새로 고침 비활성화. |

## 동작 원리

Plastic SCM은 **중앙집중형 VCS**다 — 히스토리는 워크스페이스가 아니라 repository 서버에 있다. "이 파일의 cs:N 내용을 보여줘" 요청은 전부 `cm cat`으로 서버 왕복을 거친다. 한 번 호출에 보통 2~4초씩 든다. 이 확장은 왕복 횟수를 최소화하는 얇은 어댑터다.

### 데이터 흐름 (cold refresh)

1. **`cm wi`** — 워크스페이스 루트 탐지
2. `cm status --all --machinereadable --iscochanged`로 작업 판본과 변경 목록을 함께 읽고 동시에 `cm wi`로 브랜치를 읽는다.
3. 표시 필터는 받은 목록에 바로 적용한다. 그래프는 판본과 병합 기록을 페이지별로 읽으며 파일 내용은 비교할 때 가져온다.

### Diff 렌더링

- **Changed** → `plastic://path?ref=cs:N` (base) vs `file://path` (워크스페이스)
- **Added** → 빈 가상 문서 vs `file://path`
- **Deleted** → `plastic://path?ref=cs:N` vs 빈 가상 문서
- **Moved** → `plastic://oldPath?ref=cs:N` vs `file://newPath`

`plastic://` URI 스킴은 `TextDocumentContentProvider`가 처리하며, query에서 `ref`를 추출해 열린 파일 하나에 대해서만 `cm cat`을 호출한다. 결과는 메모리와 VS Code global storage에 캐시하며, 최근 사용한 changeset 캐시 폴더 10개만 유지한다.

### 동시성

`cm`은 워크스페이스 레벨 락을 잡기 때문에, 확장은 모든 CLI 호출을 4-slot 세마포어로 관문을 걸어 직렬화한다. 이 값은 실측으로 결정 — `limit=4` 는 실전에서 100% 안정, `limit=6` 은 단독 벤치에선 되지만 `cm status` 와 동시 부하가 걸리면 flake.

동일한 `path#ref` 키에 대한 동시 호출은 단일 in-flight Promise로 합쳐져서, 반복 diff 오픈이 중복 작업을 하지 않는다.

## 알려진 한계

- **파일 diff 첫 오픈이 느릴 수 있음** — 원격 repository 기준 `cm cat`이 historical content를 가져오기 때문
- **Phantom Changed 항목** — 기본 refresh는 base와 비교하지 않아 checkout 흔적이 보일 수 있음. SCM **Clear Identical from Pending**으로 head와 LF 정규화 후 동일한 Changed 텍스트 파일을 pending에서 지울 수 있음 (상태별 `undo`/`unco --all`, 이후 status로 검증)
- **Plastic `.private` leftover** — update/merge 충돌로 생긴 `Foo.cs.private`, `Foo.cs.private.0` 및 `.meta`. SCM **Clear .private Leftovers**로 해당 언트랙드 파일만 삭제. 그 외 Private 파일은 건드리지 않음
- **바이너리 파일** — UTF-8 문자열로 디코드되어 나타남. 비-텍스트 파일은 깨져 보일 수 있음
- **멀티 루트 워크스페이스** — 탐지된 첫 Plastic 루트만 모니터링

## 빌드

```bash
npm install
npm run build
```

`.vsix`로 패키징:

```bash
npm run package
```

## 라이선스

MIT
