# 모두의 AI 로컬 API와 톡톡박사 웹검색 MCP

로그인한 Chrome에서 에이닷올, 톡톡박사, 이음큐브 공공에 질문을 보내고 답변을 JSON으로 받는다. 같은 PC에서 명령줄, Python, OpenAI Chat Completions 형식을 지원하는 앱으로 호출한다.

- [톡톡박사 웹검색 MCP](#톡톡박사-웹검색-mcp)는 검색 결과를 제목, URL, 요약, 게시일, 순위로 나눠 반환한다.
- 서버 주소는 `http://127.0.0.1:18765/v1`이다. Chrome을 켜 두고 사용할 서비스에 로그인해야 한다.
- `request_id`가 같으면 같은 대화를 이어 간다. 서비스가 같아도 ID가 다르면 별도 탭에서 동시에 처리한다.
- 이 프로젝트는 브라우저 화면을 조작하는 비공식 도구다. 계정의 이용 조건과 한도가 그대로 적용되며 전송한 질문과 이미지는 서비스에 기록될 수 있다.

[설치와 첫 실행](#설치와-첫-실행) · [PowerShell](#powershell에서-http로-호출) · [Python SDK](#openai-형식으로-호출) · [이미지](#이미지-보내기) · [클러스터 인증](#클러스터-인증) · [동작 원리](#동작-원리) · [오류 해결](#연결과-오류) · [실측 결과](docs/test-report.md)

| model | 서비스 | 사이트 |
| --- | --- | --- |
| `adot` | 에이닷올 | [새 대화](https://all.adot.ai/modu/home) |
| `kakao` | 톡톡박사 | [새 채팅](https://ai4all.kakao.com/) |
| `goover` | 이음큐브 공공 | [새 대화](https://modu.goover.ai/) |

이음큐브 공공은 공공 서비스 질문에 맞춰져 있다. 피보나치 함수 작성을 요청한 시험에서는 일반 대화로 이동하라는 안내가 돌아왔다.

## 설치와 첫 실행

아래 명령은 Windows PowerShell 기준이다. 같은 PC에 [Node.js](https://nodejs.org/) 22 이상과 Chrome 120 이상이 필요하다. 서버는 Node.js 내장 모듈만 사용한다. 웹검색 MCP에는 Python 3.11 이상과 uv가 필요하다. 채팅 API만 쓴다면 Node.js와 Chrome으로 충분하다.

### 1. 저장소 내려받기

저장소를 읽을 권한이 있는 GitHub 계정으로 로그인한다. GitHub CLI를 사용한다면 `gh auth status`로 계정을 확인하고, 로그인 전에는 `gh auth login`을 실행한다.

```powershell
gh repo clone hikaMaeng/modu-api moduai
if ($LASTEXITCODE -ne 0) { throw "Clone failed" }
Set-Location -LiteralPath .\moduai -ErrorAction Stop
node --version
```

GitHub CLI가 없으면 이 저장소에서 **Code → Download ZIP**을 선택한다. 압축을 풀고 `modu.mjs`와 `extension`이 함께 있는 폴더에서 PowerShell을 연다. Chrome이 이 경로를 계속 사용하므로 설치 후에도 폴더를 유지한다.

### 2. 로컬 서버 시작

```powershell
node .\modu.mjs serve
```

서버는 처음 실행할 때 `.api-key`, `extension/connection.json`, `.cluster-token`을 생성한다. 콘솔에 확장 폴더의 절대 경로와 `http://127.0.0.1:18765/v1`이 출력되면 이 창을 열어 둔다. 일반 로컬 앱에서는 `.api-key`만 사용한다.

### 3. Chrome에 확장 설치

1. 사용할 Chrome 프로필에서 위 표의 사이트를 열고 로그인한다. 첫 이용 안내가 있으면 읽고 채팅 입력창이 보이는지 확인한다.
2. 같은 프로필의 주소창에 `chrome://extensions`를 입력한다.
3. 오른쪽 위 **개발자 모드**를 켜고 **압축해제된 확장 프로그램을 로드합니다**를 누른다.
4. 2단계에서 출력한 **`extension` 폴더**를 선택한다. 이 폴더 안에 `manifest.json`이 있어야 한다.
5. 확장 목록에서 **모두의 AI 로컬 연결**이 켜졌는지 확인한다. 여러 프로필에 설치하면 어느 계정으로 질문이 전송될지 알기 어려우므로 한 프로필에만 연결한다.

### 4. 연결 확인과 첫 질문

같은 저장소 폴더에서 PowerShell을 하나 더 열고 상태를 확인한다.

```powershell
node .\modu.mjs status
```

```json
{"connected":true,"sessions":true,"parallel":true,"busy":[]}
```

`connected`는 확장과 서버의 연결 상태다. `sessions`와 `parallel`은 각각 대화 재사용과 병렬 요청 지원 여부다. 처리 중인 요청이 없으면 `busy`가 비어 있다. 이 값만으로 각 사이트의 로그인 상태까지 알 수는 없다.

다음 명령은 실제 계정에 한 건을 전송한다. 사용하려는 서비스에 맞춰 첫 번째 인자를 바꾼다. 답변이 올 때까지 자동으로 열린 작업 탭을 누르지 않는다.

```powershell
node .\modu.mjs ask kakao "정부24가 무엇인지 한 문장으로 설명해 줘."
```

백그라운드 탭이 열렸다가 닫히고 터미널에 답변이 나오면 설치가 끝난다. 평소에는 Chrome과 `node .\modu.mjs serve`만 실행한다. 종료할 때는 서버 창에서 Ctrl+C를 누른다.

## 톡톡박사 웹검색 MCP

Chrome에서 톡톡박사에 로그인하고 위 단계에서 `node .\modu.mjs status`의 `connected`가 `true`인지 확인한다. 저장소 루트에서 다음 명령으로 MCP 서버를 설치한다.

```powershell
uv sync --directory .\mcp --locked
```

[LM Studio용 JSON](mcp/examples/kakaosearch.mcp.json)이나 [Codex용 TOML](mcp/examples/kakaosearch.config.toml)에서 `C:/path/to/moduai`를 저장소의 절대 경로로 바꾼다. 기존 클라이언트 설정에 `kakaosearch` 항목만 추가한다. `MODU_TOKEN_FILE`에는 서버가 만든 `.cluster-token`의 경로를 적는다. 토큰 값은 파일에 그대로 둔다.

| 연결 방법 | 클라이언트의 `env` 설정 | 요청 주소 |
| --- | --- | --- |
| APIBond의 `kakao` 모델 경유 | 예제 그대로 사용 | `http://127.0.0.1:18180/v1/chat/completions` |
| 이 저장소의 서버로 직접 연결 | `MODU_DIRECT`를 문자열 `"1"`로 추가 | `http://127.0.0.1:18765/cluster/v1/chat/completions` |

클라이언트가 표준 입출력(stdio)으로 서버를 시작하면 도구 목록에 `kakaosearch`가 나타난다. 다음 요청은 한국 시간으로 오늘 게시됐다고 톡톡박사가 답한 자료를 세 건까지 반환한다.

```json
{"query":"오늘 발표된 AI 뉴스","max_results":3,"published_on":"today"}
```

검색어는 로그인한 톡톡박사 계정으로 전송된다. 대화 기록에 남기기 곤란한 내용은 입력하지 않는다. 확장이 읽는 답변 본문에는 검색 실행 기록과 원문 카드가 없어 `search_verified`는 항상 `false`다. 인용할 때는 원문과 게시일을 확인한다. [입출력 형식과 오류 코드](docs/kakaosearch.md)

## PowerShell에서 HTTP로 호출

저장소 폴더에서 다음 명령을 실행한다. 첫 요청은 로컬 모델 목록만 조회한다.

```powershell
$base = 'http://127.0.0.1:18765/v1'
$key = (Get-Content -LiteralPath .\.api-key -Raw -Encoding UTF8).Trim()
$headers = @{ Authorization = "Bearer $key" }
(Invoke-RestMethod -Uri "$base/models" -Headers $headers).data.id
```

목록에 `adot`, `kakao`, `goover`가 보이면 같은 창에서 질문을 보낸다. 한글이 깨지지 않도록 JSON 본문을 UTF-8 바이트로 변환한다.

```powershell
$body = @{
    model = 'adot'
    request_id = 'lesson-01'
    messages = @(@{ role = 'user'; content = '피보나치 수열을 두 문장으로 설명해 줘.' })
    stream = $false
    n = 1
} | ConvertTo-Json -Depth 8
$params = @{
    Uri = "$base/chat/completions"
    Method = 'Post'
    Headers = $headers
    ContentType = 'application/json; charset=utf-8'
    Body = [Text.Encoding]::UTF8.GetBytes($body)
    TimeoutSec = 200
}
$result = Invoke-RestMethod @params
$result.choices[0].message.content
$result | Select-Object model, request_id, session_reused
```

처음 쓰는 ID라면 `session_reused`가 `False`다. 위 코드에서 `content`만 바꾸고 `$body`부터 다시 실행하면 이전 대화에 질문이 추가되고 `True`가 나온다.

## OpenAI 호환 앱 설정

| 앱 설정 | 입력값 |
| --- | --- |
| API 유형 | Chat Completions |
| Base URL | `http://127.0.0.1:18765/v1` |
| 전체 요청 주소를 요구하는 앱 | `http://127.0.0.1:18765/v1/chat/completions` |
| API Key | 같은 폴더에서 `node .\modu.mjs key`로 확인한 로컬 키 |
| Model | `adot`, `kakao`, `goover` 중 하나 |
| Streaming / Tools / 자동 재시도 | 끄기 |
| 타임아웃 | 텍스트 200초 권장. 외부 이미지 여러 장은 240초 권장 |

앱이 `/v1/responses`만 지원하거나 `temperature`, `max_tokens` 등 미지원 옵션을 항상 붙이면 호출에 실패한다. 웹페이지에서 직접 호출하는 방식은 차단한다. 앱이 매번 달라지는 `X-Request-ID`를 자동으로 보낸다면 매번 새 대화가 열린다. 대화를 이어 가려면 대화별로 고정한 ID를 사용한다.

## 대화 이어가기

```powershell
node .\modu.mjs ask kakao --request-id A "여행지는 부산으로 정했어."
node .\modu.mjs ask kakao --request-id B "여행지는 제주로 정했어."
node .\modu.mjs ask kakao --request-id A "여행지가 어디였지?"
```

세 번째 질문은 첫 번째 질문이 있는 부산 대화에 추가된다. 같은 ID로 `adot`을 호출하면 에이닷올에서 별도 대화가 시작된다.

- `POST /ask`와 `POST /v1/chat/completions` 모두 JSON의 `request_id` 또는 HTTP 헤더 `X-Request-ID`를 받는다. 두 값을 함께 쓴다면 같아야 한다. ID는 앞뒤 공백 없는 문자열로 1~128자이며 대소문자를 구별한다. 한글 ID는 JSON에 넣는다.
- 응답의 `id`는 호출마다 달라진다. ID를 지정한 경우 `request_id`와 기존 대화 재사용 여부인 `session_reused`도 응답에 포함된다. 같은 요청을 반복하면 그 대화에 질문이 한 번 더 추가된다.
- 첫 호출에서는 이전 텍스트 메시지를 한 질문으로 합친다. 이어지는 호출에서는 마지막 `user` 메시지만 보낸다. 사이트에 남아 있는 과거 메시지와 첨부파일은 다시 보내지 않는다.
- 서버를 재시작해도 같은 폴더와 키를 사용하면 대화가 이어진다. 로그인 계정이 바뀌거나 사이트에서 대화를 삭제해 기존 대화가 열리지 않으면 중단한다. 새로 시작할 때는 다른 ID를 사용한다.

## Python에서 호출

서버와 같은 폴더에서 실행하는 예다. Python 표준 라이브러리만 쓴다.

```python
import json
from pathlib import Path
from urllib.request import Request, urlopen

key = Path(".api-key").read_text(encoding="utf-8").strip()

def ask(model, prompt, request_id):
    req = Request(
        "http://127.0.0.1:18765/ask",
        data=json.dumps({"model": model, "prompt": prompt, "request_id": request_id}).encode("utf-8"),
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    with urlopen(req, timeout=190) as response:
        return json.load(response)["answer"]

print(ask("goover", "정부24에서 주민등록등본을 발급받는 방법은?", "docs-01"))
```

## 같은 서비스에 동시에 질문하기

위의 `ask` 함수를 그대로 사용한다. 두 요청을 모두 제출한 뒤에 결과를 기다린다.

```python
from concurrent.futures import ThreadPoolExecutor

with ThreadPoolExecutor(max_workers=2) as pool:
    a = pool.submit(ask, "kakao", "부산의 해변 두 곳을 추천해 줘.", "trip-A")
    b = pool.submit(ask, "kakao", "제주의 오름 두 곳을 추천해 줘.", "trip-B")
    print("trip-A", a.result())
    print("trip-B", b.result())
```

같은 `model` 안에서 `request_id`가 다르면 확장 프로그램이 대화마다 별도 탭을 연다. 같은 대화에 질문을 이어서 보낼 때는 앞선 호출이 끝날 때까지 기다린다. ID를 생략한 요청은 서비스별로 한 번에 하나만 받으며, ID를 지정한 요청과는 동시에 처리한다.

톡톡박사에서 새 ID 두 개를 동시에 받으면 첫 대화의 주소를 저장한 뒤 다음 대화를 연다. 이때 첫 답변이 끝날 때까지 기다리지는 않는다. 이미 주소를 저장한 대화는 바로 연다.

성공 응답의 `X-Modu-Submitted-At-Ms`와 `X-Modu-Completed-At-Ms`는 확장 프로그램이 전송과 답변 완료를 확인한 시각이다. 단위는 Unix 밀리초다. 두 요청의 완료 시각 중 빠른 값에서 전송 시각 중 늦은 값을 빼면 두 대화가 겹친 시간이 나온다. 양수이면 두 질문을 모두 전송한 시점에 양쪽 모두 답변을 기다리고 있었다. 서비스 내부 모델의 실행 시간은 측정하지 않는다.

## OpenAI 형식으로 호출

Python 3.11 이상을 권장한다. 저장소 폴더에서 가상 환경을 만들고 시험에 사용한 SDK 버전을 설치한다. 이미 Python 환경을 준비했다면 그 환경에 `openai`를 설치해도 된다.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install openai==3.71.0
```

아래 코드를 저장소 폴더의 `example.local.py`로 저장하고 `.\.venv\Scripts\python.exe .\example.local.py`로 실행한다. SDK가 제공하는 `extra_body`에 이 서버의 확장 필드인 `request_id`를 넣는다. 헤더로 보낼 때는 그 줄을 `extra_headers={"X-Request-ID": "sdk-01"},`로 바꾼다.

```python
from pathlib import Path
from openai import OpenAI

client = OpenAI(
    api_key=Path(".api-key").read_text(encoding="utf-8").strip(),
    base_url="http://127.0.0.1:18765/v1",
    timeout=240,
    max_retries=0,
)
result = client.chat.completions.create(
    model="adot",
    extra_body={"request_id": "sdk-01"},
    messages=[{"role": "user", "content": "한글날의 유래를 두 문장으로 알려 줘."}],
)
print(result.choices[0].message.content)
```

## 이미지 보내기

앞 예시에서 `client`를 만든 뒤 `result =`부터 아래 코드로 교체한다. `sample.png`도 저장소 폴더에 둔다. 이미지 파일은 클라이언트에서 읽어 `data:` URL로 넣는다. Base64로 인코딩한 데이터와 이미지 형식이 일치해야 한다.

```python
import base64

encoded = base64.b64encode(Path("sample.png").read_bytes()).decode("ascii")
image_url = "data:image/png;base64," + encoded

result = client.chat.completions.create(
    model="kakao",
    extra_body={"request_id": "image-01"},
    messages=[{
        "role": "user",
        "content": [
            {"type": "text", "text": "사진에서 보이는 내용을 설명해 줘."},
            {"type": "image_url", "image_url": {"url": image_url}},
        ],
    }],
)
print(result.choices[0].message.content)
```

`image_url` 변수에 공개 HTTPS 이미지 주소를 넣어도 된다. 로컬 서버가 이미지를 내려받으므로 해당 서버에 요청이 남는다. 공개 IPv4와 기본 HTTPS 포트만 허용한다. 리디렉션, 내부망 주소, 로컬 파일 경로는 받지 않는다.

| 서비스 | 요청 한 건의 이미지 상한 |
| --- | --- |
| 에이닷올 | 4장 |
| 톡톡박사 | 1장 |
| 이음큐브 공공 | 첨부 메뉴가 없어 HTTP 422 반환 |

PNG, JPEG, WebP를 지원한다. 로컬 API의 크기 제한은 한 장당 5 MiB, 합계 10 MiB, JSON 본문 전체 16 MiB다. 사이트 자체 제한도 적용된다. 이미지는 마지막 `user` 메시지의 `content` 배열에 넣는다. 텍스트 없이 이미지만 넣으면 '첨부한 이미지를 설명해 주세요.'를 덧붙인다. 다음 질문에 같은 `request_id`를 쓰면 같은 대화가 열린다. 모델이 과거 이미지를 얼마나 참조하는지는 서비스에 달려 있다.

## API 경로

| 경로 | 입력과 결과 |
| --- | --- |
| `GET /health` | 확장 연결 상태 `connected`, 세션과 이미지 지원 여부 `sessions`, 병렬 지원 여부 `parallel`, 처리 중인 요청마다 서비스 이름을 표시하는 `busy` |
| `GET /v1/models` | 세 서비스의 모델 ID |
| `POST /ask` | `model`과 `prompt`를 보내면 `answer`에 본문 반환 |
| `POST /v1/chat/completions` | `model`과 `messages`를 보내면 `choices[0].message.content`에 본문 반환 |

위 네 경로에 `Authorization: Bearer <로컬 키>`가 필요하다. POST 본문은 JSON으로 보낸다. 명령줄에서는 `node .\modu.mjs ask adot "질문"`처럼 호출한다.

## 클러스터 인증

같은 PC의 APIBond 같은 중계 프로그램은 별도 경로와 토큰을 사용한다. 서버는 계속 `127.0.0.1:18765`에서만 요청을 받는다. 클러스터 경로를 추가해도 네트워크에 포트가 열리지는 않는다.

| 경로 | 인증과 응답 |
| --- | --- |
| `GET /cluster/health` | 인증 없이 확장 연결 여부만 조회. 연결 시 200과 `{"connected":true}`, 미연결 시 503과 `{"connected":false}` |
| `POST /cluster/v1/chat/completions` | `X-Modu-Token` 헤더 한 개가 필수. 본문과 응답 형식은 로컬 Chat Completions와 동일 |

1. `node .\modu.mjs serve`를 실행한다. 이전 설치본에는 서버 시작 시 `.cluster-token`이 생긴다. 토큰은 32바이트 난수를 64자리 16진수로 저장한 값이다.
2. 중계 프로그램의 상태 확인 주소를 `http://127.0.0.1:18765/cluster/health`로 지정한다. 이 경로는 사이트별 로그인 상태를 검사하지 않는다.
3. 채팅 요청을 `http://127.0.0.1:18765/cluster/v1/chat/completions`로 전달한다. 호출자가 보낸 `X-Modu-Token`을 한 번만 전달하고 로그에는 값을 남기지 않는다. 모든 요청에 이 헤더를 자동으로 추가하면 중계 프로그램에 접근하는 누구나 연결된 Chrome 계정으로 질문을 보낼 수 있다.
4. 아래 예제로 로컬에서 클러스터 경로를 직접 호출한다. 마지막 명령은 실제 질문 한 건을 전송한다.

```powershell
$cluster = 'http://127.0.0.1:18765/cluster'
Invoke-RestMethod -Uri "$cluster/health"
$token = (Get-Content -LiteralPath .\.cluster-token -Raw -Encoding UTF8).Trim()
$body = @{
    model = 'goover'
    request_id = 'public-info-01'
    messages = @(@{ role = 'user'; content = '정부24는 어떤 서비스를 제공하나요?' })
} | ConvertTo-Json -Depth 8
$params = @{
    Uri = "$cluster/v1/chat/completions"
    Method = 'Post'
    Headers = @{ 'X-Modu-Token' = $token }
    ContentType = 'application/json; charset=utf-8'
    Body = [Text.Encoding]::UTF8.GetBytes($body)
    TimeoutSec = 200
}
(Invoke-RestMethod @params).choices[0].message.content
```

토큰이 없거나 틀리거나 중복되면 401이 돌아온다. 로컬 Bearer 키와 클러스터 토큰은 서로 대신 쓸 수 없다. 같은 모델과 `request_id`를 사용해도 서버는 로컬과 클러스터 대화를 따로 관리한다. 클러스터 안에서는 같은 ID가 같은 대화를 가리키므로 중계 프로그램이 사용자별로 고유한 대화 ID를 지정해야 한다.

## 동작 범위

- Chat Completions에서 마지막 메시지는 `user`여야 한다. 새 대화에서 `system`, `developer`, `assistant`는 일반 텍스트로 전달된다. 텍스트 배열의 각 항목은 줄바꿈으로 잇는다. 대화 재개 시에는 마지막 질문에 적용할 지시도 마지막 `user`에 넣는다.
- 기본값은 `stream: false`와 `n: 1`이다. `image_url.detail`은 `auto`, `low`, `high`를 받지만 사이트의 이미지 처리 해상도는 바꾸지 않는다.
- 텍스트 답변 한 건만 받는다. 스트리밍, 도구 호출, 이미지 외 파일 첨부, 토큰 통계, 생성 옵션은 지원하지 않는다. 화면의 표와 서식은 일반 텍스트로 바뀐다. 본문 밖의 카드와 출처 목록은 수집하지 않는다.
- 서비스가 다르면 같은 요청 ID도 별도 대화로 처리한다. 서버는 이미지 준비가 끝나면 브라우저 응답을 최대 180초 기다린다. 클라이언트가 연결을 끊어도 이미 보낸 질문은 취소되지 않는다.
- 결제나 예약 등 실제 동작을 지시하는 질문은 보내지 않는 편이 안전하다. 스크립트는 후속 확인 버튼을 누르지 않는다.

## 연결과 오류

| 상태 | 확인할 사항 |
| --- | --- |
| 400 또는 413 | 모델명, 옵션, 빈 질문, 입력 길이 확인. 서버 상한은 UTF-16 기준 32,000자. 사이트 입력 제한도 확인 |
| 401 또는 403 | 같은 폴더의 로컬 키와 주소 `127.0.0.1` 사용 여부. 웹페이지에서 보내는 요청은 차단 |
| 404 또는 415 | `/v1/chat/completions` 경로와 `Content-Type: application/json` 확인 |
| 422 | 이음큐브 공공의 이미지 요청은 지원하지 않음. 이미지를 빼거나 다른 서비스 사용 |
| 409 | 같은 서비스와 같은 요청 ID의 앞선 호출이 끝날 때까지 대기. 별도 대화가 필요하면 다른 ID 사용 |
| 502 또는 504 | 사이트의 대화 기록을 먼저 확인. 로그인 만료, 팝업, 화면 변경, 시간 초과 여부 점검 |
| 503 | 확장 아이콘을 누른 다음 `status` 확인. 서버 폴더와 Chrome에 등록한 확장 폴더가 같은 설치본인지 확인 |

답변이 올 때까지 백그라운드 탭을 선택하지 않는다. 오류 응답은 `error.message`, `error.type`, `error.param`, `error.code`와 `x-should-retry: false` 헤더를 포함한다. 연결이 끊기면 이 헤더를 받지 못할 수 있으므로 클라이언트에서도 자동 재시도를 끈다. 화면 구조가 바뀌면 `extension/page.js`에서 각 서비스의 입력란과 답변 선택자를 수정하고 Chrome 확장 관리 화면에서 새로고침한다.

## 키와 권한

로컬 API 키는 `.api-key`, 클러스터 토큰은 `.cluster-token`, 서버와 확장 프로그램 간 서명 키는 `extension/connection.json`에 저장한다. `.sessions.json`에는 대화를 구분하는 HMAC 값과 사이트 대화 ID가 남는다. 이 네 파일이나 실행 후의 폴더 전체를 공유하지 않는다. 배포용 ZIP에는 키가 없다.

확장 프로그램은 세 사이트와 로컬 서버에 접근한다. 사이트의 쿠키나 로그인 토큰을 읽거나 내보내지 않는다. 로컬 서버는 질문과 답변을 파일로 기록하지 않는다. 사용을 마친 뒤에는 서버를 종료한다. 자동 재연결까지 끄려면 Chrome 확장 관리 화면에서 확장을 비활성화한다.

## 동작 원리

```mermaid
sequenceDiagram
    participant App as 로컬 앱
    participant API as Node.js 서버
    participant Ext as Chrome 확장
    participant Tab as 사이트 대화 탭
    Ext->>API: 서명한 작업 조회 요청
    App->>API: 모델, 메시지, 선택한 대화 ID
    API->>API: 인증, 입력 검증, 세션 조회
    API-->>Ext: 작업 ID, 질문, 이미지, 대화 주소
    Ext->>Tab: 새 탭에서 입력 및 전송
    opt 새 대화에 request_id 지정
        Ext->>API: 새로 열린 대화 주소의 ID 저장
    end
    Tab-->>Ext: 새 답변 본문과 완료 표시
    Ext->>Tab: 작업 탭 닫기
    Ext->>API: 작업 ID, 답변, 측정 시각
    API-->>App: JSON 응답
```

1. [modu.mjs](modu.mjs)가 로컬 키를 확인한다. 모델명과 `request_id`를 묶어 HMAC을 계산하고 기존 대화 주소를 찾는다. 같은 대화에서 이미 처리 중인 요청이 있으면 409를 반환한다.
2. [images.mjs](images.mjs)는 이미지 수, 크기, 파일 형식과 URL을 검사한다. 하나라도 실패하면 질문 전체를 중단한다.
3. [worker.js](extension/worker.js)가 서버에서 작업을 받아 현재 프로필의 백그라운드 탭을 연다. 서버와 확장은 작업과 결과에 서명한다. 매번 새로 만든 작업 ID로 응답을 구분하므로 나중에 보낸 요청이 먼저 끝나도 된다.
4. [page.js](extension/page.js)는 전송 전 입력창과 기존 대화 수를 확인한다. 작성 중인 내용이 있거나 첨부 미리보기가 나타나지 않으면 전송하지 않는다. 전송 후에는 새 질문에 연결된 본문과 사이트별 완료 표시를 찾는다.
5. 확장은 본문이 1.3초 이상 바뀌지 않고 완료 표시가 보일 때 답변을 반환한다. 이때 사용자가 직접 선택했거나 고정한 작업 탭은 자동으로 닫지 않는다.

## 업데이트와 재연결

Git으로 설치했다면 진행 중인 질문이 끝나고 `busy`가 빈 배열이 된 뒤 서버 창에서 Ctrl+C를 누른다. 저장소 폴더에서 아래 명령을 실행한다.

```powershell
git pull --ff-only
if ($LASTEXITCODE -ne 0) { throw "Update failed" }
node .\modu.mjs serve
```

ZIP으로 설치했다면 같은 위치에 새 소스 파일을 덮어쓴다. `.api-key`, `.cluster-token`, `extension/connection.json`, `.sessions.json`은 그대로 둔다. 폴더를 옮기면 Chrome에 새 위치를 등록해야 한다.

`chrome://extensions`에서 **모두의 AI 로컬 연결** 카드의 새로고침 버튼을 누른다. 다른 터미널에서 `node .\modu.mjs status`로 연결을 확인한다. 서버만 재시작했다면 확장 아이콘을 누르거나 다음 자동 연결까지 약 30초 기다린다.

## 실제 시험 결과

세 서비스에서 기존 대화 두 개씩을 동시에 호출했다. 여섯 건 모두 HTTP 200을 받았고 질문별 예상 문구가 일치했다. 새 대화 생성과 대화 재개, 이미지 첨부, 실패한 요청과 수정 후 결과는 [시험 보고서](docs/test-report.md)에 정리했다. [TPS 원자료](docs/tps-results.json)에는 서비스별 토큰 수와 측정 시간이 들어 있다.

## 자동 시험 다시 실행하기

모의 확장과 로컬 서버로 35개 시험을 통과했다. 기존 32개 시험에 클러스터 상태 조회, 헤더 인증, 대화 분리 시험을 추가했다. 모델·역할·본문 형식 24개 조합과 잘못된 입력 48개, 이미지와 요청 크기 상한, 세션 36개의 응답 순서, 시간 초과와 재시작도 확인했다. 같은 대화에 20건을 동시에 보내면 한 건만 처리하고 19건에 HTTP 409를 반환했다. 아래 명령은 실제 대화에 질문을 보내지 않는다. Python 설정 두 줄을 빼면 SDK 시험 한 건을 건너뛴다.

```powershell
npm.cmd ci --ignore-scripts
python -m pip install openai==3.71.0
$env:MODU_TEST_PYTHON = (Get-Command python.exe).Source
npm.cmd test
```

MCP 시험은 HTTP 응답을 모의하고 실제 stdio 프로세스에서 도구 목록과 오류 응답을 확인한다.

```powershell
uv run --directory .\mcp --locked pytest -q
```

## 실제 서비스에서 TPS 재기

`python benchmark.py`는 전송할 여섯 요청을 미리 보여 준다. 아래의 `--live` 명령은 로그인한 계정으로 각 서비스에 두 건씩 보낸다. 실행 전에 대화 기록과 잔여 이용량을 확인한다. 토큰 계산용 사전이 캐시에 없으면 처음에 내려받는다.

```powershell
python -m pip install openai==3.71.0 tiktoken
python benchmark.py --live --prefix trial01
```

기본 질문은 `타입스크립트에 대해 자세히 설명하고 n번째 피보나치 수열의 값을 출력하는 함수를 작성하라`다. 다른 질문은 `--prompt "질문"`으로 지정한다. 같은 접두사를 쓰면 동일한 A와 B 대화를 이어 간다. 생략하면 실행마다 새 접두사를 만든다.

`api_tps`는 요청부터 답변 수신까지, `send_to_done_tps`는 사이트 전송부터 완료 표시까지의 초당 출력 토큰 수다. 둘 다 `o200k_base`로 환산한다. `all_responses_tps`는 안내문을 포함해 받은 모든 답변의 토큰 수를 전체 소요 시간으로 나눈다. HTTP 200이어도 원하는 답변을 받았는지는 따로 확인해야 한다. `mentions_fibonacci`는 관련 단어가 있는지만 확인한다.
