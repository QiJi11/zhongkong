// Windows 版第 5 步纯函数测试与 .ps1 脚本静态/编码检查（Mac 与 Windows 都能跑，不弹真实通知或窗口）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyWinTrashPath,
  isWinFixedDriveType,
  parsePickFolderResult,
  parseTrashResult,
  powershellArgs,
  powershellCommand,
  stripPathQuotes,
} from '../lib/platform.mjs';
import {
  buildToastXml,
  escapeXml,
  isAllowedNotifyUrl,
  notify,
  parseToastResult,
  resolveWinNotifyUrl,
  winNotifyPort,
} from '../lib/notify.mjs';
import {
  autoConfirmNoticeText,
  checkAutoConfirm,
  checkKinds,
  checkRebuild,
  compareSemver,
  latestWinInstallInfo,
  parseWinUninstallReg,
  winInstallCandidates,
} from '../lib/secretary.mjs';
import * as C from '../lib/core.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN_DIR = path.join(REPO, 'lib', 'win');
const PS1_FILES = ['toast.ps1', 'pick-folder.ps1', 'trash.ps1'];

test('stripPathQuotes：Windows 去掉粘贴路径外层一对双引号，Mac 保持原样', () => {
  assert.equal(stripPathQuotes('  "C:\\Users\\张三\\我的 项目"  ', 'win32'), 'C:\\Users\\张三\\我的 项目');
  assert.equal(stripPathQuotes('"C:\\foo\\"', 'win'), 'C:\\foo\\');
  assert.equal(stripPathQuotes('""C:\\foo""', 'win32'), '"C:\\foo"');
  assert.equal(stripPathQuotes('"C:\\unmatched', 'win32'), '"C:\\unmatched');
  assert.equal(stripPathQuotes("'C:\\single'", 'win32'), "'C:\\single'");
  assert.equal(stripPathQuotes('""', 'win32'), '');
  assert.equal(stripPathQuotes('"/Users/a"', 'darwin'), '"/Users/a"');
  assert.equal(stripPathQuotes('  /Users/a  ', 'mac'), '/Users/a');
  assert.equal(stripPathQuotes(123, 'win32'), 123);
  assert.equal(stripPathQuotes(null, 'win32'), null);
});

