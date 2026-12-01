const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../src/store');
const { createPhp, parseIni, docrootOf } = require('../src/php');

const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ganahub-php-'));
  return { dir, php: createPhp(createStore(dir)), raw: () => JSON.parse(fs.readFileSync(path.join(dir, 'php_projects.json'), 'utf8')).php_projects };
};
const proj = (extra = {}) => ({ name: 'A시청 포털', linked: 'A시청', version: 'PHP 8.2', local: 'D:/dev/a', gitUrl: 'https://git.example/a.git', gitConn: 'g1', port: 8100, ...extra });

test('등록: snake_case 필드로 저장하고 화면 이름으로 돌려준다 (경로가 없어도 등록된다)', () => {
  const { php, raw } = setup();
  const id = php.save(proj({ local: 'Z:/not/exist/yet' }));
  assert.deepStrictEqual(Object.keys(raw()[0]).sort(), ['created_at', 'git_connection_id', 'git_url', 'id', 'linked_project', 'local_path', 'memo', 'name', 'php_version', 'port', 'updated_at']);
  assert.deepStrictEqual(php.get(id), { id, name: 'A시청 포털', linked: 'A시청', version: 'PHP 8.2', local: 'Z:/not/exist/yet', docroot: '', gitUrl: 'https://git.example/a.git', gitConn: 'g1', port: 8100, memo: '' });
});

test('필수 항목과 포트 형식을 검사한다', () => {
  const { php } = setup();
  assert.throws(() => php.save(proj({ name: ' ' })), /프로젝트명/);
  assert.throws(() => php.save(proj({ version: '' })), /PHP 버전/);
  assert.throws(() => php.save(proj({ local: '' })), /로컬 경로/);
  for (const bad of ['', 'abc', 80, 70000, 8100.5]) assert.throws(() => php.save(proj({ port: bad })), /포트/);
  assert.doesNotThrow(() => php.save(proj({ port: 9500 }))); // 8000~8999 밖은 막지 않는다 (화면에서 경고만)
});

test('같은 로컬 경로·같은 포트는 막고, 자기 자신을 수정할 때는 허용한다', () => {
  const { php } = setup();
  const id = php.save(proj());
  assert.throws(() => php.save(proj({ name: 'B', local: 'd:\\DEV\\a\\', port: 8101 })), /같은 로컬 경로/); // 대소문자·슬래시·끝 구분자 무시
  assert.throws(() => php.save(proj({ name: 'B', local: 'D:/dev/b' })), /같은 포트/);
  assert.doesNotThrow(() => php.save({ id, name: '이름 변경' }));
  assert.strictEqual(php.get(id).name, '이름 변경');
  assert.strictEqual(php.get(id).local, 'D:/dev/a'); // 보내지 않은 항목은 그대로
});

test('포트 제안: 8100부터, 쓰는 번호는 건너뛴다', () => {
  const { php } = setup();
  assert.strictEqual(php.suggestPort(), 8100);
  php.save(proj({ port: 8100 }));
  php.save(proj({ name: 'B', local: 'D:/dev/b', port: 8101 }));
  assert.strictEqual(php.suggestPort(), 8102);
});

test('메모 저장, 사용 중인 버전 집계, 삭제', () => {
  const { php, raw } = setup();
  const a = php.save(proj()), b = php.save(proj({ name: 'B', local: 'D:/dev/b', port: 8101, version: 'PHP 7.4' }));
  php.save(proj({ name: 'C', local: 'D:/dev/c', port: 8102 }));
  php.saveMemo(a, '# 메모');
  assert.strictEqual(php.get(a).memo, '# 메모');
  assert.deepStrictEqual(php.versionsInUse(), { 'PHP 8.2': 2, 'PHP 7.4': 1 });
  php.remove(b);
  assert.strictEqual(raw().length, 2);
  assert.throws(() => php.get(b), /찾을 수 없습니다/);
  assert.throws(() => php.remove(b), /찾을 수 없습니다/);
});

test('php --ini 출력에서 php.ini 경로를 뽑는다', () => {
  assert.strictEqual(parseIni('Configuration File (php.ini) Path: C:\\Windows\nLoaded Configuration File:         C:\\php\\php.ini\nScan for additional .ini files in: (none)\n'), 'C:\\php\\php.ini');
  assert.strictEqual(parseIni('Loaded Configuration File:         (none)\n'), '');
  assert.strictEqual(parseIni(''), '');
});

test('문서 루트: 비우거나 하위 폴더만 허용하고, 절대 경로·드라이브·.. 로 밖으로 나가는 값은 거부한다', () => {
  const { php } = setup();
  const id = php.save(proj({ docroot: ' public ' }));
  assert.strictEqual(php.get(id).docroot, 'public');
  assert.doesNotThrow(() => php.save({ id, docroot: 'web/public' }));
  assert.doesNotThrow(() => php.save({ id, docroot: '' }));
  for (const bad of ['/etc', 'C:/Windows', 'C:public', '..', '../x', 'a/../../x']) assert.throws(() => php.save({ id, docroot: bad }), /문서 루트/, bad);
  assert.strictEqual(docrootOf('D:/dev/a', ''), 'D:/dev/a');
  assert.strictEqual(docrootOf('D:/dev/a', 'public'), path.join('D:/dev/a', 'public'));
  assert.throws(() => docrootOf('D:/dev/a', '../b'), /상대 경로/);
});
