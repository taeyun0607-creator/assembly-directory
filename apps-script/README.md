# 회사망용 구글 웹앱 설정 가이드

회사 업무망에서는 GitHub가 막혀 있어서, 같은 검색기를 **구글 Apps Script 웹앱**(`script.google.com` 주소)으로도 띄웁니다.

## 어떻게 동작하나요

```
[GitHub Actions, 매일 새벽 4시]
   국회 API 호출 → data.json 갱신 → 구글 시트에 써 넣기 (서비스 계정)
                                          │
[Apps Script 웹앱]                         ▼
   시트(members / meta / html 탭)만 읽어서 검색 화면을 보여줌
```

- 국회 API는 **GitHub Actions만** 부릅니다. Apps Script는 외부 주소를 전혀 부르지 않아서, 예전처럼 배포가 막히지 않습니다.
- 화면(`index.html`)도 시트의 `html` 탭에 같이 들어갑니다. 그래서 `index.html`을 고쳐서 main에 올리면 웹앱 화면도 몇 분 안에 바뀌고, **다시 배포할 필요가 없습니다.**
- 시크릿을 아직 넣지 않았으면 시트 동기화 단계는 경고만 남기고 건너뜁니다. 기존 GitHub 페이지는 그대로 동작합니다.

## 한 번만 하면 되는 설정 (약 15분)

> 회사 계정(Google Workspace)은 관리자 정책 때문에 공유·배포가 막힐 수 있어서, **개인 Gmail 계정**으로 하는 것을 권장합니다. (추측: 회사 정책에 따라 다름)

### 1. 구글 시트 만들기

1. [sheets.new](https://sheets.new) 에서 빈 시트를 만들고 이름을 `국회 통합 검색기 데이터` 정도로 바꿉니다.
2. 주소창의 `https://docs.google.com/spreadsheets/d/`**`여기 긴 문자열`**`/edit` 부분을 복사해 둡니다. 이게 **시트 ID**입니다.

탭은 직접 만들지 않아도 됩니다. 첫 동기화 때 `members`, `meta`, `html` 탭이 자동으로 생깁니다.

### 2. 서비스 계정 만들기 (GitHub가 시트에 쓸 때 쓰는 계정)

1. [Google Cloud 콘솔](https://console.cloud.google.com/projectcreate)에서 새 프로젝트를 만듭니다. (이름 예: `assembly-directory`)
2. [Google Sheets API 사용 설정](https://console.cloud.google.com/apis/library/sheets.googleapis.com) 페이지에서 방금 만든 프로젝트를 고르고 **사용**을 누릅니다.
3. [서비스 계정](https://console.cloud.google.com/iam-admin/serviceaccounts) 페이지 → **서비스 계정 만들기** → 이름 입력 (예: `sheet-writer`) → **완료**. 역할(권한)은 아무것도 주지 않아도 됩니다.
4. 만든 서비스 계정을 클릭 → **키** 탭 → **키 추가 → 새 키 만들기 → JSON** → JSON 파일이 다운로드됩니다.
5. 서비스 계정 이메일(`sheet-writer@프로젝트ID.iam.gserviceaccount.com` 모양)을 복사합니다.

> 이 JSON 파일은 비밀번호와 같습니다. GitHub 시크릿에 넣은 뒤에는 PC에서 지워도 됩니다.

### 3. 시트를 서비스 계정에 공유

1. 1번에서 만든 시트 → 오른쪽 위 **공유**
2. 서비스 계정 이메일을 넣고 권한을 **편집자**로 → 알림 보내기 체크 해제 → **공유**

### 4. GitHub에 시크릿 2개 등록

저장소의 **Settings → Secrets and variables → Actions → New repository secret** 에서:

| 이름 | 값 |
|---|---|
| `GOOGLE_SERVICE_ACCOUNT_KEY` | 다운로드한 JSON 파일 내용 **전체** (메모장으로 열어 통째로 복사) |
| `GOOGLE_SHEET_ID` | 1번에서 복사한 시트 ID |

### 5. 첫 동기화 실행

1. 저장소 **Actions** 탭 → **Update Assembly Data** → **Run workflow**
2. 끝나면 로그 마지막에 `구글 시트 동기화 완료 (의원 ○○○명, ...)` 가 보여야 합니다.
3. 시트를 열어 `members`, `meta`, `html` 탭에 내용이 들어왔는지 확인합니다.

### 6. Apps Script 웹앱 만들기

반드시 **그 시트 안에서** 만들어야 합니다. (그래야 이 시트 하나에만 권한이 걸립니다.)

1. 시트 메뉴 **확장 프로그램 → Apps Script**
2. 기본으로 있는 `Code.gs` 내용을 지우고, 이 폴더의 [`Code.gs`](./Code.gs) 내용을 붙여 넣습니다.
3. 왼쪽 **⚙️ 프로젝트 설정** → **"편집기에서 'appsscript.json' 매니페스트 파일 표시"** 체크
4. 편집기로 돌아가 `appsscript.json`을 열고, 이 폴더의 [`appsscript.json`](./appsscript.json) 내용으로 바꿉니다.
5. 💾 저장
6. 오른쪽 위 **배포 → 새 배포** → 톱니바퀴에서 **웹 앱** 선택
   - 실행 사용자: **나**
   - 액세스 권한이 있는 사용자: **모든 사용자** (회사 PC에서 구글 로그인 없이 열 수 있게)
7. **배포** → 권한 승인 창이 뜹니다.
   - 요청 권한은 "이 스프레드시트 보기 및 관리" **하나뿐**이어야 정상입니다. (외부 서비스 연결 권한은 없습니다)
   - "Google에서 확인하지 않은 앱" 경고가 나오면 **고급 → (프로젝트 이름)(으)로 이동** 을 누릅니다. 본인이 만든 스크립트라 나오는 정상 경고입니다.
8. 나온 **웹 앱 URL** (`https://script.google.com/macros/s/.../exec`)이 회사에서 쓸 주소입니다. 북마크해 두세요.

## 그 다음부터는

| 상황 | 할 일 |
|---|---|
| 매일 의원 정보 갱신 | 없음. 새벽 4시에 자동으로 시트까지 반영 |
| `index.html` 수정 (연락처 등) | main에 올리기만 하면 됨. **Sync Google Sheet** 워크플로가 자동 반영 |
| `Code.gs` 수정 (드물게) | Apps Script에 붙여 넣은 뒤 **배포 → 배포 관리 → ✏️ → 버전: 새 버전 → 배포**. 주소는 그대로 |
| 지금 바로 다시 반영 | Actions → **Sync Google Sheet** → Run workflow |

## 문제가 생기면

- **Actions 로그에 `시트 접근 실패 (HTTP 403/404)`**: 시트 ID가 맞는지, 3번 공유를 했는지 확인하세요.
- **`구글 인증 실패`**: `GOOGLE_SERVICE_ACCOUNT_KEY`에 JSON 전체를 넣었는지 확인하세요. 키를 지웠다면 새로 만들어 다시 넣으면 됩니다.
- **웹앱에 "아직 시트에 데이터가 없습니다"**: 5번 첫 동기화가 성공했는지 확인하세요.
- **웹앱 위쪽에 "Google이 아닌 사용자가 만든 앱" 안내줄**: Apps Script 웹앱에 항상 붙는 표시라 정상입니다.
