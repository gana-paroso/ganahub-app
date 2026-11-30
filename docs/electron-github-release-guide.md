# Electron 데스크톱 앱 + GitHub Releases 자동 업데이트 가이드

> 새 프로젝트를 시작할 때 Claude Code 가 먼저 읽는 **기반 기술 가이드**입니다.
> 프로그램 고유 기능은 적지 않았습니다. 구조, 빌드, 배포, 자동 업데이트, 공개 저장소 운영 방식만 담았습니다.
> 이 방식으로 실제로 운영해 본 구현은 `gana-paroso/ganahub-app` 저장소에 있습니다. 막히면 그 저장소의 같은 이름 파일을 참고하세요.
> (`src/updater.js`, `src/tray.js`, `.github/workflows/release.yml`, `scripts/check-secrets.js`, `scripts/make-icon.js`, `test/`)

`<앱이름>`, `<github계정>`, `<저장소>` 는 새 프로젝트에 맞게 바꿉니다.

---

## 1. 한눈에 보기

| 항목 | 정한 방식 |
|---|---|
| 대상 | Windows 11 데스크톱 앱, 사용자별 설치(관리자 권한 불필요) |
| 기술 | Electron + 순수 JS(프레임워크 없음) + 화면은 HTML/CSS/JS, `contextBridge` 로 연결 |
| 빌드 | `electron-builder` 의 NSIS 설치 파일 (`<앱이름>-Setup-<버전>.exe`) |
| 배포 | **버전 태그를 푸시하면** GitHub Actions 가 빌드해서 Releases 에 **초안(Draft)** 으로 올림 → 사람이 확인하고 **Publish** |
| 자동 업데이트 | `electron-updater` 가 GitHub Releases 의 `latest.yml` 을 보고 스스로 업데이트 |
| 버전 | **태그 이름이 곧 버전.** `package.json` 의 버전은 관리하지 않음(`0.0.0` 고정) |
| 저장소 | 공개 저장소. 사내 정보와 비밀값이 올라가지 않도록 검사 스크립트로 막음 |
| 코드 서명 | 하지 않음(비용). 첫 설치 때 Windows SmartScreen 경고가 뜸 |

---

## 2. 프로젝트 골격

```
main.js            창 생성, 기능(IPC) 연결, 종료 처리, 업데이트 초기화
preload.js         화면(renderer)에 노출하는 기능 (window.api)
src/               기능 코드. electron 에 의존하지 않는 순수 모듈로 나누고, electron 객체는 인자로 받는다
ui/                화면 (HTML/CSS/JS, 글꼴 포함)
test/              node:test 테스트
scripts/           check-secrets.js(공개 전 검사), make-icon.js(아이콘 생성)
build/             icon.svg, icon.ico  (설치 파일·실행 파일 아이콘)
.github/workflows/release.yml
.private/          저장소에 올리지 않는 파일(금지 목록 등). .gitignore 로 제외
```

`.gitignore` 에 최소한 넣을 것: `node_modules/`, `dist/`, `.env`, `.env.*`, `*.pem`, `*.pfx`, `*.key`, `*.log`, `.private/`, `release-notes.md`

---

## 3. Electron 앱 작성 원칙

- **보안 설정**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. 화면에서 Node API 에 직접 접근하지 못하게 하고, 쓸 기능만 `preload.js` 에서 노출합니다.
- **IPC 규약**: 메인 쪽 핸들러는 항상 `{ ok: true, data }` 또는 `{ ok: false, error }` 를 돌려주고, preload 에서 풀어서 실패하면 `Error` 로 던집니다. 화면은 `try/catch` 와 `e.message` 만 씁니다.

  ```js
  // main.js
  const handle = (channel, fn) => ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; } catch (e) { return { ok: false, error: e.message }; }
  });
  // preload.js
  const call = channel => async (...args) => { const r = await ipcRenderer.invoke(channel, ...args); if (!r.ok) throw new Error(r.error); return r.data; };
  contextBridge.exposeInMainWorld('api', { /* 쓸 기능만 */ });
  ```