test('powershellCommand 与 powershellArgs：固定使用 Bypass 与 -File，选文件夹可加 -STA', () => {
  assert.equal(
    powershellCommand({
      env: { SystemRoot: 'D:\\Windows' },
      exists: (f) => f === 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    }),
    'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.equal(powershellCommand({ env: {}, exists: () => false }), 'powershell.exe');

  assert.deepEqual(powershellArgs('C:\\zk\\lib\\win\\toast.ps1'), [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    'C:\\zk\\lib\\win\\toast.ps1',
  ]);
  assert.deepEqual(powershellArgs('C:\\zk\\lib\\win\\pick-folder.ps1', ['-Prompt', '选文件夹'], { sta: true }), [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-STA',
    '-File',
    'C:\\zk\\lib\\win\\pick-folder.ps1',
    '-Prompt',
    '选文件夹',
  ]);
});

test('Toast XML 转义与链接白名单：特殊字符与 $(calc) 原样转义，仅放行 zhongkong://open 与 127.0.0.1', () => {
  const tricky = '<"&\'$(calc)中文\x00\x08\x1f';
  assert.equal(escapeXml(tricky), '&lt;&quot;&amp;&apos;$(calc)中文');

  assert.equal(isAllowedNotifyUrl('zhongkong://open'), true);
  assert.equal(isAllowedNotifyUrl('zhongkong://open#job=cx-1&flash=1'), true);
  assert.equal(isAllowedNotifyUrl('http://127.0.0.1:7788/'), true);
  assert.equal(isAllowedNotifyUrl('http://127.0.0.1:8080/#overview=1&flash=1'), true);

  for (const bad of [
    '',
    'zhongkong://other#a',
    'zhongkong://open-evil',
    'http://localhost:7788/',
    'http://127.0.0.1:0/',
    'http://127.0.0.1:65536/',
    'http://127.0.0.1:7788',
    'http://evil.example/#x',
    'https://127.0.0.1:7788/',
    'javascript:alert(1)',
    'file:///C:/Windows/System32/calc.exe',
    'zhongkong://open#a" onclick="x',
    'zhongkong://open#a\nb',
  ]) {
    assert.equal(isAllowedNotifyUrl(bad), false, bad);
  }

  assert.equal(resolveWinNotifyUrl('#project=%E4%B8%AD%E6%8E%A7&view=now', { appInstalled: true, port: 7788 }), 'zhongkong://open#project=%E4%B8%AD%E6%8E%A7&view=now');
  assert.equal(resolveWinNotifyUrl('inbox=in-1&flash=1', { appInstalled: false, port: 7799 }), 'http://127.0.0.1:7799/#inbox=in-1&flash=1');
  assert.equal(resolveWinNotifyUrl('a b<c>"d\'%ZZ', { appInstalled: false, port: 0 }), 'http://127.0.0.1:7788/#a%20b%3Cc%3E%22d%27%25ZZ');

  const xml = buildToastXml({
    title: '<"&\'$(calc)中文',
    subtitle: '副标题 & <1>',
    body: '正文 "引用"',
    url: 'http://127.0.0.1:7788/#project=a&view=now',
    iconPath: 'file:///C:/my%20dir/mac/icon.png',
  });
  assert.ok(xml.includes('activationType="protocol" launch="http://127.0.0.1:7788/#project=a&amp;view=now"'));
  assert.ok(xml.includes('<text>&lt;&quot;&amp;&apos;$(calc)中文</text>'));
  assert.ok(xml.includes('<text>副标题 &amp; &lt;1&gt;</text>'));
  assert.ok(xml.includes('<text>正文 &quot;引用&quot;</text>'));
  assert.ok(xml.includes('<image placement="appLogoOverride" src="file:///C:/my%20dir/mac/icon.png" />'));

  const noLinkXml = buildToastXml({ title: '普通', url: 'javascript:alert(1)' });
  assert.ok(!noLinkXml.includes('launch='));
});

test('parseToastResult、winNotifyPort 与 Windows 分支 notify()：走 stdin JSON、记失败原因、读端口优先级', (t) => {
  assert.deepEqual(parseToastResult(0, '\uFEFF{"ok":true,"status":"toast","url":"zhongkong://open#job=1"}', ''), {
    ok: true,
    status: 'toast',
    url: 'zhongkong://open#job=1',
  });
  assert.deepEqual(parseToastResult(2, '{"ok":false,"status":"disabled","reason":"请去设置开启"}', ''), {
    ok: false,
    status: 'toast-disabled',
    reason: '请去设置开启',
  });
  assert.equal(parseToastResult(1, '', '系统错误').status, 'toast-failed');
  assert.equal(parseToastResult(null, '', 'timeout').status, 'toast-failed');
  assert.equal(parseToastResult(0, 'not-json', '').status, 'toast-failed');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-win-notify-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  fs.mkdirSync(path.join(home, 'mac'), { recursive: true });
  fs.writeFileSync(path.join(home, 'mac', 'icon.png'), 'png');
  fs.writeFileSync(path.join(home, 'state', 'detected.json'), JSON.stringify({ port: 7701 }));
  assert.equal(winNotifyPort(home, {}), 7701);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port: 7702 }));
  assert.equal(winNotifyPort(home, {}), 7702);
  fs.writeFileSync(path.join(home, 'state', 'settings.json'), '\uFEFF' + JSON.stringify({ port: 7703 }));
  assert.equal(winNotifyPort(home, {}), 7703);
  assert.equal(winNotifyPort(home, { ZK_PORT: '7704' }), 7704);
  assert.equal(winNotifyPort(home, { ZK_PORT: 'bad' }), 7703);

  const calls = [];
  const resOk = notify('标'.repeat(200), '文'.repeat(5000), {
    home,
    platform: 'win',
    sender: 'backend',
    subtitle: '小标题',
    link: 'job=cx-1&flash=1',
    runWin: (payload, h, log) => {
      calls.push({ payload, h, log });
      return { ok: true, status: 'toast' };
    },
  });
  assert.equal(resOk, 'toast');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.title.length, 120);
  assert.equal(calls[0].payload.body.length, 4000);
  assert.equal(calls[0].payload.subtitle, '小标题');
  assert.equal(calls[0].payload.link, 'job=cx-1&flash=1');
  assert.equal(calls[0].payload.port, 7703);
  assert.equal(calls[0].payload.icon, path.join(home, 'mac', 'icon.png'));

  const errors = [];
  const resDisabled = notify('<"&\'$(calc)中文', '正文', {
    home,
    platform: 'win',
    onError: (m) => errors.push(m),
    runWin: () => ({ ok: false, status: 'toast-disabled', reason: '请打开「设置 → 系统 → 通知」开启' }),
  });
  assert.equal(resDisabled, 'toast-disabled');
  assert.deepEqual(errors, ['请打开「设置 → 系统 → 通知」开启']);
  const errLog = fs.readFileSync(path.join(home, 'state', 'notifier', 'notify-errors.log'), 'utf8');
  assert.ok(errLog.includes('<"&\'$(calc)中文'));
  assert.ok(errLog.includes('请打开「设置 → 系统 → 通知」开启'));
});

