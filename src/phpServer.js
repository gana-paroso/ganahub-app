// PHP 내장 서버(`php -S`) 관리: 프로젝트별로 실행·중지하고, 출력을 로그로 모아 화면에 전달한다.
// 서버는 127.0.0.1 에만 열어 사내 네트워크에 노출되지 않게 하고, 인자는 배열로 넘겨 셸을 거치지 않는다.
const fs = require('fs');
const net = require('net');
const { spawn: realSpawn } = require('child_process');

const MAX_LOG = 500; // 프로젝트별로 보관하는 로그 줄 수
const READY_TIMEOUT = 5000; // 포트가 열릴 때까지 기다리는 시간
const HOST = '127.0.0.1';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 포트로 연결이 되는지(누군가 이미 듣고 있는지). */
const canConnect = port => new Promise(resolve => {
  const s = net.connect({ port, host: HOST });
  s.setTimeout(500);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
  s.once('timeout', () => { s.destroy(); resolve(false); });
});

/** 포트를 쓸 수 있는지. Windows 는 다른 프로그램이 모든 주소(0.0.0.0)로 열어 둔 포트에도 특정 주소로 열 수 있어서, 연결이 되는지도 함께 본다. */
const isFree = port => new Promise(resolve => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, HOST, () => s.close(() => canConnect(port).then(used => resolve(!used))));
});

const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/**
 * PHP 서버 관리자를 만든다. 시험할 때 spawn, isFree, canConnect 를 가짜로 바꿀 수 있다.
 * onLog(id, line): 로그 한 줄이 생길 때, onState(상태): 시작·중지·예기치 않은 종료일 때 부른다.
 * @author gana-paroso
 * @since 2026-12-01
 */
function createPhpServer({ spawn = realSpawn, isFree: free = isFree, canConnect: connect = canConnect, onLog = () => {}, onState = () => {}, readyTimeout = READY_TIMEOUT } = {}) {
  const servers = new Map(); // id → 실행 중인 서버
  const logs = new Map(); // id → 로그 (중지한 뒤에도 마지막 로그를 볼 수 있게 남긴다)

  const addLog = (id, text) => {
    const buf = logs.get(id) || [];
    logs.set(id, buf);
    for (const line of String(text).split(/\r?\n/)) {
      if (!line.trim()) continue;
      buf.push(line);
      if (buf.length > MAX_LOG) buf.shift();
      onLog(id, line);
    }
  };

  /**
   * 서버를 시작한다. 포트가 열릴 때까지 기다리고, 그 전에 끝나면 마지막 로그와 함께 실패로 알린다.
   * @author gana-paroso
   * @since 2026-12-01
   */
  async function start({ id, exePath, docroot, port }) {
    if (servers.has(id)) throw new Error('이미 실행 중이에요');
    if (!fs.existsSync(exePath)) throw new Error(`PHP 실행 파일을 찾을 수 없습니다: ${exePath}`);
    if (!isDir(docroot)) throw new Error(`문서 루트 폴더를 찾을 수 없습니다: ${docroot}`);
    if (!(await free(port))) throw new Error(`${port}번 포트를 이미 사용 중이에요. 다른 프로그램이나 이전에 남은 PHP 서버일 수 있어요`);
    if (servers.has(id)) throw new Error('이미 실행 중이에요'); // 포트를 확인하는 사이에 또 시작된 경우

    logs.set(id, []);
    const child = spawn(exePath, ['-S', `${HOST}:${port}`, '-t', docroot], { cwd: docroot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const s = { id, port, pid: child.pid, startedAt: Date.now(), child, stopping: false, exited: false, started: false };
    servers.set(id, s);
    child.stdout?.on('data', d => addLog(id, d));
    child.stderr?.on('data', d => addLog(id, d)); // php -S 는 요청 로그와 경고를 stderr 로 내보낸다
    child.on('error', e => { addLog(id, `[오류] ${e.message}`); s.exited = true; });
    child.on('exit', code => {
      s.exited = true;
      if (servers.get(id) === s) servers.delete(id);
      addLog(id, `[종료] 서버가 종료되었어요 (코드 ${code})`);
      if (s.started) onState({ id, running: false, unexpected: !s.stopping });
    });

    const t0 = Date.now();
    let ready = false;
    while (!s.exited && Date.now() - t0 < readyTimeout) {
      if (await connect(port)) { ready = true; break; }
      await sleep(100);
    }
    if (!ready) {
      const tail = (logs.get(id) || []).filter(l => !l.startsWith('[종료]')).slice(-5).join('\n');
      s.stopping = true;
      if (!s.exited) child.kill();
      servers.delete(id);
      throw new Error(`서버를 시작하지 못했어요${tail ? `\n${tail}` : ''}`);
    }
    s.started = true;
    onState({ id, running: true, port, startedAt: s.startedAt });
    return { port, pid: s.pid, startedAt: s.startedAt };
  }

  /** 서버를 중지하고 종료를 기다린다. 실행 중이 아니면 아무것도 하지 않는다. */
  async function stop(id) {
    const s = servers.get(id);
    if (!s) return;
    s.stopping = true;
    await new Promise(resolve => {
      if (s.exited) return resolve();
      s.child.once('exit', resolve);
      s.child.kill();
      setTimeout(resolve, 3000); // 종료 신호를 못 받아도 영원히 기다리지 않는다
    });
    servers.delete(id);
  }

  const stopAll = () => Promise.all([...servers.keys()].map(stop));
  const isRunning = id => servers.has(id);

  /** 한 프로젝트의 상태와 로그 꼬리. */
  function status(id) {
    const s = servers.get(id);
    return { running: !!s, port: s ? s.port : 0, startedAt: s ? s.startedAt : 0, pid: s ? s.pid : 0, log: (logs.get(id) || []).slice(-300) };
  }

  /** 실행 중인 서버 전체: { id: { port, startedAt } }. 목록의 "실행 중" 표시에 쓴다. */
  const runningAll = () => Object.fromEntries([...servers].map(([id, s]) => [id, { port: s.port, startedAt: s.startedAt }]));

  const clearLog = id => { logs.set(id, []); };

  return { start, stop, stopAll, isRunning, status, runningAll, clearLog };
}

module.exports = { createPhpServer, isFree, canConnect };
