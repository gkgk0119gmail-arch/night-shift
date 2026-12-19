# Night Shift 계획서: 기술 부채 야간 정리반

마감: 2026-12-24 03:29 KST (12/23 23:59 IST)

## 1. 만들 것

밤새 SonarQube 이슈를 하나씩 고치고 검증한 뒤, 아침 보고서를 남기는 에이전트 2개.

- **Fixer**: 이슈 1건을 받아 별도 브랜치에서 수정한다. 실제 코드 수정은 `tirion --prompt`로 실행한다.
- **Inspector**: Fixer의 변경을 테스트와 SonarQube 결과로 검증해 통과/반려를 정하고, 마지막에 아침 보고서를 쓴다.

이슈 수집, 대기열, 로그, 체크포인트 저장은 에이전트가 아닌 일반 코드로 만든다.

## 2. 저장소 구성

- **제출 저장소** (`night-shift`, 공개, 오픈소스 라이선스): 이 프로젝트의 코드. 대회 기간에 새로 만든다. main이 대회용 품질 게이트를 통과해야 한다.
- **대상 저장소**: `gkgk0119gmail-arch/3DOG_Go2-exploration` (Python, 로봇 자율탐사). 원본에는 절대 푸시하지 않는다. `targets/3dog`에 복제본을 두고(git 제외) 그 안의 별도 브랜치에서만 고친다.
  - 이 저장소에는 테스트가 없다. 고치기 전에 현재 동작을 고정하는 테스트를 먼저 만든다.
  - 수정 범위는 로봇 시뮬레이터 없이 검증할 수 있는 파일로 제한한다. `isaaclab`, `isaacsim`, `omni`, `pxr`, `carb`, `warp`를 쓰는 파일은 제외하고 "사람 확인 필요"로 넘긴다.

## 3. 한 이슈의 처리 흐름

1. `pick`: 대기열에서 다음 이슈를 고른다.
2. `fix`: Fixer가 `night/<이슈키>` 브랜치에서 수정한다.
3. `inspect`: Inspector가 테스트와 분석 결과를 확인한다.
4. `record`: 결과를 로그와 상태 파일에 남긴다.

반려되면 1회만 재시도하고, 다시 실패하면 "사람 확인 필요"로 넘긴다.

두 에이전트는 Omega의 `SubagentSupervisor`와 `createShellSubagentProfile`로 `tirion --prompt`를 하위 에이전트로 실행한다. 모델은 Tirion에 로그인된 플랜을 쓰고, 별도 API 키는 쓰지 않는다. Inspector는 읽기 전용(`--mode ask`)으로 실행하고, 테스트와 변경 범위 검사는 일반 코드로 한다.

## 4. 강제 종료 후 복구

- Omega의 `AgentWorkflowRunner`에 `onEvent` 저장 함수를 넘겨 `workflow.checkpointed` 이벤트마다 체크포인트를 파일로 저장한다. 임시 파일에 쓴 뒤 이름을 바꿔 저장 중 종료에도 이전 파일이 남게 한다.
- 시작할 때 체크포인트가 있으면 `runner.resume(workflow, input, { checkpoint })`로 이어간다.
- 종료 순간 실행 중이던 단계는 다시 실행된다. 이슈 키로 이미 끝난 커밋이 있는지 먼저 확인해 중복 작업을 막는다.
- 같은 superstep의 단계는 함께 다시 실행되므로 한 superstep에 한 단계만 둔다.
- `omega workflow run` 명령만으로는 크래시 복구가 되지 않는다. 위 방식으로 직접 실행한다.

## 5. 안전장치

- 대상 저장소의 main에 직접 커밋하거나 푸시하지 않는다.
- 이슈당 시간 제한(`--timeout`)과 하룻밤 전체 비용 상한을 둔다.
- 키와 토큰은 환경 변수로만 받고, `.env`는 커밋하지 않는다.
- `@omega` 스코프의 패키지는 설치하지 않는다. 공식 패키지는 `@future-agi/omega*`이다.

## 6. 로그와 아침 보고서

로그(`logs/night.jsonl`)는 한 줄에 사건 하나: 시각, 실행 ID, 이슈 키, 에이전트, 단계, 결과, 비용.
시작, 종료, 중단, 재개도 기록한다. 로그는 사람이 고치지 않는다.

아침 보고서(`reports/YYYY-MM-DD.md`) 순서:
1. 한 줄 요약
2. 고친 것 (브랜치 링크)
3. 실패한 것과 이유
4. 사람이 결정할 것
5. 중단과 재개 기록, 총비용

## 7. 일정

| 날짜 | 완료 기준 |
|---|---|
| 12/19 | 설치, 저장소 2개, SonarQube 연결, 프롬프트 1 완료 |
| 12/20 | 이슈 1건을 처음부터 끝까지 처리 |
| 12/21 | 강제 종료 테스트 통과, 1시간 시험 실행 |
| 12/22 밤 | 6시간 이상 무인 실행 (손대지 않기, 맥 절전 끄기) |
| 12/23 | 영상, README, 피드백 폼, 제출 |

12/21 밤에 준비가 되면 그날 먼저 돌려 하루를 벌어 둔다.

## 8. Tirion에 넣을 프롬프트

한 번에 하나씩 넣고, 결과를 확인하고 커밋한 뒤 다음으로 간다.

**프롬프트 1: 뼈대**
> /build Read PLAN.md. Set up the TypeScript project structure for this plan using @future-agi/omega-core and @future-agi/omega-sdk. Never install anything from the @omega npm scope. Check the installed packages' real types before using any API. Implement only the issue queue, the state file and the JSONL logger, with unit tests. Do not build the agents yet. Run the tests and show me the result.

**프롬프트 2: 이슈 1건 처리**
> /build Read PLAN.md sections 3 and 5. Implement the Fixer and Inspector agents and the pick, fix, inspect, record workflow for a single issue. Fixer must call `tirion --prompt` with --cd, --timeout and --format result-json in a separate git worktree. Never touch the target repo's main branch. Add a dry-run mode with a fake issue and test it.

**프롬프트 3: 크래시 복구**
> /build Read PLAN.md section 4. Add file checkpoints and resume with AgentWorkflowRunner. Write an automated test that kills the process with SIGKILL during the fix step, restarts it, and proves that finished steps do not run again and no duplicate commit is created.

**프롬프트 4: 밤샘 실행과 보고서**
> /build Read PLAN.md sections 5 and 6. Add the overnight loop with a minimum run time, a total cost limit and graceful shutdown, then the morning report. The report must state failures honestly and use only data from the log. Add a one-command start script.

**프롬프트 5: 제출 준비**
> /build Write an English README: what the agents do, architecture, how to run, how to run the pull-the-plug test, and the AI tools used. State that Tirion was the main build tool and that Claude was used for planning. Then fix any SonarQube issues on main without changing the quality gate.

## 9. 제출 체크리스트

- [ ] 공개 저장소, 라이선스, README (사용한 AI 도구 명시)
- [ ] SonarQube Cloud 링크, main 품질 게이트 통과
- [ ] 연속 6시간 이상 무인 실행 로그
- [ ] 3분 이하 영상: Tirion 개발, 에이전트 작동, 강제 종료 테스트
- [ ] Tirion·Omega 피드백 폼
- [ ] (선택) X·LinkedIn 글: Night Shift 언급, Sonar·Future AGI·WeMakeDevs 태그
