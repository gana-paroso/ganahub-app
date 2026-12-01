// PHP 프로젝트(php_projects.json): 등록·수정·삭제, 포트 제안, php.ini 위치 조회, VS Code 열기.
// 화면과는 짧은 이름(camelCase)으로 주고받고, 파일에는 snake_case 로 저장한다. (ide_projects.json 은 건드리지 않는다)
const crypto = require('crypto');
const path = require('path');
const { spawn, execFile } = require('child_process');

const FILE = 'php_projects.json';
// [화면 이름, 파일 필드]. 저장할 때 화면에서 보낸 항목만 바꾸고 나머지(개인 메모 등)는 그대로 둔다.
const FIELDS = [['name', 'name'], ['linked', 'linked_project'], ['version', 'php_version'], ['local', 'local_path'],
  ['docroot', 'docroot'], ['gitUrl', 'git_url'], ['gitConn', 'git_connection_id'], ['port', 'port']];
const PORT_START = 8100; // 포트 제안은 8100부터 시작한다
const PORT_SKIP = new Set([8000, 8080, 8081]); // Jenkins·Tomcat·php -S 등이 흔히 쓰는 번호는 자동 제안에서 뺀다 (직접 입력은 허용)

const view = p => ({ id: p.id, ...Object.fromEntries(FIELDS.map(([v, f]) => [v, v === 'port' ? Number(p[f]) || 0 : (p[f] ?? '')])), memo: p.memo || '' });
const stamp = () => new Date().toISOString().slice(0, 19);
/** 경로 비교용 정규화: 슬래시 방향, 끝의 구분자, 대소문자(Windows)를 무시한다. */
const normPath = p => path.normalize(String(p)).replace(/[\\/]+$/, '').toLowerCase();

/** 문서 루트(로컬 경로 아래의 상대 경로)가 로컬 경로 밖으로 나가지 않는지: 절대 경로, 드라이브 문자, `..` 로 시작하면 안 된다. */
const safeDocroot = d => { const n = path.normalize(d); return !path.isAbsolute(n) && !/^[a-zA-Z]:/.test(n) && n !== '..' && !n.startsWith('..' + path.sep) && !n.startsWith('../'); };

/**
 * 실제로 서버가 문서 루트로 쓸 폴더 경로. docroot 가 비어 있으면 로컬 경로 전체.
 * @author gana-paroso
 * @since 2026-12-01
 */
function docrootOf(local, docroot) {
  if (!docroot) return local;
  if (!safeDocroot(docroot)) throw new Error('문서 루트는 로컬 경로 아래의 상대 경로여야 해요');
  return path.join(local, docroot);
}

/**
 * `php --ini` 출력에서 로드된 php.ini 경로를 뽑는다. 없으면 빈 문자열.
 * @author gana-paroso
 * @since 2026-12-01
 */
function parseIni(text) {
  const m = String(text).match(/^Loaded Configuration File:\s*(.+)$/m);
  const v = m ? m[1].trim() : '';
  return v && v !== '(none)' ? v : '';
}

/**
 * 등록된 php.exe 가 읽는 php.ini 경로를 돌려준다. php.ini 가 없으면 빈 문자열.
 * @author gana-paroso
 * @since 2026-12-01
 */
function iniOf(exePath) {
  return new Promise((resolve, reject) => {
    execFile(exePath, ['--ini'], { timeout: 10000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err && !stdout) return reject(new Error(`PHP 를 실행할 수 없어요: ${err.message}`));
      resolve(parseIni(stdout));
    });
  });
}

/**
 * 전역 설정의 PHP 실행 IDE(VS Code)로 폴더나 파일을 연다. 폴더는 새 창(-n)으로 연다.
 * @author gana-paroso
 * @since 2026-12-01
 */
function openInIde(exePath, target, { newWindow = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exePath, newWindow ? ['-n', target] : [target], { cwd: path.dirname(exePath), detached: true, stdio: 'ignore' });
    child.once('error', e => reject(new Error(`VS Code 실행에 실패했습니다: ${e.message}`)));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function createPhp(store) {
  const load = () => { const raw = store.read(FILE, {}); return { ...raw, php_projects: Array.isArray(raw.php_projects) ? raw.php_projects : [] }; };
  const need = (data, id) => { const p = data.php_projects.find(x => x.id === id); if (!p) throw new Error('PHP 프로젝트를 찾을 수 없습니다'); return p; };

  const list = () => load().php_projects.map(view).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  const get = id => view(need(load(), id));

  /**
   * 등록(id 없음) 또는 수정. 필수 항목, 포트 형식, 로컬 경로·포트 중복을 검사하고 저장한 id 를 돌려준다.
   * 로컬 경로는 아직 내려받기 전일 수 있으므로 실제로 있는지는 검사하지 않는다.
   * @author gana-paroso
   * @since 2026-12-01
   */
  function save(input) {
    const data = load(), old = input.id ? need(data, input.id) : null;
    const rec = old || { id: crypto.randomUUID(), memo: '', created_at: stamp() };
    for (const [v, f] of FIELDS) if (v in input) rec[f] = String(input[v] ?? '').trim();
    if (!rec.name) throw new Error('PHP 프로젝트명을 입력해 주세요');
    if (!rec.php_version) throw new Error('PHP 버전을 선택해 주세요');
    if (!rec.local_path) throw new Error('로컬 경로를 입력해 주세요');
    const port = Number(rec.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('포트는 1024~65535 사이의 숫자로 입력해 주세요');
    rec.port = port;
    if (rec.docroot && !safeDocroot(rec.docroot)) throw new Error('문서 루트는 로컬 경로 아래의 상대 경로여야 해요 (예: public)');
    for (const o of data.php_projects) {
      if (o.id === rec.id) continue;
      if (normPath(o.local_path) === normPath(rec.local_path)) throw new Error(`같은 로컬 경로를 쓰는 PHP 프로젝트가 있어요: ${o.name}`);
      if (Number(o.port) === port) throw new Error(`같은 포트를 쓰는 PHP 프로젝트가 있어요: ${o.name} (${port})`);
    }
    rec.updated_at = stamp();
    if (!old) data.php_projects.push(rec);
    store.write(FILE, data);
    return rec.id;
  }

  /** 개인 메모만 저장한다. 다른 항목은 건드리지 않는다. */
  function saveMemo(id, memo) {
    const data = load(), p = need(data, id);
    p.memo = String(memo ?? '');
    p.updated_at = stamp();
    store.write(FILE, data);
  }

  /** 이 PC의 등록 정보만 지운다. (소스 폴더는 그대로) */
  function remove(id) {
    const data = load();
    need(data, id);
    data.php_projects = data.php_projects.filter(p => p.id !== id);
    store.write(FILE, data);
  }

  /** 새 프로젝트에 제안할 포트: 8100부터 이미 쓰는 포트와 흔한 포트를 건너뛴 첫 번호. */
  function suggestPort() {
    const used = new Set(load().php_projects.map(p => Number(p.port)));
    let n = PORT_START;
    while (used.has(n) || PORT_SKIP.has(n)) n++;
    return n;
  }

  /** 프로젝트가 쓰는 PHP 버전 이름별 개수. 전역 설정에서 쓰는 중인 버전을 지우지 못하게 할 때 쓴다. */
  function versionsInUse() {
    const m = {};
    for (const p of load().php_projects) m[p.php_version] = (m[p.php_version] || 0) + 1;
    return m;
  }

  return { list, get, save, saveMemo, remove, suggestPort, versionsInUse };
}

module.exports = { createPhp, parseIni, iniOf, openInIde, docrootOf };
