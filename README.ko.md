# VS Code용 Plastic SCM

[English](README.md)

VS Code의 **소스 제어**에서 Unity Version Control(Plastic SCM)의 변경 사항을 검토할 수 있습니다. 파일을 선택하면 기준 판본과 비교하고, 전체 비교를 열면 여러 파일의 차이를 한 편집기에서 이어서 볼 수 있습니다.

![소스 제어의 변경 파일 세 개와 historyProvider.ts의 수정 전후 비교](docs/images/multi-diff.png)

## 설치

1. [최신 VSIX 파일 다운로드](https://github.com/youngwoocho02/vscode-plastic-scm/releases/latest/download/plastic-scm-diff-viewer.vsix)를 선택합니다.
2. VS Code 1.86 이상에서 명령 팔레트를 엽니다. Windows와 Linux에서는 `Ctrl+Shift+P`, macOS에서는 `Cmd+Shift+P`를 누릅니다.
3. **Extensions: Install from VSIX…**를 실행하고 내려받은 `plastic-scm-diff-viewer.vsix`를 선택합니다.

## 작업 중인 변경 검토

Plastic 작업 폴더를 열고 **소스 제어**를 선택합니다. 확장은 시스템 경로에서 `cm`을 찾습니다. 다른 위치에 있다면 `plasticDiff.cmPath`에 실행 파일 경로를 지정합니다.

- **View All Changes (Multi Diff)**로 변경 파일을 한 번에 엽니다. 검토한 파일은 접고 다음 파일로 넘어갈 수 있습니다.
- 이미지를 선택하면 수정 전후 그림을 나란히 표시합니다. 추가하거나 삭제한 이미지는 그림 한 장으로 열립니다. **View All Changes** 목록에는 그림이 표시되지 않으며, 수정한 이미지는 **Open Diff**를 눌러 비교합니다.
- **Filter Changes…**로 목록을 좁힙니다. 기본으로 숨겨지는 Unity `.meta` 파일과 내용이 그대로인 이동 파일은 각각 `plasticDiff.hideMetaFiles`, `plasticDiff.hidePureRenames`를 끄면 표시됩니다.
- 목록은 기본 10초마다 갱신됩니다. `plasticDiff.autoRefreshInterval`에 밀리초 단위로 주기를 지정하거나, 직접 갱신하려면 `0`을 입력합니다. 파일 내용은 비교 화면을 열 때 읽습니다.

## 변경 이력 탐색

**View Changeset Diff**를 실행하고 시작 번호와 끝 번호를 차례로 입력합니다. 예를 들어 `42`와 `45`를 입력하면 두 판본 사이의 차이가 열립니다. 분기와 병합 흐름은 두 가지 방식으로 볼 수 있습니다.

- **Source Control Graph**는 사이드바에 이력을 표시합니다. **Preferences: Configure Runtime Arguments**에서 `enable-proposed-api` 배열에 `fedtop.plastic-scm-diff-viewer`를 추가한 뒤 VS Code를 완전히 종료하고 다시 엽니다. [시험 단계 API](https://code.visualstudio.com/api/advanced-topics/using-proposed-api)를 허용하지 않은 환경에서는 브랜치별 이력 목록을 사용할 수 있습니다.
- [Horizontal Branch Graph](https://github.com/youngwoocho02/vscode-horizontal-branch-graph)는 별도 편집기에 브랜치마다 한 줄씩 가로로 표시합니다. 변경 지점을 선택하면 파일 목록이 보이고, 두 번 누르면 전체 비교가 열립니다.