- **창 이동 제한**: `setWindowOpenHandler` 로 새 창을 막고, `will-navigate` 에서 앱 화면(`ui/`) 밖으로 나가려는 이동은 막고 `http(s)` 링크만 기본 브라우저로 엽니다(`shell.openExternal`, http/https 만 허용).
- **한 번에 하나만 실행**: `app.requestSingleInstanceLock()` 로 막고, 두 번째 실행(`second-instance`)이면 기존 창을 앞으로 가져옵니다.
- **저장 위치**: `app.setPath('userData', …)` 로 정하고, 설정 파일은 그 아래 JSON 으로 둡니다. 파일을 읽고 쓰는 모듈(`store.js`)은 다음을 지킵니다.
  - 없는 파일은 기본값, **깨진 파일은 빈 값으로 덮어쓰지 말고 예외**(다음 저장 때 데이터가 사라지므로)
  - 임시 파일에 쓴 뒤 `rename` 으로 교체
  - 모르는 필드는 저장할 때 보존, 새 필드는 추가만(오래된 버전이 쓴 데이터도 읽혀야 하므로)
  - 첫 실행 때 각 파일의 `.bak` 사본을 한 번만 만듦
- **개발용 데이터 폴더**: 환경 변수(예: `<앱이름>_DATA_DIR`)로 저장 폴더를 바꿀 수 있게 하면, 실제 설정을 건드리지 않고 시험할 수 있습니다.
- **비밀번호·토큰 저장**: Windows DPAPI 로 암호화. `@primno/dpapi` 는 미리 빌드된 N-API 바이너리를 제공해서 Electron 에서 그대로 동작합니다. (또는 Electron `safeStorage`) 화면에는 원문을 보내지 않고 "등록 여부"만 보내며, 사용자가 "보기"를 눌렀을 때만 따로 가져옵니다.
- **트레이로 숨기기(선택)**: 닫기(X)를 종료가 아니라 숨김으로 바꾸려면 `before-quit`/`session-end` 에서 종료 중임을 기록하고, 그때가 아니면 `close` 를 막고 `win.hide()`. 트레이 메뉴는 "열기/종료". electron 객체를 인자로 받는 `attachTray()` 로 분리하면 가짜 객체로 테스트할 수 있습니다. (§8 의 주의점 참고)

---

## 4. package.json 핵심 설정

```jsonc
{
  "name": "<앱이름-소문자>",
  "version": "0.0.0",            // 관리하지 않는다. 배포 버전은 태그에서 정해진다
  "main": "main.js",
  "private": true,
  "license": "UNLICENSED",       // 공개 저장소라도 복제·재배포 권한을 주지 않으려면
  "scripts": {
    "start": "electron .",
    "test": "node --test \"test/*.test.js\"",
    "dist": "electron-builder --win nsis",
    "check:secrets": "node scripts/check-secrets.js"
  },
  "devDependencies": { "electron": "^45.5.0", "electron-builder": "^26.18.0" },
  "dependencies": { "electron-updater": "^6.8.11" },
  "build": {
    "appId": "com.<조직>.<앱이름>",
    "productName": "<앱이름>",
    "directories": { "output": "dist" },
    "files": ["main.js", "preload.js", "src/**", "ui/**", "build/icon.ico"],   // 트레이 아이콘을 쓰면 icon.ico 도 포함
    "npmRebuild": false,                                  // 네이티브 모듈을 소스에서 다시 빌드하지 않는다 (VS 빌드 도구가 없는 PC·CI 에서 실패 방지)
    "asarUnpack": ["node_modules/<네이티브-패키지>/**"],   // .node 파일이 있는 패키지는 asar 밖으로 푼다
    "win": { "target": "nsis", "icon": "build/icon.ico", "artifactName": "<앱이름>-Setup-${version}.exe" },
    "nsis": {
      "oneClick": false, "perMachine": false,             // 사용자별 설치: 관리자 권한 없이 설치·자동 업데이트
      "allowToChangeInstallationDirectory": true,
      "language": "1042", "createDesktopShortcut": true, "shortcutName": "<앱이름>"
    },
    "publish": [{ "provider": "github", "owner": "<github계정>", "repo": "<저장소>" }]
  }
}
```