test('回收站纯函数：UNC/盘根/非本机硬盘/任何异常一律走 _已删除 兜底', () => {
  for (const safe of ['C:\\Users\\张三\\我的 项目', 'D:/proj/a b', '\\\\?\\C:\\long\\path\\测试']) {
    assert.equal(classifyWinTrashPath(safe), 'check', safe);
  }
  for (const fb of [
    '',
    null,
    undefined,
    'relative\\path',
    'C:relative',
    'C:\\',
    'D:/',
    '\\\\?\\C:\\',
    '\\\\server\\share\\folder',
    '//server/share/folder',
    '\\\\?\\UNC\\server\\share\\folder',
  ]) {
    assert.equal(classifyWinTrashPath(fb), 'fallback', String(fb));
  }

  assert.equal(isWinFixedDriveType('Fixed'), true);
  assert.equal(isWinFixedDriveType('fixed'), true);
  for (const bad of ['Removable', 'Network', 'CDRom', 'Ram', 'Unknown', 'NoRootDirectory', '', null, undefined]) {
    assert.equal(isWinFixedDriveType(bad), false, String(bad));
  }

  assert.deepEqual(parseTrashResult(0, '\uFEFF{"ok":true,"where":"回收站"}', '', { exists: false }), {
    ok: true,
    where: '回收站',
  });
  // 原路径还在、退出码非 0、超时 status=null、fallback=true、坏 JSON 都绝不报告成功
  assert.equal(parseTrashResult(0, '{"ok":true,"where":"回收站"}', '', { exists: true }).ok, false);
  assert.equal(parseTrashResult(3, '{"ok":false,"fallback":true,"reason":"drive-not-fixed"}', '', { exists: true }).ok, false);
  assert.equal(parseTrashResult(1, '', '拒绝访问', { exists: true }).ok, false);
  assert.equal(parseTrashResult(null, '', 'timeout', { exists: true }).ok, false);
  assert.equal(parseTrashResult(0, 'oops', '', { exists: false }).ok, false);
});

test('选文件夹结果解析：中文和空格路径不丢，取消/超时/出错分开返回', () => {
  assert.deepEqual(parsePickFolderResult(null, '\uFEFF{"status":"ok","path":"C:\\\\Users\\\\张三\\\\我的 项目\\\\"}', ''), {
    path: 'C:\\Users\\张三\\我的 项目',
  });
  assert.deepEqual(parsePickFolderResult(null, '{"status":"ok","path":"C:\\\\"}', ''), {
    path: 'C:\\',
  });
  assert.deepEqual(parsePickFolderResult(null, '{"status":"cancelled"}', ''), { cancelled: true });
  assert.match(parsePickFolderResult(Object.assign(new Error('t'), { killed: true, code: 'ETIMEDOUT' }), '', '').error, /超时/);
  assert.match(parsePickFolderResult(new Error('boom'), '', '权限不足').error, /权限不足/);
  assert.match(parsePickFolderResult(null, 'invalid-json', '').error, /无法识别/);
});

