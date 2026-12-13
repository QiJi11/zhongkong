// 圆头像守卫：页面上画圆头像（crop.face）一律配 faceUrl。
// 头像库里配了近照（head）的，crop.face 是按近照算的；拿全身图（avatarUrl、l.url）配它会裁错地方。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, fixture } from './fixture.mjs';
import { roleFace } from '../lib/notify.mjs';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app', 'public');

test('圆头像的裁切（crop.face）只和 faceUrl 一起用', () => {
  const bad = [];
  for (const f of fs.readdirSync(PUBLIC).filter((n) => n.endsWith('.js'))) {
    fs.readFileSync(path.join(PUBLIC, f), 'utf8').split('\n').forEach((line, i) => {
      const m = line.match(/setBg\(([^,]+),\s*([^,]+),\s*[^)]*crop\??\.face/);
      if (m && !/faceUrl\b/.test(m[2])) bad.push(`${f}:${i + 1}  ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], '圆头像要写成 setBg(el, X.faceUrl, X.crop.face)：配了近照的头像，crop.face 是按近照算的');
});

async function setup(t) {
  const f = await fixture(t);
  const dir = path.join(f.home, 'avatars');
  fs.mkdirSync(dir);
  const library = {
    'ai-claude.webp': { engine: 'claude', face: [120, 45, 3] },
    'ai-chatgpt.webp': { engine: 'codex' },
    'ai-gemini.webp': { engine: 'gemini' },
    'ai-chatgpt-reviewer.webp': {}, 'ai-claude-designer.webp': {}, 'ai-claude-temp.webp': {},
    'ai-claude-2.webp': {}, 'ai-kimi.webp': {}, 'ai-deepseek.webp': {},
  };
  const save = () => {
    f.C.writeJSON(path.join(dir, 'library.json'), library);
    for (const file of Object.keys(library)) fs.writeFileSync(path.join(dir, file), file);
  };
  save();
  const request = await api(f);
  const read = async (id) => (await request('/api/state')).body.roles.find((r) => r.id === id);
  return { ...f, dir, library, save, request, read };
}

test('新装后审查官换家只换显示，页面和通知都按底图、未登记的职位图、带近照的职位图更新', async (t) => {
  const { C, zk, dir, home, library, save, read } = await setup(t);
  const check = async (file, face = file) => {
    const r = await read('reviewer');
    assert.equal(r.image, 'ai-chatgpt-reviewer.webp');
    assert.equal(r.imagePicked, undefined);
    assert.equal(r.customAvatar, false);
    assert.equal(r.avatarUrl, '/avatars/' + file);
    assert.equal(r.faceUrl, '/avatars/' + face);
    assert.deepEqual(roleFace(r.id, home), { file: path.join(dir, face), crop: r.crop.face, tint: r.color });
  };
  await check('ai-chatgpt-reviewer.webp');
  assert.equal(fs.existsSync(C.ROLES_FILE), false);
  zk(['role', 'set', '审查官', 'claude']);
  const version = C.rolesVersion();
  await check('ai-claude.webp');
  const file = 'ai-claude-reviewer.webp', head = 'ai-claude-reviewer-head.webp';
  fs.writeFileSync(path.join(dir, file), 'full');
  await check(file);
  library[file] = { head: { file: head, crop: [108, 45, 42] }, card: [112, 50, 5] };
  fs.writeFileSync(path.join(dir, head), 'head');
  save();
  await check(file, head);
  assert.deepEqual((await read('reviewer')).crop, { face: [108, 45, 42], card: [112, 50, 5] });
  assert.equal(C.rolesVersion(), version);
});

test('旧表借用同系列职位图算自动，上传、其他模型和特殊版本保留', async (t) => {
  const { C, dir, read, home } = await setup(t);
  fs.writeFileSync(path.join(dir, 'role-ideas-1.png'), 'upload');
  const images = { frontend: 'ai-claude-designer.webp', research: 'ai-chatgpt.webp', ideas: 'role-ideas-1.png',
    checker: 'ai-kimi.webp', copywriter: 'ai-deepseek.webp', cfo: 'ai-claude-2.webp' };
  C.saveRoles(C.loadRoles().map((r) => images[r.id] ? { ...r, image: images[r.id], engine: 'claude' } : r));
  for (const [id, file] of Object.entries(images)) {
    const r = await read(id);
    const custom = !['frontend', 'research'].includes(id);
    assert.equal(r.customAvatar, custom, id);
    assert.equal(r.avatarUrl, '/avatars/' + (custom ? file : 'ai-claude.webp'), id);
    assert.equal(path.basename(roleFace(id, home).file), path.basename(r.faceUrl), id);
  }
});

test('选图与上传都会记住选择，换家保留，恢复默认后重新按职位和工具选图', async (t) => {
  const { request, read, C, home } = await setup(t);
  const post = async (body) => {
    const res = await request('/api/roles/reviewer/avatar', 'POST', { ...body, version: C.rolesVersion() });
    assert.equal(res.code, 200);
  };
  const change = async (engine) => {
    const res = await request('/api/roles/assign', 'POST', { id: 'reviewer', engine, version: C.rolesVersion() });
    assert.equal(res.code, 200);
    return res.body.roles.find((r) => r.id === 'reviewer');
  };
  await post({ library: 'ai-chatgpt-reviewer.webp' });
  const picked = await change('claude');
  assert.deepEqual([picked.imagePicked, picked.customAvatar, picked.avatarUrl], [true, true, '/avatars/ai-chatgpt-reviewer.webp']);
  assert.equal(path.basename(roleFace('reviewer', home).file), picked.image);
  await post({ reset: true });
  assert.equal((await read('reviewer')).avatarUrl, '/avatars/ai-claude.webp');
  await post({ dataUrl: 'data:image/png;base64,YQ==', focus: 33 });
  const upload = await change('codex');
  assert.equal(upload.imagePicked, true);
  assert.equal(upload.customAvatar, true);
  assert.match(upload.avatarUrl, /^\/avatars\/role-reviewer-\d+\.png$/);
  assert.deepEqual(roleFace('reviewer', home).crop, ['cover', 50, 33]);
  await post({ reset: true });
  const auto = await read('reviewer');
  assert.deepEqual([auto.imagePicked, auto.image, auto.focus, auto.customAvatar, auto.avatarUrl],
    [undefined, undefined, undefined, false, '/avatars/ai-chatgpt-reviewer.webp']);
});
