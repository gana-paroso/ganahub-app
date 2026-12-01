const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { createPhpServer } = require('../src/phpServer');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ganahub-phps-'));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

/** php.exe 를 흉내 내는 가짜 프로세스. kill 하면 종료 이벤트를 낸다. */
const fakeChild = () => {
  const c = new EventEmitter();
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 4242; c.killed = false;
  c.kill = () => { c.killed = true; setImmediate(() => c.emit('exit', 1)); };
  return c;
};

/** 가짜 spawn 과 "포트가 열렸다"를 흉내 내는 연결 확인을 끼운 관리자. */
function setup(extra = {}) {
  const calls = [], children = [], logs = [], states = [];
  const spawn = (...args) => { calls.push(args); const c = fakeChild(); children.push(c); extra.onSpawn?.(c); return c; };
  const srv = createPhpServer({ spawn, isFree: async () => true, canConnect: async () => extra.ready ?? true, onLog: (id, l) => logs.push(l), onState: s => states.push(s), readyTimeout: 400 });
  return { srv, calls, children, logs, states, exe: process.execPath, docroot: tmp() };
}

test('시작: 127.0.0.1 에만 열고 문서 루트와 작업 폴더를 지정한다', async () => {
  const { srv, calls, states, exe, docroot } = setup();
  const r = await srv.start({ id: 'a', exePath: exe, docroot, port: 8123 });
  assert.deepStrictEqual(calls[0].slice(0, 2), [exe, ['-S', '127.0.0.1:8123', '-t', docroot]]);
  assert.strictEqual(calls[0][2].cwd, docroot);
  assert.deepStrictEqual([r.port, srv.isRunning('a'), srv.status('a').running, srv.status('a').port], [8123, true, true, 8123]);
  assert.deepStrictEqual(states, [{ id: 'a', running: true, port: 8123, startedAt: r.startedAt }]);
  assert.deepStrictEqual(Object.keys(srv.runningAll()), ['a']);
});

test('이미 쓰는 포트·이미 실행 중·없는 실행 파일·없는 문서 루트는 실행하지 않는다', async () => {
  const held = net.createServer(); await new Promise(r => held.listen(0, '127.0.0.1', r));
  try {
    const calls = [], srv = createPhpServer({ spawn: (...a) => { calls.push(a); return fakeChild(); } }); // 포트 검사는 진짜
    await assert.rejects(srv.start({ id: 'a', exePath: process.execPath, docroot: tmp(), port: held.address().port }), /이미 사용 중/);
    assert.strictEqual(calls.length, 0);
  } finally { held.close(); }
  const { srv, exe, docroot } = setup();
  await assert.rejects(srv.start({ id: 'a', exePath: path.join(docroot, 'no.exe'), docroot, port: 8123 }), /PHP 실행 파일/);
  await assert.rejects(srv.start({ id: 'a', exePath: exe, docroot: path.join(docroot, 'nope'), port: 8123 }), /문서 루트/);
  await srv.start({ id: 'a', exePath: exe, docroot, port: 8123 });
  await assert.rejects(srv.start({ id: 'a', exePath: exe, docroot, port: 8124 }), /이미 실행 중/);
});

test('포트가 열리기 전에 프로세스가 끝나면 마지막 로그와 함께 실패하고 실행 중으로 남지 않는다', async () => {
  const { srv, exe, docroot, states } = setup({ ready: false, onSpawn: c => setImmediate(() => { c.stderr.emit('data', 'Failed to listen on 127.0.0.1:8123\n'); c.emit('exit', 1); }) });
  await assert.rejects(srv.start({ id: 'a', exePath: exe, docroot, port: 8123 }), /서버를 시작하지 못했어요\nFailed to listen/);
  assert.strictEqual(srv.isRunning('a'), false);
  assert.deepStrictEqual(states, []);
});

