// 会话主持的端到端测试：几个真实的 mcp.js 进程，一个主持，其余参加；席位按会话分配。
// 用法：node test/host.js（端口 8884 / 8885，数据放临时目录，不碰正在用的 data/）
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8884, PORT2 = 8885; // 8885 给「自动启动」用
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmit-host-'));
const DATA = path.join(TMP, 'data'), DATA2 = path.join(TMP, 'data2');
const kids = [];
const pids = new Set(); // 自动启动的服务器不是子进程，结束时按 pid 关
let srv = null;

function startServer(extra = {}) {
  const p = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT, DATA_DIR: DATA, WAIT_MS: '1500', HOST: '127.0.0.1', GAP_MS: '300', OFFLINE_MS: '1500', ONLINE_GRACE: '2500', JOIN_MS: '3000', ...extra } });
  kids.push(p);
  srv = p;
  p.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  return new Promise((res) => p.stdout.on('data', (d) => String(d).includes('已启动') && res()));
}
const stopServer = () => new Promise((res) => { srv.once('exit', res); srv.kill(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 一个 AI 会话。SEAT 都配成 D：模拟同一个应用（同一份配置）开了几个会话
function session(app, env = {}) {
  const p = spawn(process.execPath, ['mcp.js'], { cwd: ROOT, env: { ...process.env, SEAT: 'D', APP: app, ROUNDTABLE_URL: BASE, WAIT_SEC: '1.5', SWARMIT_AUTOSTART: '0', ...env } });
  kids.push(p);
  const pending = new Map();
  let id = 0;
  readline.createInterface({ input: p.stdout }).on('line', (l) => { const m = JSON.parse(l); pending.get(m.id)?.(m); pending.delete(m.id); });
  const call = async (name, args = {}) => {
    const r = await new Promise((res) => { const i = ++id; pending.set(i, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name, arguments: args } }) + '\n'); });
    return { text: r.result.content[0].text, err: !!r.result.isError };
  };
  const must = async (name, args) => { const r = await call(name, args); assert.ok(!r.err, `${app} ${name}: ${r.text}`); return r.text; };
  const no = async (name, args, re) => { const r = await call(name, args); assert.ok(r.err && re.test(r.text), `${app} ${name} 应该被拒：${r.text}`); };
  return { p, call, must, no };
}
const state = async () => (await fetch(`${BASE}/api/state`)).json();
async function until(fn, ms = 8000, what = '') {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('等待超时 ' + what); await sleep(80); }
}
// 主持一直等到出现某段文字
const hostUntil = (h, re) => until(async () => { const t = await h.must('host_wait'); return re.test(t) && t; }, 12000, String(re));

let step = 0;
const ok = (msg) => console.log(`  ✓ ${++step}. ${msg}`);