- `perMachine: false` 가 중요합니다. 관리자 권한이 필요 없고 자동 업데이트도 조용히 됩니다.
- `publish` 의 `provider/owner/repo` 는 빌드할 때 설치된 앱 안의 `resources/app-update.yml` 로 들어가고, 앱이 이 주소로 새 버전을 찾습니다. **NSIS 타깃으로 빌드해야 생성됩니다.** (`--dir` 로 만든 폴더에는 없어서 그 빌드에서는 업데이트 확인이 오류를 냅니다.)
- 설치 파일 이름의 `${version}` 은 빌드 때의 `package.json` 버전입니다. 워크플로가 태그 버전으로 바꿔 줍니다(§5).

---

## 5. 버전과 릴리즈: 태그가 곧 버전

**원칙**
- 버전은 **태그 이름**으로만 정합니다. `package.json` 의 `version` 은 고치지 않습니다(`0.0.0`).
- 워크플로는 `v` + 숫자 3개(`v1.2.3`) 모양의 태그가 올라올 때만 동작합니다. `v1.2`, `v1.2.3-beta`, `release-1` 같은 태그는 **오류가 아니라 그냥 실행되지 않습니다.**
- 빌드 단계에서 `npm version "${GITHUB_REF_NAME#v}" --no-git-tag-version` 으로 그 빌드 안에서만 버전을 바꿉니다. 설치 파일 이름, `latest.yml`, 앱 안의 버전(`app.getVersion()`)이 모두 태그의 버전이 됩니다. 저장소에는 커밋되지 않습니다.
- 그래서 개발 실행(`npm start`)과 로컬 `npm run dist` 의 버전은 `0.0.0` 으로 보입니다. 배포용 설치 파일은 항상 태그를 올려 GitHub 에서 만듭니다.

**배포하는 순서 (사람이 하는 일)**

```powershell
git add -A
git commit -m "변경 내용 한 줄"
git push
git tag v1.0.1            # 반드시 커밋을 만든 뒤에 태그를 붙인다 (앞 커밋에 붙이면 변경이 빠진다)
git push origin v1.0.1    # 또는 git push --tags
```

1. Actions 의 `release` 가 끝나면 Releases 에 **초안(Draft)** 이 만들어집니다. 초안은 사용자 앱에 보이지 않습니다.
2. 파일 3개(`.exe`, `.exe.blockmap`, `latest.yml`)가 모두 있는지 확인합니다.
3. **Publish release**(Latest 로 설정)를 누르면 그 순간부터 설치된 앱이 새 버전을 받습니다.

**규칙**
- 이미 공개한 버전은 덮어쓰지 않습니다. 문제가 있으면 더 높은 버전을 새로 냅니다. (공개 전 초안이라면 지우고 같은 태그를 다시 올려도 됩니다)
- 공개는 버전 순서대로 합니다. "Latest" 는 버전 번호가 아니라 공개 시점 기준에 가깝습니다.
- 자동 업데이트는 **변경분 패치가 아니라 태그 시점 소스 전체로 새로 빌드한 설치 파일**을 받는 방식입니다. 여러 버전을 건너뛴 사용자도 최신 버전으로 바로 올라갑니다. 그래서 저장 파일 형식은 필드 추가만 하는 식으로 하위 호환을 지킵니다.

### GitHub Actions 워크플로 (`.github/workflows/release.yml`)