test('포트가 끝내 열리지 않으면 프로세스를 정리하고 실패한다', async () => {
  const { srv, exe, docroot, children } = setup({ ready: false });
  await assert.rejects(srv.start({ id: 'a', exePath: exe, docroot, port: 8123 }), /시작하지 못했어요/);
  assert.strictEqual(children[0].killed, true);
  assert.strictEqual(srv.isRunning('a'), false);
});

test('로그: stdout·stderr 를 줄 단위로 모으고 최근 줄만 돌려준다', async () => {
  const { srv, exe, docroot, children, logs } = setup();
  await srv.start({ id: 'a', exePath: exe, docroot, port: 8123 });
  children[0].stdout.emit('data', 'first\r\nsecond\n\n');
  assert.deepStrictEqual(srv.status('a').log, ['first', 'second']);
  children[0].stderr.emit('data', Array.from({ length: 600 }, (_, i) => `line ${i}`).join('\n'));
  const log = srv.status('a').log;
  assert.deepStrictEqual([log.length, log[0], log.at(-1)], [300, 'line 300', 'line 599']);
  assert.strictEqual(logs.length, 602); // 화면으로는 모든 줄이 전달된다
  srv.clearLog('a');
  assert.deepStrictEqual(srv.status('a').log, []);
});

test('중지: 프로세스를 끝내고, 마지막 로그는 중지한 뒤에도 볼 수 있다', async () => {
  const { srv, exe, docroot, children, states } = setup();
  await srv.start({ id: 'a', exePath: exe, docroot, port: 8123 });
  await srv.stop('a');
  assert.strictEqual(children[0].killed, true);
  assert.strictEqual(srv.isRunning('a'), false);
  assert.deepStrictEqual(states.at(-1), { id: 'a', running: false, unexpected: false });
  assert.ok(srv.status('a').log.some(l => l.startsWith('[종료]')));
  await srv.stop('a'); // 이미 멈춘 서버를 또 멈춰도 오류가 아니다
});

test('예기치 않은 종료는 상태 이벤트로 알리고 목록에서 뺀다', async () => {
  const { srv, exe, docroot, children, states } = setup();
  await srv.start({ id: 'a', exePath: exe, docroot, port: 8123 });
  children[0].emit('exit', 255);
  assert.deepStrictEqual(states.at(-1), { id: 'a', running: false, unexpected: true });
  assert.deepStrictEqual([srv.isRunning('a'), srv.runningAll()], [false, {}]);
});

test('전체 종료: 실행 중인 서버를 모두 끝낸다', async () => {
  const { srv, exe, docroot, children } = setup();
  await srv.start({ id: 'a', exePath: exe, docroot, port: 8123 });
  await srv.start({ id: 'b', exePath: exe, docroot, port: 8124 });
  await srv.stopAll();
  assert.deepStrictEqual([children[0].killed, children[1].killed, Object.keys(srv.runningAll())], [true, true, []]);
});

// ───── 실제 PHP 로 확인 (설치되어 있을 때만) ─────
const phpExe = [process.env.PHP_EXE, 'C:/php/8.3/php.exe', 'C:/php/8.4/php.exe'].find(p => p && fs.existsSync(p));
test('실제 PHP: 서버가 응답하고, 중지하면 포트가 풀린다', { skip: !phpExe && 'PHP 가 설치되어 있지 않아요' }, async () => {
  const docroot = tmp(), port = await freePort();
  fs.writeFileSync(path.join(docroot, 'index.php'), '<?php echo "hello " . $_SERVER["REQUEST_URI"];');
  const logs = [], srv = createPhpServer({ onLog: (id, l) => logs.push(l) });
  await srv.start({ id: 'a', exePath: phpExe, docroot, port });
  try {
    assert.strictEqual(await (await fetch(`http://127.0.0.1:${port}/x?y=1`)).text(), 'hello /x?y=1');
    await new Promise(r => setTimeout(r, 200));
    assert.ok(logs.some(l => l.includes('/x?y=1')), '요청 로그가 모인다');
    await assert.rejects(srv.start({ id: 'b', exePath: phpExe, docroot, port }), /이미 사용 중/);
  } finally { await srv.stop('a'); }
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});