test('secretary Windows rebuild：文案内涵与安装目录版本/修改时间检查，Mac 说法保持不变', (t) => {
  assert.deepEqual(checkKinds('mac').rebuild, { label: '重新打包 Mac 软件', doneAction: '重新打包了 Mac 软件' });
  assert.deepEqual(checkKinds('win').rebuild, { label: '重新安装中控软件', doneAction: '重新安装了中控软件' });
  assert.equal(autoConfirmNoticeText('rebuild', 'mac'), '用户已经重新打包了 Mac 软件，接着做');
  assert.equal(autoConfirmNoticeText('rebuild', 'win'), '用户已经重新安装了中控软件，接着做');

  assert.equal(compareSemver('0.2.0', '0.2.1'), -1);
  assert.equal(compareSemver('0.2.0', '0.2.0'), 0);
  assert.equal(compareSemver('v1.0.0', '0.9.9'), 1);
  assert.equal(compareSemver('bad', '0.2.0'), null);

  const regOut = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\other',
    '    DisplayName    REG_SZ    其他软件',
    '    DisplayVersion    REG_SZ    1.0.0',
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\zk',
    '    DisplayName    REG_SZ    中控 0.2.1',
    '    DisplayVersion    REG_SZ    0.2.1',
    '    UninstallString    REG_SZ    "C:\\Users\\Alice\\AppData\\Local\\Programs\\中控\\Uninstall 中控.exe" /currentuser',
    '',
  ].join('\r\n');
  assert.deepEqual(parseWinUninstallReg(regOut), {
    displayName: '中控 0.2.1',
    version: '0.2.1',
    installLocation: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\中控',
  });

  const cands = winInstallCandidates({
    env: { LOCALAPPDATA: 'C:\\Users\\A\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
    regEntry: { installLocation: 'D:\\Apps\\中控' },
  });
  assert.equal(cands[0], 'D:\\Apps\\中控');
  assert.ok(cands.includes('C:\\Users\\A\\AppData\\Local\\Programs\\中控'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-win-install-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const installDir = path.join(tmp, '中控');
  const appPkg = path.join(installDir, 'resources', 'app', 'package.json');
  fs.mkdirSync(path.dirname(appPkg), { recursive: true });
  fs.writeFileSync(path.join(installDir, '中控.exe'), 'exe');
  fs.writeFileSync(appPkg, JSON.stringify({ version: '0.2.0' }));
  const askedAt = Date.now() - 200_000;
  const oldTime = new Date(askedAt - 5000);
  fs.utimesSync(path.join(installDir, '中控.exe'), oldTime, oldTime);
  fs.utimesSync(appPkg, oldTime, oldTime);

  const item = { id: 'in-1', check: 'rebuild', createdAt: askedAt, status: 'open' };
  const opts = { platform: 'win', installDirs: [installDir], wantVersion: '0.2.0', nowMs: askedAt + 120_000 };
  assert.equal(latestWinInstallInfo({ installDirs: [installDir] }).version, '0.2.0');
  assert.equal(checkRebuild(item, opts), false, '修改时间早于提醒');

  const newTime = new Date(askedAt + 10_000);
  fs.utimesSync(path.join(installDir, '中控.exe'), newTime, newTime);
  assert.equal(checkRebuild(item, { ...opts, nowMs: askedAt + 50_000 }), false, '未满 60 秒稳定期');
  assert.equal(checkRebuild(item, { ...opts, wantVersion: '0.3.0' }), false, '安装目录版本仍低于目标版本');
  assert.equal(checkRebuild(item, opts), true, '版本达标、时间晚于提醒且已稳定 60 秒');

  fs.writeFileSync(appPkg, JSON.stringify({ version: '0.3.0' }));
  assert.equal(checkRebuild(item, { ...opts, wantVersion: '0.3.0', nowMs: fs.statSync(appPkg).mtimeMs + 61_000 }), true);
  assert.equal(typeof checkAutoConfirm, 'function');
  assert.equal(C.macNotify.length, 2);
});

test('lib/win/*.ps1：只有一个 UTF-8 BOM、全部 CRLF，且满足安全约束', () => {
  for (const name of PS1_FILES) {
    const buf = fs.readFileSync(path.join(WIN_DIR, name));
    assert.ok(
      buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf,
      `${name} 必须以 UTF-8 BOM 开头`,
    );
    assert.ok(
      !(buf.length >= 6 && buf[3] === 0xef && buf[4] === 0xbb && buf[5] === 0xbf),
      `${name} 不能有双 BOM`,
    );
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) assert.equal(i > 0 && buf[i - 1] === 0x0d, true, `${name} 存在非 CRLF 的 LF（字节 ${i}）`);
      if (buf[i] === 0x0d) assert.equal(i + 1 < buf.length && buf[i + 1] === 0x0a, true, `${name} 存在单独 CR（字节 ${i}）`);
    }
  }

  const read = (name) => fs.readFileSync(path.join(WIN_DIR, name), 'utf8').replace(/^\uFEFF/, '');
  const toast = read('toast.ps1');
  const pick = read('pick-folder.ps1');
  const trash = read('trash.ps1');

  for (const kw of ['AppUserModelId', 'ZhongKong', 'DisplayName', 'IconUri', 'ToastNotificationManager', 'SecurityElement', 'OpenStandardInput', 'NotificationSetting', 'zhongkong://open', '127.0.0.1']) {
    assert.ok(toast.includes(kw), `toast.ps1 缺少 ${kw}`);
  }
  assert.doesNotMatch(toast, /\b(Invoke-Expression|iex)\b/i);

  for (const kw of ['FolderBrowserDialog', 'TopMost', 'ShowDialog', 'UTF8Encoding', 'cancelled']) {
    assert.ok(pick.includes(kw), `pick-folder.ps1 缺少 ${kw}`);
  }

  for (const kw of ['Microsoft.VisualBasic', 'DeleteDirectory', 'DeleteFile', 'SendToRecycleBin', 'OnlyErrorDialogs', 'DriveType', 'Fixed', 'ReparsePoint', '回收站']) {
    assert.ok(trash.includes(kw), `trash.ps1 缺少 ${kw}`);
  }
  assert.doesNotMatch(trash, /DeletePermanently|Remove-Item|\brd\s|\bdel\s/i);
});
