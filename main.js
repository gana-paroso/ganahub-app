// Electron 메인 프로세스: 창 생성과 화면(renderer)이 호출하는 기능(IPC)을 연결한다.
const { app, BrowserWindow, ipcMain, shell, dialog, clipboard, Tray, Menu, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const updater = require('./src/updater');
const { attachTray } = require('./src/tray');
const { createStore } = require('./src/store');
const { createSettings, fileExists } = require('./src/settings');
const share = require('./src/share');
const { createConnections } = require('./src/connections');
const conntest = require('./src/conntest');
const db = require('./src/db');
const { createIde } = require('./src/ide');
const { createPhp, iniOf, openInIde, docrootOf } = require('./src/php');
const { createPhpServer } = require('./src/phpServer');
const gitops = require('./src/git');
const jenkins = require('./src/jenkins');
const projects = require('./src/projects');
const directory = require('./src/directory');

// 저장 위치는 기존 앱과 같은 %APPDATA%\GanaHub 를 그대로 쓴다. Chromium 캐시는 하위 electron 폴더로 분리한다.
const dataDir = process.env.GANAHUB_DATA_DIR || path.join(app.getPath('appData'), 'GanaHub'); // 환경 변수는 실제 설정을 건드리지 않고 시험할 때 쓴다
app.setPath('userData', dataDir);
app.setPath('sessionData', path.join(dataDir, 'electron'));

const store = createStore(dataDir);
const settings = createSettings(store);
const connections = createConnections(store);
const ide = createIde(store);
const php = createPhp(store);
// PHP 내장 서버: 로그와 상태 변화(예기치 않은 종료 포함)를 화면으로 보낸다.
const phpServer = createPhpServer({ onLog: (id, line) => win?.webContents.send('php:log', { id, line }), onState: s => win?.webContents.send('php:state', s) });

const gotLock = app.requestSingleInstanceLock(); // 같은 설정 파일을 두 앱이 동시에 쓰지 않도록 하나만 허용
if (!gotLock) app.quit(); // 두 번째 프로세스는 아래 ready 에서 창을 만들지 않고 바로 끝낸다 (만들면 창이 잠깐 떴다 사라진다)

let win, trayUi; // trayUi 는 트레이 아이콘이 사라지지 않게 붙들어 둔다
function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 900, minHeight: 600, title: 'GanaHub', backgroundColor: '#f6f8fa', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  // 새 창은 열지 않는다. 앱 화면(ui 폴더) 사이의 이동만 허용하고, http(s) 링크는 기본 브라우저로 연다.
  const uiUrl = require('url').pathToFileURL(path.join(__dirname, 'ui') + path.sep).href;
  const external = url => { if (/^https?:\/\//.test(url)) shell.openExternal(url); };
  win.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(uiUrl)) { e.preventDefault(); external(url); } });
  win.loadFile(path.join(__dirname, 'ui', 'projects-list-toss.html'));
  trayUi = attachTray({ app, Tray, Menu, nativeImage }, win, path.join(__dirname, 'build', 'icon.ico')); // 닫기(X)는 종료가 아니라 트레이로 숨김
}

app.on('second-instance', () => trayUi?.show()); // 또 실행하면 트레이에 숨은 창을 다시 보여 준다
app.whenReady().then(() => {
  if (!gotLock) return;
  try { store.backupOnce(); } catch (e) { console.error('설정 백업 실패:', e.message); } // 구 앱으로 되돌릴 때 쓰는 최초 사본
  createWindow();
  updater.init(s => win?.webContents.send('update', s));
});
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { phpServer.stopAll(); }); // 앱을 끝내면 띄워 둔 PHP 서버도 함께 끝낸다 (트레이로 숨긴 동안에는 계속 실행)

/* ---------- IPC: 결과를 { ok, data | error } 로 통일한다 ---------- */
const handle = (channel, fn) => ipcMain.handle(channel, async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; } catch (e) { return { ok: false, error: e.message }; }
});
handle('app:info', () => ({ version: app.getVersion(), update: updater.getState() }));
handle('update:install', () => updater.install());

