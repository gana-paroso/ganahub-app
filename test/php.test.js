const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPhp } = require('../src/php');

const db = { host: '192.168.0.10', port: 3306, user: 'u', password: '비밀', name: 'd' };
const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ganahub-php-'));
  const put = (name, v) => fs.writeFileSync(path.join(dir, name), typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  put('a.json', { id: 'a', rev: 3, name: '나', memo: '처음', sftp: { host: '', port: 22 }, prodDb: db, prodOnly: true, devDb: null, 새필드: 1 });
  put('b.json', { id: 'b', name: '가', archived: true, prodOnly: false, devDb: db, domains: [{ label: '운영', url: 'https://x.example' }] });
  put('store.json', { v: 1 });
  return { dir, put, php: createPhp(() => dir, { user: () => 'me' }), raw: n => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) };
};

test('목록: store.json 은 빼고, 보관은 뒤로, 깨진 파일은 따로 알리고, 비밀번호는 주지 않는다', async () => {
  const { php, put } = setup();
  put('c.json', '{ 깨짐');
  const { items, broken } = await php.list();
  assert.deepStrictEqual(items.map(p => p.id), ['a', 'b']);
  assert.deepStrictEqual(broken, ['c']);
  assert.ok(!JSON.stringify(items).includes('비밀'));
  assert.strictEqual(items[0].sftp, null); // host 가 비어 있으면 SFTP 없음
  assert.strictEqual(items[0].devDb, null); // prodOnly 면 운영 DB 를 같이 쓴다
  assert.strictEqual(items[1].devDb.hasPassword, true);
});

test('비밀번호는 요청한 항목만 돌려주고, 폴더 밖이나 store.json 은 읽지 않는다', async () => {
  const { php } = setup();
  assert.strictEqual(await php.reveal('a', 'prodDb'), '비밀');
  await assert.rejects(php.reveal('a', 'memo'), /알 수 없는/);
  for (const bad of ['../a', 'store', '']) await assert.rejects(php.get(bad), /잘못된/, bad);
  await assert.rejects(php.get('none'), /찾을 수 없습니다/);
});

test('메모 저장: memo, rev, updatedBy, updatedAt 만 바꾸고 나머지는 보존한다', async () => {
  const { php, raw, dir } = setup();
  const before = raw('a.json');
  assert.strictEqual((await php.saveMemo('a', '# 새 메모', '처음')).memo, '# 새 메모');
  const after = raw('a.json');
  assert.match(after.updatedAt, /Z$/);
  assert.deepStrictEqual(after, { ...before, memo: '# 새 메모', rev: 4, updatedBy: 'me', updatedAt: after.updatedAt });
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['a.json', 'b.json', 'store.json']); // 임시 파일이 남지 않는다
});

test('그 사이 메모가 바뀌었으면 덮어쓰지 않는다', async () => {
  const { php, raw } = setup();
  await assert.rejects(php.saveMemo('a', '내 메모', '옛 메모'), /먼저 바뀌었어요/);
  assert.strictEqual(raw('a.json').memo, '처음');
});