```yaml
name: release

on:
  push:
    tags: ['v[0-9]+.[0-9]+.[0-9]+']      # 버전 모양의 태그에만 반응

permissions:
  contents: write                          # 릴리즈를 만들고 파일을 올리려면 필요

jobs:
  build:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }

      - name: 공개 전 검사 (사내 정보·비밀값)          # §7. 걸리면 여기서 멈춘다
        run: node scripts/check-secrets.js
        env:
          APP_DENY_LIST: ${{ secrets.DENY_LIST }}      # 환경 변수 이름은 check-secrets.js 와 맞춘다

      - run: npm ci

      - name: 태그에서 버전 정하기                      # v1.0.1 → 1.0.1 (이 빌드 안에서만, 커밋되지 않음)
        shell: bash
        run: npm version "${GITHUB_REF_NAME#v}" --no-git-tag-version --allow-same-version

      - run: npm test

      # electron-builder 가 직접 올리면 같은 태그의 릴리즈가 여러 개 생기는 문제가 있어서, 빌드만 하고 업로드는 아래에서 한 번에 한다.
      - name: 설치 파일 빌드 (업로드 없음)
        run: npx electron-builder --win nsis --publish never

      - name: 릴리즈(초안) 한 번에 만들고 파일 3개 업로드
        shell: bash
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: |
          set -euo pipefail
          for f in dist/<앱이름>-Setup-*.exe dist/<앱이름>-Setup-*.exe.blockmap dist/latest.yml; do
            [ -f "$f" ] || { echo "빌드 결과에 $f 가 없습니다."; exit 1; }
          done
          git log -1 --format=%B > release-notes.md
          gh release create "$GITHUB_REF_NAME" \
            dist/<앱이름>-Setup-*.exe dist/<앱이름>-Setup-*.exe.blockmap dist/latest.yml \
            --draft --verify-tag --title "${GITHUB_REF_NAME#v}" --notes-file release-notes.md
```

- 초안(`--draft`)으로 올려서 사람이 확인한 뒤 공개합니다. 실수로 잘못된 버전이 사용자 PC 에 나가는 것을 막는 안전장치입니다.
- 태그 필터 `v[0-9]+.[0-9]+.[0-9]+` 는 GitHub 의 태그 필터 문법입니다. 정규식이 아니라 `+`(앞 글자 하나 이상)와 `[0-9]`(범위)를 쓰는 형태입니다.
- 경고 "Node.js 20 is deprecated"(checkout@v4, setup-node@v4)는 동작에는 영향이 없습니다. 나중에 액션 버전을 올리면 사라집니다.

---

## 6. 자동 업데이트 구현 (앱 코드)

`src/updater.js` 를 이렇게 둡니다. 확인은 앱을 켠 5초 뒤와 이후 4시간마다 합니다.

```js
const { app } = require('electron');
const { autoUpdater } = require('electron-updater');

let state = { state: 'idle' };   // idle | downloading { version, percent } | ready { version }

function init(onChange) {
  const set = s => { state = s; onChange(s); };
  if (!app.isPackaged) return;                      // 개발 실행(npm start)에서는 확인하지 않는다
  autoUpdater.autoDownload = true;                  // 받는 것은 백그라운드로
  autoUpdater.autoInstallOnAppQuit = true;          // 앱을 종료할 때 설치
  autoUpdater.on('update-available', i => { if (state.state !== 'ready') set({ state: 'downloading', version: i.version, percent: 0 }); });
  autoUpdater.on('download-progress', p => set({ state: 'downloading', version: state.version, percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', i => set({ state: 'ready', version: i.version }));
  autoUpdater.on('error', e => console.error('업데이트 확인 실패:', e.message));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 5000);
  setInterval(check, 4 * 60 * 60 * 1000);
}
const getState = () => state;
const install = () => autoUpdater.quitAndInstall(true, true);   // 화면의 "재시작하여 업데이트" 버튼
module.exports = { init, getState, install };
```

- 메인은 `updater.init(s => win.webContents.send('update', s))`, preload 는 `onUpdate`/`installUpdate` 를 노출, 화면은 맨 위에 배너("새 버전 x.y.z 받는 중 n%", 받기가 끝나면 "재시작하여 업데이트" 버튼)를 보여 줍니다. 설치 직전에는 확인창을 한 번 띄웁니다.
- 사이드바 같은 곳에 현재 버전 배지(`app.getVersion()`)를 표시하면 설치본 확인이 쉽습니다.
- 차등 다운로드는 `.blockmap` 덕분에 자동입니다(현재 설치본의 릴리즈가 지워졌으면 전체를 받음).

### 알려진 함정 (실제로 겪은 것)