/* ---------- 전역 설정 ---------- */
handle('settings:get', () => settings.get());
handle('settings:saveShare', v => { settings.saveShare(v); readyAt = 0; }); // 접속정보가 바뀌면 다음 접근 때 다시 연결한다
handle('settings:testShare', v => share.testConnection({ ...v, password: v.password || settings.reveal('share') })); // 입력란이 비어 있으면 저장된 비밀번호로 시험
handle('settings:saveIde', list => settings.saveIde(list));
handle('settings:savePhpIde', exePath => settings.savePhpIde(exePath));
// 프로젝트가 쓰는 PHP 버전을 목록에서 빼거나 이름을 바꾸면 그 프로젝트가 실행할 PHP 를 잃으므로 막는다.
handle('settings:savePhpVersions', list => {
  const keep = new Set((list || []).map(r => String(r.name || '').trim())), inUse = Object.entries(php.versionsInUse()).filter(([n]) => !keep.has(n));
  if (inUse.length) throw new Error(`${inUse.map(([n, c]) => `‘${n}’은(는) ${c}개 PHP 프로젝트가 쓰고 있어요`).join('\n')}\n프로젝트의 PHP 버전을 먼저 바꿔 주세요`);
  settings.savePhpVersions(list);
});
handle('settings:saveDbHosts', list => settings.saveDbHosts(list));
handle('settings:reveal', kind => settings.reveal(kind));
handle('file:exists', p => fileExists(p));
handle('pick:exe', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'IDE 실행 파일 선택', properties: ['openFile'], filters: [{ name: '실행 파일', extensions: ['exe'] }] });
  return r.canceled ? null : r.filePaths[0];
});

/* ---------- 공유폴더(프로젝트·디렉토리) ---------- */
let readyAt = 0; // 공유폴더에 접근할 수 있음을 마지막으로 확인한 시각
let connecting = null; // 연결 확인이 진행 중이면 그 작업. 화면이 동시에 여러 번 요청해도 연결은 한 번만 시도한다
const root = () => { const c = settings.share(); return share.buildSharePath(c.ip, c.name); };

/** 공유폴더에 접근할 수 있는지 확인하고, 안 되면 저장된 ID/PW 로 연결한다. 성공은 5분 동안 다시 확인하지 않는다. */
async function ready() {
  if (Date.now() - readyAt < 5 * 60 * 1000) return;
  connecting ??= share.testConnection({ ...settings.share(), keep: true }).finally(() => { connecting = null; });
  const r = await connecting;
  if (!r.ok) throw new Error(r.message);
  readyAt = Date.now();
}
/** 공유폴더가 필요한 기능 앞뒤로 연결 확인과 실패 시 재확인 예약을 붙인다. */
const onShare = fn => async (...args) => {
  const c = settings.share();
  if (!c.ip || !c.name) throw new Error('전역 설정에서 공유폴더 접속정보를 먼저 등록해 주세요');
  try { await ready(); return await fn(...args); } catch (e) { readyAt = 0; throw e; }
};
const projectPath = name => projects.projectDir(root(), name);

// 설정이 비어 있으면 오류가 아니라 configured:false 로 알려 화면이 안내를 보여 준다.
handle('projects:list', async () => {
  const c = settings.share();
  if (!c.ip || !c.name) return { configured: false, names: [], favorites: [] };
  try { return { configured: true, names: await onShare(() => projects.list(root()))(), favorites: settings.favorites() }; } catch (e) { return { configured: true, names: [], favorites: [], error: e.message }; }
});
handle('projects:domains', onShare(names => projects.domainsOf(root(), names)));
handle('projects:favorite', name => settings.toggleFavorite(name));
handle('projects:detail', onShare(name => projects.detail(root(), name)));
handle('projects:saveDomains', onShare((name, domains) => projects.saveDomains(root(), name, domains)));
handle('projects:saveMemo', onShare((name, memo) => projects.saveMemo(root(), name, memo)));

handle('dir:list', onShare((name, rel) => directory.list(projectPath(name), rel)));
handle('dir:index', onShare(name => { directory.startIndex(projectPath(name)).catch(() => {}); })); // 화면에 들어올 때 백그라운드로 색인 시작
handle('dir:search', onShare((name, term) => directory.search(projectPath(name), term)));
handle('dir:stat', onShare((name, rels) => directory.stat(projectPath(name), rels)));
handle('dir:reveal', onShare((name, rel) => { shell.showItemInFolder(directory.resolve(projectPath(name), rel)); }));
handle('dir:open', onShare(async (name, rel) => {
  const target = directory.resolve(projectPath(name), rel);
  if (directory.isRisky(target)) { // 프로그램은 확인을 받은 뒤에만 실행한다
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['취소', '실행'], defaultId: 0, cancelId: 0, title: '실행 확인',
      message: `${path.basename(target)} 파일을 실행할까요?`, detail: target });
    if (r.response !== 1) return false;
  }
  const err = await shell.openPath(target);
  if (err) throw new Error(err);
  return true;
}));

