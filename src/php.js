// PHP 프로젝트 조회: NAS 폴더의 *.json 한 개가 프로젝트 하나다. (store.json 은 제외)
// 등록·수정·삭제는 다른 관리 프로그램이 하므로, 여기서는 읽기와 메모 저장만 한다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { atomicWrite, pool } = require('./projects');

const SKIP = 'store.json';
const str = v => (v === null || v === undefined ? '' : String(v));

/** 접속정보를 화면용으로 바꾼다. 비밀번호는 빼고 등록 여부만 준다. host 가 비어 있으면 접속정보가 없는 것이다. */
const conn = c => (c && c.host ? { host: str(c.host), port: str(c.port), user: str(c.user), name: str(c.name), hasPassword: !!c.password } : null);

const view = (id, d) => ({
  id, name: str(d.name) || id, memo: str(d.memo), phpVersion: str(d.phpVersion), remoteRoot: str(d.remoteRoot),
  domains: (Array.isArray(d.domains) ? d.domains : []).map(x => ({ label: str(x?.label), url: str(x?.url) })),
  archived: d.archived === true, prodOnly: d.prodOnly === true,
  sftp: conn(d.sftp), prodDb: conn(d.prodDb), devDb: d.prodOnly === true ? null : conn(d.devDb)
});

/**
 * NAS 의 PHP 프로젝트를 읽는 기능을 만든다. getDir 은 전역 설정의 PHP 프로젝트 경로를 돌려준다.
 * @author gana-paroso
 * @since 2026-12-22
 */
function createPhp(getDir, { user = () => os.userInfo().username } = {}) {
  const fileOf = id => {
    const name = `${id}.json`;
    if (!id || path.basename(name) !== name || name.toLowerCase() === SKIP) throw new Error('잘못된 프로젝트 ID입니다');
    return path.join(getDir(), name);
  };

  /** 파일 하나를 읽는다. 오류 안내에 파일 내용(접속정보)이 섞이지 않도록 파싱 오류는 문구를 바꾼다. */
  async function read(id) {
    let text;
    try { text = await fs.promises.readFile(fileOf(id), 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') throw new Error('PHP 프로젝트를 찾을 수 없습니다. 다른 프로그램에서 삭제되었을 수 있어요');
      throw e;
    }
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { data = null; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('프로젝트 파일의 형식이 올바르지 않습니다');
    return data;
  }

  /** 전체 목록(보관 프로젝트는 뒤로). 읽지 못한 파일은 broken 에 ID 만 담고 나머지는 보여 준다. */
  async function list() {
    const names = (await fs.promises.readdir(getDir())).filter(n => n.toLowerCase().endsWith('.json') && n.toLowerCase() !== SKIP);
    const broken = [];
    const rows = await pool(names, 8, async n => {
      const id = n.slice(0, -5);
      try { return view(id, await read(id)); } catch { broken.push(id); return null; }
    });
    const items = rows.filter(Boolean).sort((a, b) => a.archived - b.archived || a.name.localeCompare(b.name, 'ko'));
    return { items, broken };
  }

  const get = async id => view(id, await read(id));

  /** 비밀번호 원문. 화면에서 보기·복사를 눌렀을 때만 쓴다. kind: 'sftp' | 'prodDb' | 'devDb' */
  async function reveal(id, kind) {
    if (!['sftp', 'prodDb', 'devDb'].includes(kind)) throw new Error('알 수 없는 항목입니다');
    return str((await read(id))[kind]?.password);
  }

  /**
   * 메모만 저장한다. 최신 파일을 다시 읽어 memo, rev, updatedBy, updatedAt 만 바꾼다.
   * base 는 화면이 읽어 갔던 메모다. 그 사이 다른 사람이 메모를 바꿨으면 덮어쓰지 않는다.
   * @author gana-paroso
   * @since 2026-12-22
   */
  async function saveMemo(id, memo, base) {
    const data = await read(id);
    if (str(data.memo) !== str(base)) throw new Error('다른 곳에서 메모가 먼저 바뀌었어요. 작성한 내용을 복사해 두고 목록에서 다시 열어 주세요');
    Object.assign(data, { memo: str(memo), rev: (Number(data.rev) || 0) + 1, updatedBy: user(), updatedAt: new Date().toISOString() });
    await atomicWrite(fileOf(id), data);
    return view(id, data);
  }

  return { list, get, reveal, saveMemo };
}

module.exports = { createPhp };