| 증상 | 원인과 대응 |
|---|---|
| 공개 직후 앱을 켰는데 업데이트가 안 뜸 | 시작 5초 뒤의 확인이 GitHub 에 반영되기 전에 일어났고, 다음 확인은 4시간 뒤. **로그 파일(`update.log`)과 수동 "업데이트 확인" 버튼, 창을 다시 열 때 재확인**을 처음부터 만들어 두면 좋습니다. 급하면 앱을 완전히 종료(트레이 종료)했다가 다시 실행. |
| 트레이로 숨는 앱은 4시간마다만 확인 | 창을 닫아도 프로세스가 살아 있어 시작 확인이 다시 일어나지 않음. 창을 복원할 때 마지막 확인 후 30분 이상 지났으면 한 번 더 확인하도록. |
| `--dir` 로 빌드한 앱이 `app-update.yml` 오류 | NSIS 타깃으로 빌드할 때만 생성됨. 업데이트 동작은 설치 파일로 확인. |
| 실패해도 아무 흔적이 없음 | `autoUpdater.on('error')` 가 콘솔에만 남기므로 사용자 PC 에서는 보이지 않음. 반드시 파일 로그로. |
| 자동 업데이트가 안 되는 비공개 저장소 | 비공개 저장소의 릴리즈를 받으려면 앱에 토큰이 필요함. 권하지 않음. **공개 릴리즈 전용 저장소를 따로 두고 `publish` 가 그 저장소를 가리키게** 하는 방법이 있음. |
| 공개 후 "Latest" 가 아닌 릴리즈 | 초안/사전 릴리즈는 대상이 아님. Publish 하고 Latest 로 설정. |

**첫 자동 업데이트 검증 절차**: 첫 버전(`v1.0.0`) 설치 → 작은 변경을 넣고 `v1.0.1` 배포 → 설치된 앱을 켜고 5~10초 뒤 배너가 뜨는지, 재시작 후 버전 배지가 바뀌는지 확인.

---

## 7. 공개 저장소 원칙과 공개 전 검사

공개 저장소에 사내 정보(주소, 계정, 고객사 이름, 내부 API 구조)와 비밀값이 올라가지 않게 합니다.

- 예시와 샘플 데이터는 일반 값(`192.168.0.x`, `example`, `data\docs`)만 씁니다. 화면 시안(mock)의 샘플도 같습니다.
- **내부 API 구조처럼 공개하면 안 되는 규격은 코드에 적지 않고**, 각 PC 에만 저장하는 설정 파일(예: "연동 규격" JSON)로 분리해 앱이 읽게 합니다. 파일은 앱의 "가져오기" 버튼으로 한 번 불러옵니다. 저장소에는 항목 이름만 있고 값은 없습니다.
- `scripts/check-secrets.js` 로 푸시 전에 검사합니다(`npm run check:secrets`).
  - **일반 규칙(저장소에 포함)**: 사설 IP(샘플 대역 제외), 개인 키, GitHub 토큰
  - **금지 목록(저장소에 올리지 않음)**: 한 줄에 정규식 하나(`#` 은 주석, 대소문자 무시). `.private/deny-list.txt` 또는 환경 변수에서 읽음. 사내 도메인, 계정, 공유 경로, 고객사 이름 등.
  - 검사 대상은 `git ls-files -co --exclude-standard`(올라갈 파일 전부)와 **커밋 메시지**
  - **걸린 내용은 로그에 출력하지 않고 파일 이름·줄 번호·규칙 이름만** 출력(공개 저장소의 Actions 로그는 공개이므로)
  - 걸리면 종료 코드 1
- CI 에서도 같은 검사를 하려면 금지 목록 내용을 저장소 Secret(`DENY_LIST`)에 넣고, 워크플로에서 환경 변수로 넘깁니다. 없으면 일반 규칙만 검사합니다.
- **커밋 작성자 이메일**: 회사 이메일이 공개 커밋에 노출되지 않도록, 이 저장소에만 GitHub noreply 주소를 지정합니다.
  `git config user.email "<숫자id>+<github계정>@users.noreply.github.com"` (전역 설정은 건드리지 않음)