/** 도메인 정보의 주소를 기본 브라우저로 연다. http(s) 주소만 허용한다. */
handle('open:url', url => {
  if (!/^https?:\/\//i.test(String(url))) throw new Error('http 또는 https 주소만 열 수 있어요');
  return shell.openExternal(String(url));
});

/* ---------- 연결 관리 (SSH / Git / Jenkins) ---------- */
handle('conn:list', () => connections.list());
handle('conn:get', id => connections.get(id));
handle('conn:save', v => connections.save(v));
handle('conn:remove', id => connections.remove(id));
handle('conn:reveal', (id, field) => connections.reveal(id, field));
// 폼에 입력 중인 값으로 테스트한다. 비밀값을 비워 둔 칸은 저장된 값으로 채운다.
handle('conn:test', ({ id, type, fields }) => conntest.test(type, connections.withStored(id, type, fields)));
// 저장된 연결로 테스트한다. 결과와 상관없이 마지막 사용 시각을 갱신한다.
handle('conn:testSaved', id => { const c = connections.decrypted(id); connections.touch(id); return conntest.test(c.type, c.fields); });

/** 비밀값 복사. 화면의 클립보드 API 대신 메인 프로세스에서 쓴다. */
handle('copy:text', text => { clipboard.writeText(String(text ?? '')); });

/* ---------- DB 관리 (SSH 로 원격 MySQL 작업) ---------- */
// 화면이 부를 수 있는 작업. 각 작업은 (접속정보, 인자, 로그 함수)를 받는다.
const DB_ACTIONS = {
  test: (f, _a, log) => db.testConnection(f, log),
  overview: (f, _a, log) => db.overview(f, log),
  userDetail: (f, a, log) => db.userDetail(f, a.user, log),
  create: (f, a, log) => db.createDatabase(f, a, log),
  addHost: (f, a, log) => db.addHost(f, a, log),
  dropDatabase: (f, a, log) => db.dropDatabase(f, a.db, log),
  dropUser: (f, a, log) => db.dropUserHost(f, a, log),
  revoke: (f, a, log) => db.revokeDatabase(f, a, log),
  password: (f, a, log) => db.changePassword(f, a, log)
};
let dbBusy = false; // 서버에 명령을 보내는 작업은 한 번에 하나만 실행한다

/** DB 관리에서 고를 수 있는 SSH 연결 목록. 비밀값은 포함하지 않는다. */
handle('db:servers', () => connections.list().filter(c => c.type === 'ssh').map(c => {
  const f = connections.get(c.id).fields;
  return { id: c.id, name: c.name, host: f.host, port: f.port, user: f.ssh_user, my: f.mysql_user };
}));

/** 작업을 실행한다. 진행 로그는 'db:log' 로 화면에 실시간으로 보내고, 결과({ ok, data })를 돌려준다. */
handle('db:run', async ({ serverId, action, args }) => {
  const fn = DB_ACTIONS[action];
  if (!fn) throw new Error('알 수 없는 작업입니다');
  if (dbBusy) throw new Error('다른 작업이 실행 중이에요');
  const c = connections.decrypted(serverId);
  if (c.type !== 'ssh') throw new Error('SSH 연결이 아닙니다');
  dbBusy = true;
  try { return await fn(c.fields, args || {}, (level, message) => win?.webContents.send('db:log', { level, message })); } finally { dbBusy = false; }
});

/* ---------- IDE 관리 ---------- */
handle('ide:list', () => ide.list());
handle('ide:get', id => ide.get(id));
handle('ide:save', v => ide.save(v));
handle('ide:remove', id => ide.remove(id));
handle('ide:memo', (id, text) => ide.saveMemo(id, text));
handle('ide:run', id => ide.run(id, settings.get().ide.map(i => ({ name: i.name, exePath: i.exePath }))));
handle('ide:openPath', async id => { const err = await shell.openPath(ide.get(id).local); if (err) throw new Error(err); });
handle('pick:folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: '폴더 선택', properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

/** 전역 설정에 등록된 IDE 가 VSCode 계열인지 실행 파일 이름으로 가린다. (그 밖에는 Eclipse 계열로 본다) */
const ideKind = exePath => (/code|cursor|codium/i.test(path.basename(exePath)) ? 'vscode' : 'eclipse');

/** 등록·수정 폼의 선택 목록: 전역 설정의 IDE, 프로젝트 관리의 프로젝트, 연결 관리의 Git·Jenkins 연결. 공유폴더를 못 읽어도 나머지는 준다. */
handle('ide:options', async () => {
  let linkable = [], linkError = '';
  if (settings.share().ip) { try { linkable = await onShare(() => projects.list(root()))(); } catch (e) { linkError = e.message; } }
  const conns = type => connections.list().filter(c => c.type === type).map(c => ({ id: c.id, name: c.name }));
  return { ides: settings.get().ide.map(i => ({ name: i.name, kind: ideKind(i.exePath) })), linkable, linkError, git: conns('git'), jenkins: connections.list().filter(c => c.type === 'jenkins').map(c => ({ id: c.id, name: c.name, url: connections.get(c.id).fields.url })) };
});

/* ---------- PHP 관리 ---------- */
handle('php:list', () => php.list());
handle('php:get', id => php.get(id));
// 실행 중인 서버가 쓰는 항목(경로, 문서 루트, PHP 버전, 포트)은 바꾸거나 지울 수 없다. 먼저 중지해야 한다.
handle('php:save', v => {
  if (v.id && phpServer.isRunning(v.id)) {
    const old = php.get(v.id);
    for (const [k, label] of [['local', '로컬 경로'], ['docroot', '문서 루트'], ['version', 'PHP 버전'], ['port', '포트']]) {
      if (k in v && String(v[k] ?? '').trim() !== String(old[k])) throw new Error(`서버가 실행 중이라 ${label}을(를) 바꿀 수 없어요. 먼저 중지해 주세요`);
    }
  }
  return php.save(v);
});
handle('php:remove', id => {
  if (phpServer.isRunning(id)) throw new Error('서버가 실행 중이에요. 먼저 중지해 주세요');
  return php.remove(id);
});
handle('php:start', id => {
  const p = php.get(id), v = settings.get().php.find(x => x.name === p.version);
  if (!v) throw new Error(`PHP 버전 ‘${p.version}’이(가) 전역 설정에 없어요. 전역 설정에서 등록하거나 프로젝트의 PHP 버전을 바꿔 주세요`);
  return phpServer.start({ id, exePath: v.exePath, docroot: docrootOf(p.local, p.docroot), port: p.port });
});
handle('php:stop', id => phpServer.stop(id));
handle('php:status', id => (id ? phpServer.status(id) : phpServer.runningAll())); // id 가 없으면 실행 중인 서버 전체
handle('php:clearLog', id => phpServer.clearLog(id));
// 저장된 포트로 주소를 만들어 연다. 화면에서 받은 주소는 쓰지 않는다.
handle('php:openBrowser', id => {
  if (!phpServer.isRunning(id)) throw new Error('서버가 실행 중이 아니에요');
  return shell.openExternal(`http://127.0.0.1:${php.get(id).port}/`);
});
handle('php:memo', (id, text) => php.saveMemo(id, text));
/** 등록·수정 폼의 선택 목록: 프로젝트 관리의 프로젝트, 연결 관리의 Git 계정, 전역 설정의 PHP 버전, 포트 제안값. */
handle('php:options', async () => {
  let linkable = [], linkError = '';
  if (settings.share().ip) { try { linkable = await onShare(() => projects.list(root()))(); } catch (e) { linkError = e.message; } }
  const s = settings.get();
  return { linkable, linkError, git: connections.list().filter(c => c.type === 'git').map(c => ({ id: c.id, name: c.name })), versions: s.php.map(v => v.name), hasIde: !!s.phpIde.exePath, suggestPort: php.suggestPort() };
});
/** 전역 설정의 PHP 실행 IDE 경로. 없으면 안내 문구로 예외. */
function phpIdeExe() {
  const exe = settings.get().phpIde.exePath;
  if (!exe) throw new Error('PHP 실행 IDE가 등록되어 있지 않아요. 전역 설정에서 VS Code를 등록해 주세요');
  if (!fs.existsSync(exe)) throw new Error(`PHP 실행 IDE 파일을 찾을 수 없습니다: ${exe}`);
  return exe;
}
handle('php:openIde', id => {
  const p = php.get(id);
  if (!fs.existsSync(p.local)) throw new Error(`로컬 경로를 찾을 수 없습니다: ${p.local}\n소스를 내려받은 뒤 열어 주세요`);
  return openInIde(phpIdeExe(), p.local, { newWindow: true });
});
handle('php:openPath', async id => {
  const p = php.get(id);
  if (!fs.existsSync(p.local)) throw new Error(`로컬 경로를 찾을 수 없습니다: ${p.local}`);
  const err = await shell.openPath(p.local); if (err) throw new Error(err);
});
// 저장된 PHP 버전의 php.ini 를 PHP 실행 IDE 로 연다. php.ini 가 아직 없으면 안내 문구로 예외.
handle('php:openIni', async name => {
  const v = settings.get().php.find(x => x.name === name);
  if (!v) throw new Error('저장된 PHP 버전이 아니에요. 먼저 저장해 주세요');
  if (!v.exists) throw new Error(`PHP 실행 파일을 찾을 수 없습니다: ${v.exePath}`);
  const ide = phpIdeExe(), ini = await iniOf(v.exePath);
  if (!ini) throw new Error('이 PHP는 php.ini를 읽고 있지 않아요. PHP 폴더의 php.ini-development 를 php.ini 로 복사하면 사용할 수 있어요');
  await openInIde(ide, ini);
  return ini;
});

/** id 로 IDE 프로젝트를 찾고, 없으면 PHP 프로젝트를 찾는다. (둘 다 같은 이름의 local, gitUrl, gitConn 을 가진다) */
function projectOf(id) {
  try { return ide.get(id); } catch { return php.get(id); }
}
/** 프로젝트의 Git 저장소 폴더. 폴더가 없으면 안내 문구로 예외. */
function repoOf(id) {
  const p = projectOf(id);
  if (!fs.existsSync(p.local)) throw new Error(`로컬 저장소 경로를 찾을 수 없습니다: ${p.local}`);
  return p;
}
/** 연결 관리의 Git 계정 토큰. (로컬 자격증명으로 인증이 안 될 때만 쓰인다) */
function gitAuth(p) {
  if (!p.gitConn) return null;
  try { const f = connections.decrypted(p.gitConn).fields; return f.git_token ? { username: f.git_username, token: f.git_token } : null; } catch { return null; }
}
/** 같은 프로젝트에 git 작업이 겹쳐 실행되지 않게 한다. */
const gitBusy = new Set();
const exclusive = fn => async (id, ...rest) => {
  if (gitBusy.has(id)) throw new Error('이 프로젝트의 다른 Git 작업이 실행 중이에요');
  gitBusy.add(id);
  try { return await fn(repoOf(id), ...rest); } finally { gitBusy.delete(id); }
};
handle('git:summary', id => gitops.summary(repoOf(id).local));
handle('git:check', exclusive(p => gitops.fetchStatus(p.local, gitAuth(p))));
handle('git:pull', exclusive((p, opts) => gitops.pull(p.local, gitAuth(p), opts)));
// 처음 내려받기: 로컬 폴더가 아직 없을 수 있어 repoOf(폴더 존재 검사)를 거치지 않는다.
handle('git:dirState', id => { const p = projectOf(id); return gitops.inspectDir(p.local, p.gitUrl); });
handle('git:clone', async id => {
  const p = projectOf(id);
  if (!p.gitUrl) throw new Error('수정에서 Git 저장소 URL을 등록해 주세요');
  if (gitBusy.has(id)) throw new Error('이 프로젝트의 다른 Git 작업이 실행 중이에요');
  gitBusy.add(id);
  try {
    const s = await gitops.inspectDir(p.local, p.gitUrl);
    if (s.state !== 'missing' && s.state !== 'empty') throw new Error('로컬 폴더에 이미 파일이 있어서 내려받을 수 없어요');
    return await gitops.clone(p.gitUrl, p.local, gitAuth(p));
  } finally { gitBusy.delete(id); }
});
handle('git:push', exclusive((p, v) => gitops.commitAndPush(p.local, { message: v.message, tag: v.tag, files: Array.isArray(v.files) ? v.files : undefined }, gitAuth(p))));
handle('git:tag', id => gitops.latestTag(repoOf(id).local));

/** IDE 프로젝트에 연결된 Jenkins 접속 정보와 Job 이름. */
function jenkinsOf(id) {
  const p = ide.get(id);
  if (!p.jen || !p.job) throw new Error('수정에서 Jenkins 연결과 Job명을 등록해 주세요');
  let f;
  try { f = connections.decrypted(p.jen).fields; } catch { throw new Error('연결된 Jenkins 정보를 찾을 수 없어요. 수정에서 다시 선택해 주세요'); }
  return { c: { url: f.url, user: f.jenkins_user, token: f.jenkins_token }, job: p.job };
}
handle('jen:builds', id => { const { c, job } = jenkinsOf(id); return jenkins.recentBuilds(c, job); });
handle('jen:status', id => { const { c, job } = jenkinsOf(id); return jenkins.jobStatus(c, job); });
handle('jen:log', (id, n, start) => { const { c, job } = jenkinsOf(id); return jenkins.logSince(c, job, n, start); });
handle('jen:detail', (id, n) => { const { c, job } = jenkinsOf(id); return jenkins.buildDetail(c, job, n); });
handle('jen:build', id => { const { c, job } = jenkinsOf(id); return jenkins.triggerBuild(c, job); });
