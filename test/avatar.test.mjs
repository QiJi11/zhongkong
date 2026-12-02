// 圆头像守卫：页面上画圆头像（crop.face）一律配 faceUrl。
// 头像库里配了近照（head）的，crop.face 是按近照算的；拿全身图（avatarUrl、l.url）配它会裁错地方。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
