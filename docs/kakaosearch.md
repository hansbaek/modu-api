# 톡톡박사 웹검색 MCP v1.0

`kakaosearch`는 기본 설정에서 로컬 APIBond의 `http://127.0.0.1:18180/v1/chat/completions`로 요청을 보낸다. `MODU_DIRECT=1`이면 로컬 서버의 `http://127.0.0.1:18765/cluster/v1/chat/completions`를 직접 호출한다. 두 경로 모두 모델은 `kakao`로 고정한다. 서버는 요청마다 환경변수 `MODU_TOKEN_FILE`이 가리키는 파일을 읽고 `X-Modu-Token` 헤더에 토큰을 넣는다. 검색어는 톡톡박사 대화 기록에 남을 수 있다.

```json
{"query":"AI 관련 보도자료","max_results":3,"published_on":"today"}
```

`query`는 공백만 있는 문자열을 제외한 1~2,000자다. `max_results`는 1~10 사이의 정수이며 기본값은 5다. 선택 인자 `published_on`은 한국 시간 기준 `today` 또는 `YYYY-MM-DD` 형식의 날짜다. 날짜를 지정하면 모델이 보고한 `published_at`이 일치하는 결과만 남긴 뒤 중복 URL을 제거하고 순위를 매긴다.

| 응답 필드 | 값과 해석 |
|---|---|
| `provider`, `model`, `reasoning_effort` | `"modu-kakao"`, `"kakao"`, `null` |
| `search_verified` | 항상 `false`. API는 검색 실행 기록과 출처 카드를 제공하지 않는다. |
| `search_queries` | 실제 검색어를 알 수 없어 항상 빈 배열 |
| `searched_at` | 성공 응답을 만든 UTC 시각. 오류 시 `null` |
| `results` | 톡톡박사가 답변에 쓴 제목, URL, 요약, 게시일과 서버가 매긴 순위. 서버는 원문을 열지 않는다. |

톡톡박사가 검색을 실행했다고 답하고 결과 형식이 맞으면 성공이다. 조건에 맞는 결과가 없어도 성공 응답에 빈 배열을 담는다. 도구는 요청을 한 번씩 순서대로 처리한다. 대기를 포함한 제한 시간은 180초다. 시간 초과나 취소 후에도 브라우저에 질문이 남을 수 있어 자동으로 재시도하지 않는다.

| 오류 코드 | 확인할 항목 |
|---|---|
| `INVALID_ARGUMENT` | 검색어, 건수, 날짜, 추가 인자 |
| `TOKEN_UNAVAILABLE`, `AUTH_FAILED` | 토큰 파일의 절대 경로와 읽기 권한, 클러스터 토큰 유효 여부 |
| `UPSTREAM_BUSY`, `UPSTREAM_UNAVAILABLE` | 앞선 요청, 호출 한도, APIBond, modu-api, Chrome 확장 연결과 로그인 상태 |
| `TIMEOUT`, `INCOMPLETE_RESPONSE` | 응답 지연 또는 중단. 재시도 전 대화 기록 확인 |
| `SEARCH_NOT_PERFORMED` | 톡톡박사가 웹검색을 실행하지 못했다고 응답 |
| `INVALID_RESPONSE`, `OUTPUT_TOO_LARGE` | 응답 형식 오류 또는 512 KiB 초과 |
| `INTERNAL_ERROR` | 예기치 않은 서버 오류 |

서버가 공개하는 [입력 스키마](../mcp/schemas/kakaosearch.input.schema.json)와 [출력 스키마](../mcp/schemas/kakaosearch.output.schema.json)는 `uv run --directory mcp --locked python scripts/export_schemas.py`로 갱신한다.

## 실제 검색 시험

저장소 루트에서 다음 명령을 실행하면 톡톡박사에 질문 한 건을 보낸다. 아래 예제는 로컬 서버에 직접 연결한다. APIBond를 쓰려면 새 PowerShell 창에서 `MODU_DIRECT` 설정을 생략한다. 결과는 Git에서 제외한 `mcp/artifacts/kakaosearch-smoke.json`에 저장한다.

```powershell
$env:MODU_TOKEN_FILE = (Resolve-Path -LiteralPath .\.cluster-token -ErrorAction Stop).Path
$env:MODU_DIRECT = "1"
uv run --directory mcp --locked python scripts/smoke.py --published-on today "오늘 발표된 AI 뉴스"
```
