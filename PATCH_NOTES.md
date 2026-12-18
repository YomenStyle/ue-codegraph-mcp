# Patch Notes

## Unreleased
- Fix: SQLite WAL 동시 쓰기 경합(`database is locked`) 수정 (`busy_timeout` 선설정 및 쓰기 트랜잭션 `BEGIN IMMEDIATE` 전환, `closeDb` 시 캐시된 Statement 초기화)
- Fix: `macro-extractor.ts` 괄호 깊이 스캐너 도입으로 `meta=(...)`/`ClassGroup=(...)` 뒤 지정자 잘림 수정
- Fix: `symbol-extractor.ts` `#if/#ifdef` 전처리기 블록 내부 선언 및 포인터/참조/배열 필드 추출 추가, 비정상 AST 무한 루프/재귀 가드 추가
- Fix: 크로스 파일 타입 참조(`type_identifier`) 추출로 `find_references` 크로스 파일 동작 복구
- Fix: `Super::`/`Class::` 한정 호출 및 템플릿 멤버 호출(`FindComponentByClass<T>()`) 해석, `find_call_chain` 중간 경로 전체 반환
- Fix: `search_symbols` FTS5 구두점/예약어/소멸자(`~Class`) 처리 및 `kind` SQL 필터링, `search_code` 프로젝트 우선 조기 종료로 LIKE 검색 속도 개선
- Fix: Windows 경로 대소문자/슬래시 정규화(`src/utils/path.ts`), `../` include 및 세그먼트 경계 해석, 워커 크래시 시 inflight 데드락 수정, 워처 범위 변경 시 자동 재시작
- Fix: `get_blueprint_interface`(`BlueprintType` vs `Blueprintable`, `BlueprintAssignable` 델리게이트 분류), `analyze_class`/`get_class_hierarchy` 중복·정렬 개선, `ue-graph.mjs` CLI 파싱 버그, 뷰어 URL/파라미터 검증·`moduleGraph` 절단·`parse_error` 노출
- Fix: `find_ue_macros`, `find_blueprint_exposed`, `search_code` 및 CLI(`blueprint`, `code`)에서 `codebase_id` 기본값 `1` 하드코딩을 제거해 생략 시 전체 코드베이스(프로젝트 우선)를 조회하도록 수정
- Test: `test/parser.test.mjs`, `test/audit-fixes.test.mjs` 추가
- Fix: 32KB(32,768 UTF-16 단위) 초과 파일에서 `tree-sitter@0.21.1`이 `Error: Invalid argument`를 던지며 심볼이 전부 비던 문제 수정 (`parser.parse`에 `bufferSize` 전달)
- Fix: UE 5.x 매크로(`UE_DEPRECATED*`, `UE_EXPERIMENTAL`, `UE_INTERNAL`, `GENERATED_USTRUCT_BODY`, `GENERATED_IINTERFACE_BODY`, `GENERATED_UINTERFACE_BODY`, `PURE_VIRTUAL`, `PRAGMA_DISABLE/ENABLE_*`)가 클래스 본문을 `ERROR` 노드로 깨뜨리던 문제 수정
- Fix: 매크로 인자 문자열 리터럴 안의 짝 없는 괄호(예: UE 5.9 `World.h`의 `UE_DEPRECATED`)가 이후 줄을 통째로 지우던 전처리 버그 수정
- Fix: 본문 없는 전방 선언(`class`/`struct`/`enum`)이 심볼 테이블에 등록되던 문제 수정 (`symbol-extractor.ts`)
- Feature: `files.parse_error` 컬럼(스키마 v4)을 추가해 파싱 실패 사유를 기록하고 `status`/`get_index_status`에 실패 건수 표시
- Test: `test/parser.test.mjs` 추가
- Feature: 코드베이스 범위 지정 (`include_dirs` / `exclude`) - 한 코드베이스로 여러 폴더(예: `Source` + `Plugins`)를 묶어서 인덱싱
  - 경로는 항상 루트 기준 상대경로라서 Source <-> Plugins 사이의 include / 호출 / 상속 링크가 한 그래프에서 연결됨
  - CLI: `ue-graph index <root> <name> --include=Source,Plugins --exclude=**/Tests/**`
  - MCP: `init_codebase` 툴에 `include_dirs`, `exclude` 파라미터 추가 (생략하면 저장된 설정 유지, `[]`는 초기화)
  - 설정은 DB(`codebases.include_dirs`, `exclude_patterns`, 스키마 v3)에 저장되어 watcher / 재시작 후 catch-up에도 동일하게 적용
  - 범위를 좁히면 범위 밖이 된 파일은 인덱스에서 제거됨
- Fix: 경로가 겹치는 코드베이스(예: 프로젝트 전체 + `Source`만)에서 파일 조회가 다른 코드베이스의 행을 잡아 덮어쓰던 문제 수정
  - 파일 조회를 코드베이스 단위로 한정하고, `reindex_file` / watcher는 해당 파일을 가진 모든 코드베이스를 갱신
- Viewer: 화면 한글화 (표시 문구만 치환하는 레이어, 로직 변경 없음)
- Test: `test/scope.test.mjs` 추가

## v1.0.6 (2026-03-05)
- Feature: `--headers-only` 옵션 추가 (엔진 소스 인덱싱 용량 절감용)
  - CLI: `ue-graph index <path> [name] --headers-only`
  - MCP: `init_codebase` 툴에 `headers_only` 파라미터 추가
  - `.h` / `.hpp` / `.inl` 만 인덱싱, `.cpp` / `.cc` / `.cxx` 제외
  - 클래스 계층·메서드 시그니처·UE 매크로 분석은 정상 동작, 엔진 내부 호출 그래프는 미지원

## v1.0.5 (2026-03-05)
- Fix: `virtual` 키워드가 있는 포인터/참조 반환 메서드가 인덱싱에서 누락되는 버그 수정
  - 예: `virtual UObject* GetObject() override;`, `virtual AActor& GetActor() override;`
  - symbol-extractor: `extractDeclaration`에서 `pointer_declarator` / `reference_declarator` 내부의 `function_declarator`를 탐색하도록 수정

## v1.0.4 (2026-03-04)
- Fix: analyze_class가 전방 선언(forward declaration) 위치를 클래스 정의로 잘못 반환하는 문제 수정
  - symbol-extractor.js: body 없는 class_specifier(전방 선언)는 심볼 등록 제외

## v1.0.3 (2026-03-04)
- Feature: .ue-codegraph-ignore 파일 지원 추가

## v1.0.2 (2026-03-04)
- Fix: tree-sitter 32KB 버퍼 한계로 인한 "Invalid argument" 에러 수정

## v1.0.1 (2026-03-04)
- Fix: Windows에서 한글(UTF-8) 주석 파일 파싱 시 "Invalid argument" 에러 수정