- 설치 파일에 코드 서명이 없으므로, Releases 에 올릴 수 있는 GitHub 계정이 곧 모든 사용자 PC 에 설치할 수 있는 권한입니다. **소유 계정에 2단계 인증**을 켜고 쓰기 권한자를 최소로 유지합니다.
- `THIRD_PARTY.md` 에 글꼴(OFL), 아이콘(Lucide ISC), Electron, 포함된 npm 패키지의 라이선스를 적고, README 의 라이선스 항목에서 연결합니다.

---

## 8. 아이콘

- 원본은 `build/icon.svg`, 결과물은 `build/icon.ico`(16, 24, 32, 48, 64, 128, 256px 가 한 파일에). 이 ico 가 설치 파일, 바탕화면 바로가기, 작업표시줄, 트레이의 아이콘이 됩니다.
- **작은 크기에서 모양이 알아보이도록 둥근 색 타일 + 흰 로고** 형태를 권합니다. 투명 배경의 가는 선 로고는 16~32px 에서 뭉개집니다.
- 생성은 Electron 으로 SVG 를 크기별로 그려 PNG 로 만들고 ICO(PNG 압축)로 묶는 스크립트(`scripts/make-icon.js`)로 합니다. 주의할 점:
  - 보이지 않는 창은 요청한 크기보다 크게 만들어질 수 있으니, **줄이지 말고 `capturePage({x:0,y:0,width:size,height:size})` 로 정확한 영역만 잘라** 씁니다. (줄이면 로고가 작게 구석에 붙습니다)
  - 창을 하나 닫을 때 앱이 끝나지 않게 `window-all-closed` 를 무시하고, 배율과 상관없이 `force-device-scale-factor=1`.
  - 배경이 투명한지(왼쪽 위 픽셀의 알파) 확인.
- 새 아이콘은 새 버전을 배포해야 설치된 앱에 반영됩니다. Windows 아이콘 캐시 때문에 바로가기가 한동안 옛 아이콘일 수 있습니다.

---

## 9. 테스트 전략

- **테스트 러너**: `node --test`(추가 의존성 없음). 기능은 electron 에 의존하지 않는 순수 모듈로 나눠서 단위 테스트합니다. electron 객체가 필요한 부분(트레이 등)은 객체를 인자로 받게 해서 가짜 객체를 넣습니다.
- **외부 연동은 가짜 서버로**: HTTP 는 `http.createServer`, SSH 는 `ssh2` 의 `Server`, Git 은 임시 폴더에 bare 저장소 + 복제본을 만들어 실제 `git` 으로 시험합니다.
- **실제 앱 화면은 CDP 로 끝까지 조작**: 앱을 `--remote-debugging-port=<포트>` 와 임시 데이터 폴더 환경 변수로 띄우고, WebSocket 으로 `Runtime.evaluate`(클릭, 입력, 값 읽기)와 `Page.captureScreenshot` 을 보냅니다(Node 22 의 내장 `WebSocket` 사용). 화면 문제(어긋남, 가려짐)는 스크린샷으로 확인합니다.
- **서명 없는 설치 파일 확인**: 설치 파일로 빌드해서 `resources/app-update.yml` 과 asar 안의 파일(아이콘 등)이 들어갔는지 확인합니다.
- 배포 설정이 서로 맞는지(설치 파일 이름과 워크플로의 업로드 패턴, 태그 필터, 버전 정하는 단계가 빌드보다 앞인지)도 테스트로 고정해 두면 설정을 고치다 깨뜨리는 일을 막습니다.

---

## 10. 새 프로젝트 시작 체크리스트

