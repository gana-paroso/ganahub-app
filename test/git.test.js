// Git 기능: 임시 폴더에 원격(bare) 저장소와 두 개발자의 복제본을 만들어 실제 git 으로 확인한다.
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const git = require('../src/git');

const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
const write = (repo, rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };

/** 원격 하나와 복제본 둘(me: 앱에서 보는 저장소, other: 다른 개발자)을 만든다. 첫 커밋은 이미 push 되어 있다. */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ganahub-git-'));
  const remote = path.join(root, 'remote.git'), me = path.join(root, 'me'), other = path.join(root, 'other');
  execFileSync('git', ['init', '--bare', '-b', 'main', remote]);
  for (const [dir, name] of [[me, 'me'], [other, 'other']]) {
    execFileSync('git', ['clone', '-q', remote, dir]);
    g(dir, 'config', 'user.name', name); g(dir, 'config', 'user.email', `${name}@example.com`); g(dir, 'config', 'commit.gpgsign', 'false');
  }
  write(me, 'README.md', '처음');
  g(me, 'add', '-A'); g(me, 'commit', '-q', '-m', '첫 커밋'); g(me, 'push', '-q', '-u', 'origin', 'HEAD:main');
  g(other, 'pull', '-q', 'origin', 'main');
  return { root, remote, me, other };
}

test('저장소가 아닌 폴더는 안내 문구를 돌려준다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ganahub-nogit-'));
  const r = await git.summary(dir);
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.length > 0);
});

test('요약: 브랜치, 원격 추적, 변경 파일(한글·공백 이름, 새 파일 포함)', async () => {
  const { me } = setup();
  write(me, '한글 문서.txt', 'x'); write(me, 'sub/new file.txt', 'y'); write(me, 'README.md', '수정');
  const s = await git.summary(me);
  assert.deepStrictEqual([s.ok, s.branch, s.upstream, s.ahead, s.behind, s.uncommitted], [true, 'main', 'origin/main', 0, 0, 3]);
  assert.deepStrictEqual(s.changedFiles.map(f => f.path).sort(), ['README.md', 'sub/new file.txt', '한글 문서.txt']);
  assert.deepStrictEqual(s.changedFiles.find(f => f.path === 'README.md').status, 'M');
  assert.strictEqual(s.changedFiles.find(f => f.path === '한글 문서.txt').status, '??');
  assert.deepStrictEqual([s.lastCommit.message, s.lastCommit.author], ['첫 커밋', 'me']);
});

test('원격 변경 확인 → 받아올 커밋 목록 → pull', async () => {
  const { me, other } = setup();
  write(other, '화면.txt', '새 파일'); g(other, 'add', '-A'); g(other, 'commit', '-q', '-m', '결재 화면 오류 수정'); g(other, 'push', '-q');
  const before = await git.fetchStatus(me);
  assert.deepStrictEqual([before.ok, before.behind, before.ahead], [true, 1, 0]);
  assert.deepStrictEqual([before.incoming[0].message, before.incoming[0].author], ['결재 화면 오류 수정', 'other']);
  assert.strictEqual(before.remoteAuthor, 'other');
  const p = await git.pull(me);
  assert.strictEqual(p.ok, true);
  assert.ok(fs.existsSync(path.join(me, '화면.txt')));
  assert.strictEqual((await git.fetchStatus(me)).behind, 0);
});

test('원격에 닿지 못하면 오류 문구와 함께 로컬 변경은 그대로 알려 준다', async () => {
  const { me } = setup();
  g(me, 'remote', 'set-url', 'origin', path.join(os.tmpdir(), 'ganahub-없는-원격.git'));
  write(me, 'a.txt', 'x');
  const r = await git.fetchStatus(me);
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.length > 0);
  assert.strictEqual(r.uncommitted, 1);
});

test('Commit & Push: 고른 파일만 커밋하고 나머지는 그대로 남는다', async () => {
  const { me, other } = setup();
  write(me, 'a.txt', 'A'); write(me, 'b.txt', 'B');
  const r = await git.commitAndPush(me, { message: '한 파일만', files: ['a.txt'] });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual((await git.summary(me)).changedFiles.map(f => f.path), ['b.txt']);
  g(other, 'pull', '-q', 'origin', 'main');
  assert.ok(fs.existsSync(path.join(other, 'a.txt')));
  assert.ok(!fs.existsSync(path.join(other, 'b.txt')));
  assert.strictEqual(g(other, 'log', '-1', '--format=%s').trim(), '한 파일만');
});