try {
  await startServer();
  const host = session('Claude Code'), cc = session('Claude Code'), codex = session('Codex', { SEAT: 'B' });

  // ---- 没说加入就不算参加 ----
  await cc.no('wait_for_update', {}, /还没有加入/);
  await cc.no('host_wait', {}, /没有主持/);
  await cc.no('host_act', { action: 'approve', user_said: '行' }, /没有主持/);
  assert.deepEqual(Object.keys((await state()).seats), []);
  ok('没说「加入」的会话不占席位、不算在线，参与和主持的工具都会被拒');

  // ---- 主持开场，等人到齐 ----
  await host.no('host_discussion', {}, /没有进行中的讨论/);
  let t = await host.must('host_discussion', { question: '要不要拆微服务？', context: '三人团队', msg_chars: 100 });
  assert.match(t, /你是主持/);
  assert.match(t, /到了 0\/2/);
  assert.match(t, /加入 swarmit/);
  await host.no('join', {}, /正在主持/);
  await host.no('wait_for_update', {}, /你是这场讨论的主持/);
  t = await cc.must('join');
  assert.match(t, /席位是「丁」/);
  t = await hostUntil(host, /到了 1\/2/);
  assert.match(t, /丁（Claude Code）/);
  assert.equal((await state()).room, null);
  await host.no('host_act', { action: 'start' }, /至少要 2 个/);
  t = await codex.must('join');
  assert.match(t, /席位是「乙」/);
  assert.match(t, /要不要拆微服务/); // 到齐就开场，加入的返回里就有命题和该做什么
  await hostUntil(host, /讨论开始了，参与者：乙（Codex）、丁（Claude Code）/);
  let s = await state();
  assert.deepEqual(s.room.participants, ['B', 'D']);
  assert.equal(s.room.host.app, 'Claude Code');
  ok('主持发起后等人；两个参与者到齐自动开场；主持不占席位');

  // ---- 同一份配置（SEAT=D）的第三个会话 ----
  const cc2 = session('Claude Code');
  t = await cc2.must('join');
  assert.match(t, /席位是「甲」/);
  s = await state();
  assert.deepEqual(s.room.participants, ['A', 'B', 'D']);
  ok('同一个应用的第二个会话分到另一个席位，不会互相覆盖');

  // ---- 主持只看总结；提问由主持转达 ----
  const all = [cc2, codex, cc];
  for (const [i, x] of all.entries()) await x.must('post_message', { text: `开场第${i}条` });
  s = await until(async () => { const v = await state(); return v.room.phase === 'summary' && v; });
  const by = { A: cc2, B: codex, D: cc };
  await by[s.room.rounds[0].summarizer].must('post_summary', { now: '拆不拆', agreed: ['先做单体'], disputes: ['乙要预留接口'], focus: '接口', progress: true });
  t = await hostUntil(host, /先做单体/);
  assert.doesNotMatch(t, /开场第1条/); // 原话不发给主持，省用量
  assert.match(t, /进行中/);
  await codex.must('ask_user', { question: '有上线日期吗？' });
  t = await hostUntil(host, /有上线日期吗/);
  assert.match(t, /停下来/);
  await host.no('host_act', { action: 'answer' }, /user_said/);
  await cc.no('host_act', { action: 'answer', user_said: '三月' }, /你是参与者/);
  await host.must('host_act', { action: 'answer', user_said: '三月一号' });
  t = await codex.must('wait_for_update');
  assert.match(t, /用户（主持转达）回答了乙的提问「有上线日期吗？」：\n三月一号/);
  ok('主持拿到总结和提问，拿不到原话；没有用户原话不能替用户回答；参与者不能冒充主持');

  // ---- 主持能自己定的、不能自己定的 ----
  for (const x of all) await x.call('get_board'); // 刷新在线
  await host.no('host_act', { action: 'move_on' }, /还在线/);
  await host.no('host_act', { action: 'remove', seat: '甲' }, /没有掉线/);
  await host.must('host_act', { action: 'note', user_said: '别忘了成本' });
  await codex.must('post_message', { text: '同意', ready: true });
  await cc.must('post_message', { text: '同意', ready: true });
  await until(async () => { await codex.call('get_board'); await cc.call('get_board'); return (await state()).needs.some((n) => n.kind === 'offline' && n.seat === 'A'); });
  t = await hostUntil(host, /甲已经 \d+ 分钟没动静/);
  await host.must('host_act', { action: 'remove', seat: '甲' }); // 掉线的可以自己移出
  s = await state();
  assert.deepEqual(s.room.participants, ['B', 'D']);
  assert.match(s.room.events.find((e) => e.type === 'removed').text, /主持会话把甲移出/);
  ok('还在线的不能由主持自己跳过或移出；掉线的可以，记成「主持决定」');

  // ---- 服务器重启：会话和主持都接得回来 ----
  await stopServer();
  await startServer();
  assert.match(await cc.must('get_board'), /你是丁/);
  assert.match(await codex.must('get_board'), /你是乙/);
  await host.must('host_wait');
  s = await state();
  assert.deepEqual([s.seats.B.online, s.seats.D.online], [true, true]);
  ok('服务器重启后，参与者自动接回原来的席位，主持接着主持');

  // ---- 过目、通过、留记录 ----
  await by[s.room.rounds[1].summarizer].must('post_summary', { now: '定稿', agreed: ['先做单体'], disputes: [], progress: true });
  s = await state();
  await by[s.room.drafter].must('post_draft', { text: '结论：先做单体，三月一号上线。' });
  await by[s.room.drafter === 'B' ? 'D' : 'B'].must('vote', { agree: true });
  t = await hostUntil(host, /要用户过目共同结论/);
  assert.match(t, /结论：先做单体，三月一号上线/);
  await host.no('host_act', { action: 'approve' }, /user_said/);
  await host.no('host_act', { action: 'dismiss', user_said: '散会' }, /还没结束/);
  t = await host.must('host_act', { action: 'approve', user_said: '可以，就这样' });
  assert.match(t, /这场结束了/);
  assert.match(t, /结论：先做单体/);
  s = await state();
  assert.equal(s.room.phase, 'done');
  assert.deepEqual(s.room.relays.map((x) => [x.action, x.said]), [['answer', '三月一号'], ['note', '别忘了成本'], ['remove', null], ['approve', '可以，就这样']]);
  const md = await (await fetch(`${BASE}/api/export.md`)).text();
  assert.match(md, /主持：Claude Code/);
  assert.match(md, /主持转达：通过。用户原话：「可以，就这样」/);
  assert.match(md, /主持决定：移出甲/);
  ok('通过必须带用户原话；结束时主持拿到完整结论；转达和主持自己的决定都留在记录和导出里');

  // ---- 代码模式：直接用某个目录所在的仓库，不用先配置 ----
  const REPO = path.join(TMP, 'my-app');
  fs.mkdirSync(path.join(REPO, 'src'), { recursive: true });
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: REPO, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  git('init', '-q', '-b', 'main');
  git('config', 'core.quotePath', 'true');
  const unicodePath = 'src/说明.txt';
  fs.writeFileSync(path.join(REPO, 'src', 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(REPO, unicodePath), '使用说明\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(REPO, 'src', 'a.txt'), 'two\n'); // 没提交的改动
  await host.no('host_discussion', { question: 'x', mode: 'code' }, /repo/);
  await host.no('host_discussion', { question: 'x', mode: 'code', repo: TMP }, /不是 git 仓库/);
  for (const x of [cc, codex]) await x.call('wait_for_update');
  t = await host.must('host_discussion', { question: '改 a.txt', mode: 'code', repo: path.join(REPO, 'src') });
  assert.match(t, /没提交的改动/);
  s = await until(async () => { for (const x of [cc, codex]) await x.call('get_board'); const v = await state(); return v.room.question === '改 a.txt' && v; });
  assert.equal(s.room.code.repo, 'my-app');
  assert.equal(s.room.code.error, null);
  assert.match(await codex.must('read_file', { path: 'src/a.txt' }), /one/);
  const [, ...files] = (await codex.must('list_files', { path: 'src' })).split('\n');
  assert.deepEqual(files, ['src/a.txt', unicodePath]);
  assert.match(await codex.must('read_file', { path: files[1] }), /使用说明/);
  const lan = await (await fetch(`${BASE}/api/admin/submit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'x', mode: 'code', repo: REPO }) })).json();
  assert.match(lan.error, /选一个仓库/); // 网页不能随便指定目录
  t = await host.must('host_act', { action: 'cancel', user_said: '先不做了' });
  assert.match(t, /这场结束了/);
  ok('代码模式能直接用当前项目的仓库（子目录也行），有没提交的改动会提醒；网页不能指定任意目录');

  // ---- 没进展时主持自己定；接手主持 ----
  for (const x of [cc, codex]) await x.call('wait_for_update');
  await host.must('host_discussion', { question: '接手测试' });
  await until(async () => { for (const x of [cc, codex]) await x.call('get_board'); return (await state()).room.question === '接手测试'; });
  const host2 = session('Claude Code');
  t = await host2.must('host_discussion', {});
  assert.match(t, /你接手主持/);
  await host.no('host_act', { action: 'note', user_said: 'x' }, /没有主持/);
  for (let i = 0; i < 3; i++) {
    for (const x of [cc, codex]) await x.must('post_message', { text: `第${i}轮`, ready: false });
    s = await state();
    await by[s.room.rounds[s.room.round].summarizer].must('post_summary', { now: '僵持', disputes: ['都不让'], focus: '再谈', progress: false });
  }
  t = await hostUntil(host2, /你来定：连续两轮没有进展/);
  assert.doesNotMatch(t, /停下来/);
  s = await state();
  assert.deepEqual([s.needs, s.hostNeeds.map((n) => n.kind), s.waitingOn, s.hostOn], [[], ['stall'], ['host'], true]); // 主持在处理，网页不叫用户
  await host2.must('host_act', { action: 'finalize' });
  s = await state();
  assert.equal(s.room.phase, 'draft');
  assert.match(s.room.events.map((e) => e.text).join('\n'), /主持决定直接起草结论/);
  await host2.must('host_act', { action: 'cancel', user_said: '停' });
  ok('连续两轮没进展由主持决定；主持会话关了，另一个会话能接手');

  // ---- 旧版 mcp.js（不带会话编号）还能用，但不能抢别人的席位 ----
  const old = async (seat) => (await fetch(`${BASE}/api/agent/get_board`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seat, app: 'old' }) })).json();
  for (const x of [cc, codex]) await x.call('get_board');
  assert.match((await old('D')).text, /已经被别的会话用着/);
  assert.ok(!(await old('F')).isError);
  ok('旧版 mcp.js 照常能用，不能抢新会话的席位');

  // ---- 散会、退出、待命超时 ----
  await cc.call('wait_for_update'); // 先读完上一场剩下的
  const w = cc.call('wait_for_update');
  await sleep(150);
  t = await host2.must('host_act', { action: 'dismiss', user_said: '散会' });
  assert.match(t, /已散会：3 个/);
  assert.match((await w).text, /散会/);
  await cc.no('wait_for_update', {}, /散会/);
  assert.deepEqual(Object.values((await state()).seats).filter((x) => x.online), []);
  await cc.must('join');
  assert.match(await cc.must('leave'), /已退出/);
  await stopServer();
  await startServer({ STANDBY_MIN: '0.03' }); // 1.8 秒
  await cc.must('join');
  t = await until(async () => { const r = await cc.call('wait_for_update'); return /自动退出/.test(r.text) && r.text; });
  assert.match(t, /不用再调用/);
  ok('散会叫醒并放走所有待命的；能退出再加入；待命太久自动退出');

  // ---- 服务器没开：自动启动；重复启动不报错也不动数据 ----
  const env2 = { ROUNDTABLE_URL: `http://127.0.0.1:${PORT2}`, DATA_DIR: DATA2, SWARMIT_AUTOSTART: '1', HOST: '127.0.0.1' };
  const h3 = session('Claude Code', env2);
  const w3 = await h3.call('wait_for_update');
  assert.ok(w3.err && /连不上/.test(w3.text)); // 只有加入和主持会启动它
  t = await h3.must('host_discussion', { question: '自动启动' });
  assert.match(t, /已经在后台启动/);
  assert.match(t, /你是主持/);
  const ping = async () => (await fetch(`http://127.0.0.1:${PORT2}/api/ping`)).json();
  const { pid, auto } = await ping();
  pids.add(pid);
  assert.equal(auto, true);
  const again = spawnSync(process.execPath, ['server.js'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, PORT: PORT2, DATA_DIR: DATA2, HOST: '127.0.0.1' } });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /已经在运行（由 AI 会话在后台启动）/);
  assert.match(again.stdout, new RegExp(String(pid)));
  // 会话连同它的子进程一起被结束，服务器还在
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(h3.p.pid), '/T', '/F']); else h3.p.kill('SIGKILL');
  await sleep(300);
  assert.equal((await ping()).pid, pid);
  ok('服务器没开时由主持在后台启动；再手动启动会提示已在运行；会话关掉后服务器还在');

  console.log(`\n全部通过（${step} 项）`);
} catch (e) {
  console.error('\n失败：', e);
  process.exitCode = 1;
} finally {
  for (const k of kids) k.kill();
  for (const pid of pids) { try { process.kill(pid); } catch {} }
  await sleep(300);
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