1. GitHub 저장소를 만듭니다(공개). 이름을 정하고 `owner/repo` 를 `package.json` 의 `publish` 에 씁니다.
2. 골격(§2)과 `package.json`(§4)을 만들고, `npm install` 후 `npm start` 로 빈 창이 뜨는지 확인합니다.
3. `electron-updater` 를 연결하고(§6) 버전 배지를 화면에 표시합니다.
4. 아이콘(§8)을 만듭니다. 만들기 전까지는 임시 아이콘이라도 `build/icon.ico` 가 있어야 빌드가 됩니다.
5. 공개 전 검사(§7)와 `.gitignore`, `.private/deny-list.txt` 를 준비합니다.
6. 워크플로(§5)를 추가하고, GitHub 저장소 설정에서 확인합니다.
   - Actions 사용 가능 여부
   - (선택) Secret `DENY_LIST`
   - 소유 계정 2단계 인증
7. 커밋·푸시 후 첫 태그(`v1.0.0` 등)를 올리고, Actions 성공 → 초안 확인(파일 3개) → Publish → 설치를 확인합니다.
8. 작은 변경으로 다음 태그를 올려 **자동 업데이트가 실제로 뜨는지** 확인합니다. (§6 의 검증 절차)

---

## 11. Claude Code 로 작업할 때의 규칙과 주의점

**작업 규칙(사용자 선호)**
- **커밋, 푸시, 태그는 사용자가 직접 합니다.** Claude 는 코드를 고치고 테스트·검사까지만 하고, **추천 커밋 문구와 다음 태그 버전**만 알려 줍니다. (태그를 올리면 곧바로 배포 빌드가 시작되므로)
- 3개 이상의 파일을 고치는 작업은 코드를 쓰기 전에 **계획(수정할 파일 목록과 로직)** 을 먼저 보여 주고 확인을 받습니다.
- 모호한 요구는 추측하지 말고 먼저 묻습니다. 설계 문제가 보이면 이유와 대안을 말합니다.
- 최소 변경 원칙: 요청한 것만 구현하고, 주변 코드를 함부로 고치지 않습니다.
- 푸시 전에 `npm run check:secrets` 와 `npm test` 를 돌려 결과를 알려 줍니다.

**도구 사용상의 함정**
- Windows 경로의 역슬래시(`D:\...`)나 `\n`, `\u` 같은 이스케이프가 들어간 코드를 셸 heredoc 이나 `python -` 로 쓰면 **역슬래시가 사라지거나 줄바꿈으로 바뀝니다.** 이런 내용이 있는 파일은 `Write`/`Edit` 도구로 직접 작성하고, 작성 후 `node --check` 로 문법을 확인합니다.
- 화면 HTML 안의 자바스크립트는 `new Function()` 으로 문법만 빠르게 검사할 수 있습니다.
- 실제 앱을 띄워 시험할 때는 **사용자가 이미 설치해서 쓰고 있는 앱을 죽이지 않도록**, 프로세스 이름이 아니라 **시험에서 띄운 PID**(`taskkill /PID <pid> /T /F`)로만 종료합니다. 임시 데이터 폴더(환경 변수)로 띄워 실제 설정도 보호합니다.
- 설치된 앱과 개발 실행이 같은 저장 폴더와 단일 실행 잠금을 쓰면, 설치본이 켜져 있을 때 개발 실행 대신 설치본 창이 앞으로 나옵니다. 시험할 때는 임시 데이터 폴더를 쓰거나 설치본을 먼저 종료합니다.
- 오래 걸리는 확인(예: Actions 빌드 4분)은 짧은 간격으로 반복해서 확인하지 말고, 한 번에 길게 기다린 뒤 결과를 확인합니다.

---

## 12. 이 방식을 쓰지 않아야 할 때

- 앱이 여러 개이고 같은 사용자가 함께 설치해 쓰며 권한별로 노출을 나누고 싶다면 **런처**(설치·업데이트·삭제를 한곳에서 관리하는 프로그램)를 고려합니다. 하나뿐일 때는 이 문서의 방식으로 충분합니다.
- 비공개 소스를 반드시 숨겨야 한다면 공개 저장소에 소스를 두지 말고, 릴리즈만 공개 저장소로 올리는 구성을 씁니다.
- macOS, Linux 도 지원해야 한다면 `electron-builder` 의 해당 타깃, 서명, 공증(notarization)이 추가로 필요하고, DPAPI 같은 Windows 전용 기능은 대체가 필요합니다.