test('푸시만: 커밋해 두고 push 하지 않은 것을 올린다', async () => {
  const { me, remote } = setup();
  write(me, 'a.txt', 'A'); g(me, 'add', '-A'); g(me, 'commit', '-qm', '미푸시');
  assert.strictEqual((await git.summary(me)).ahead, 1);
  const r = await git.commitAndPush(me, { message: '', tag: '', files: [] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(g(remote, 'log', '-1', '--format=%s', 'main').trim(), '미푸시');
  assert.strictEqual((await git.summary(me)).ahead, 0);
});

test('Commit & Push: 메시지 없이 커밋하려 하면 거부한다', async () => {
  const { me } = setup();
  write(me, 'a.txt', 'A');
  const r = await git.commitAndPush(me, { message: '  ', files: ['a.txt'] });
  assert.deepStrictEqual([r.ok, /커밋 메시지/.test(r.error)], [false, true]);
});

test('태그: 변경 없이 태그만 push 하고, 추천 버전을 올려 준다', async () => {
  const { me, remote } = setup();
  assert.deepStrictEqual((await git.latestTag(me)).suggestions, { patch: 'v0.0.1', minor: 'v0.1.0', major: 'v1.0.0' });
  const r = await git.commitAndPush(me, { message: '', tag: 'v1.2.3', files: [] });
  assert.strictEqual(r.ok, true);
  assert.match(r.output, /태그 v1\.2\.3 push 완료/);
  assert.match(g(remote, 'tag'), /v1\.2\.3/);
  g(me, 'tag', 'v1.10.0'); g(me, 'push', '-q', 'origin', 'v1.10.0'); g(me, 'tag', 'beta'); g(me, 'push', '-q', 'origin', 'beta');
  const t = await git.latestTag(me);
  assert.deepStrictEqual([t.latest, t.suggestions.patch, t.suggestions.minor, t.suggestions.major], ['v1.10.0', 'v1.10.1', 'v1.11.0', 'v2.0.0']); // 1.10 > 1.2, 형식이 다른 태그는 무시
});

test('커밋과 태그를 함께: 커밋 push 뒤에 태그 push', async () => {
  const { me, remote } = setup();
  write(me, 'a.txt', 'A');
  const r = await git.commitAndPush(me, { message: '릴리즈', tag: 'v2.0.0' });
  assert.strictEqual(r.ok, true);
  assert.match(g(remote, 'tag'), /v2\.0\.0/);
  assert.strictEqual(g(remote, 'log', '-1', '--format=%s', 'main').trim(), '릴리즈');
});

test('태그 이름에 옵션처럼 보이거나 위험한 값은 git 에 넘기지 않는다', async () => {
  const { me, remote } = setup();
  for (const tag of ['-d', '--force', 'a b', 'a;b', '$(x)', '']) {
    if (!tag) continue;
    const r = await git.commitAndPush(me, { message: 'm', tag, files: [] });
    assert.deepStrictEqual([tag, r.ok], [tag, false]);
  }
  assert.strictEqual(g(remote, 'tag').trim(), '');
});

test('이미 있는 태그를 다시 만들면 실패 사유를 돌려준다', async () => {
  const { me } = setup();
  await git.commitAndPush(me, { message: '', tag: 'v1.0.0', files: [] });
  const r = await git.commitAndPush(me, { message: '', tag: 'v1.0.0', files: [] });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /태그 생성 실패/);
});

test('git status -z 해석: 새 파일, 수정, 이름 변경, 한글·공백 경로', () => {
  assert.deepStrictEqual(git.parseStatus(' M a.txt\0?? 한글 폴더/새 파일.txt\0R  new.txt\0old.txt\0D  gone.txt\0'), [
    { status: 'M', path: 'a.txt' }, { status: '??', path: '한글 폴더/새 파일.txt' }, { status: 'R', path: 'new.txt' }, { status: 'D', path: 'gone.txt' }
  ]);
  assert.deepStrictEqual(git.parseStatus(''), []);
});

// ───── PHP 관리: 처음 내려받기, 폴더 상태 판별, 앞으로만 받기(ff-only) ─────
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ganahub-dir-'));

test('주소 비교: 접속 방식·계정·끝의 .git 과 /·대소문자·scp 형식 차이는 같은 저장소로 본다', () => {
  const bs = String.fromCharCode(92);
  assert.ok(git.sameRepoUrl('https://github.com/Org/Repo.git', 'git@github.com:org/repo.git'));
  assert.ok(git.sameRepoUrl('https://user:pw@github.com/org/repo/', 'https://github.com/org/repo'));
  assert.ok(git.sameRepoUrl(`C:${bs}x${bs}r.git`, 'C:/x/r'));
  assert.ok(!git.sameRepoUrl('https://a.example/b.git', 'https://a.example/c.git'));
  assert.ok(!git.sameRepoUrl('', ''));
});

test('폴더 상태: 없음 · 비어 있음 · 파일만 있음 · 저장소(주소 같음/다름) · 다른 저장소의 하위 폴더', async () => {
  const { remote, me } = setup(), base = tmp();
  assert.deepStrictEqual(await git.inspectDir(path.join(base, 'none'), remote), { state: 'missing' });
  assert.deepStrictEqual(await git.inspectDir(base, remote), { state: 'empty' });
  write(base, 'a.txt', 'x');
  assert.deepStrictEqual(await git.inspectDir(base, remote), { state: 'notrepo' });
  const same = await git.inspectDir(me, remote);
  assert.deepStrictEqual([same.state, same.sameRemote], ['repo', true]);
  assert.strictEqual((await git.inspectDir(me, 'https://example.com/other.git')).sameRemote, false);
  write(me, 'sub/file.txt', 'y');
  assert.strictEqual((await git.inspectDir(path.join(me, 'sub'), remote)).state, 'notrepo'); // 상위 폴더가 저장소여도 이 폴더는 루트가 아니다
});

test('내려받기: 없는 폴더에 받으면 그 폴더가 루트가 되고, 저장소 이름의 하위 폴더는 생기지 않는다', async () => {
  const { remote } = setup(), dest = path.join(tmp(), 'a', 'project');
  const r = await git.clone(remote, dest);
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(fs.existsSync(path.join(dest, '.git')) && fs.existsSync(path.join(dest, 'README.md')));
  assert.ok(!fs.existsSync(path.join(dest, 'remote')) && !fs.existsSync(path.join(dest, 'remote.git')));
  assert.deepStrictEqual(await git.inspectDir(dest, remote).then(s => [s.state, s.sameRemote]), ['repo', true]);
});

test('내려받기: 빈 폴더에는 받고, 파일이 있는 폴더·옵션처럼 보이는 주소는 거부하며, 실패하면 새로 만든 폴더를 남기지 않는다', async () => {
  const { remote } = setup(), base = tmp();
  assert.strictEqual((await git.clone(remote, base)).ok, true); // base 는 이미 있는 빈 폴더
  assert.ok(fs.existsSync(path.join(base, 'README.md')));
  const full = tmp(); write(full, 'keep.txt', 'x');
  const r = await git.clone(remote, full);
  assert.strictEqual(r.ok, false);
  assert.ok(fs.existsSync(path.join(full, 'keep.txt')));
  assert.strictEqual((await git.clone('--upload-pack=evil', path.join(tmp(), 'x'))).ok, false);
  assert.strictEqual((await git.clone('', path.join(tmp(), 'x'))).ok, false);
  const gone = path.join(tmp(), 'new'), bad = await git.clone(path.join(tmp(), 'no-such.git'), gone);
  assert.strictEqual(bad.ok, false);
  assert.ok(!fs.existsSync(gone));
});

test('Pull(ff-only): 최신이면 성공, 원격에 새 커밋이 있으면 반영, 갈라지면 diverged 로 알리고 병합은 옵션 없이 부르면 된다', async () => {
  const { me, other } = setup();
  assert.strictEqual((await git.pull(me, null, { ffOnly: true })).ok, true);
  write(other, 'o.txt', '1'); g(other, 'add', '-A'); g(other, 'commit', '-q', '-m', '다른 개발자'); g(other, 'push', '-q');
  assert.strictEqual((await git.pull(me, null, { ffOnly: true })).ok, true);
  assert.ok(fs.existsSync(path.join(me, 'o.txt')));
  write(other, 'o2.txt', '2'); g(other, 'add', '-A'); g(other, 'commit', '-q', '-m', '원격 두 번째'); g(other, 'push', '-q');
  write(me, 'm.txt', '3'); g(me, 'add', '-A'); g(me, 'commit', '-q', '-m', '내 커밋'); // 양쪽이 갈라진다
  const d = await git.pull(me, null, { ffOnly: true });
  assert.deepStrictEqual([d.ok, d.diverged], [false, true]);
  assert.ok(!fs.existsSync(path.join(me, 'o2.txt'))); // 아무것도 바뀌지 않았다
  const m = await git.pull(me, null);
  assert.strictEqual(m.ok, true, m.error);
  assert.ok(fs.existsSync(path.join(me, 'o2.txt')) && fs.existsSync(path.join(me, 'm.txt')));
});
