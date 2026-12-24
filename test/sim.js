// 端到端模拟：起一个测试服务器，几个 mcp.js 子进程扮演 AI，走真实 MCP stdio 协议把全流程跑一遍。
// 局域网用户用本机的局域网 IP 访问（对服务器来说就是非本机地址）。
// 用法：node test/sim.js
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8881;
const BASE = `http://127.0.0.1:${PORT}`;
const LAN_IP = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
const LAN = `http://${LAN_IP}:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-'));
const kids = [];
let srv = null; // 当前的服务器进程

// 旧版（议程制）的当前场：启动时应被归档
fs.writeFileSync(path.join(DATA, 'room.json'), JSON.stringify({
  id: 'old-1', question: '旧版的讨论', phase: 'issue', createdAt: 1, rev: 1, events: [{ rev: 1, text: 'x' }],
  openings: {}, issues: [], messages: [], finals: {}, apps: {},
}));

function startServer(password = 'pw', extra = {}) {
  const p = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT, DATA_DIR: DATA, WAIT_MS: '1500', HOST: '0.0.0.0', SWARMIT_AUTOSTART: '0', GAP_MS: '300', OFFLINE_MS: '2000', ONLINE_GRACE: '4000', JOIN_MS: '3000', ROUNDTABLE_PASSWORD: password, ...extra } });
  kids.push(p);
  srv = p;
  p.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  return new Promise((res) => p.stdout.on('data', (d) => String(d).includes('已启动') && res()));
}

function agent(seat, app) {
  const p = spawn(process.execPath, ['mcp.js'], { cwd: ROOT, env: { ...process.env, SEAT: seat, APP: app, ROUNDTABLE_URL: BASE, WAIT_SEC: '1.5', SWARMIT_AUTOSTART: '0' } });
  kids.push(p);
  const pending = new Map();
  let id = 0;
  readline.createInterface({ input: p.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    pending.get(m.id)?.(m);
    pending.delete(m.id);
  });
  const rpc = (method, params) => new Promise((res) => { const i = ++id; pending.set(i, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
  let joined = null; // 每个会话先加入；SEAT 只是优先席位，这里各不相同，所以一定拿得到
  const call = async (name, args = {}) => {
    if (name !== 'join') await (joined ||= rpc('tools/call', { name: 'join', arguments: {} }));
    const r = await rpc('tools/call', { name, arguments: args });
    return { text: r.result.content[0].text, err: !!r.result.isError };
  };
  const must = async (name, args) => { const r = await call(name, args); assert.ok(!r.err, `${seat} ${name}: ${r.text}`); return r; };
  return { rpc, call, must, notify: (method) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n') };
}

async function admin(action, body = {}) {
  const r = await fetch(`${BASE}/api/admin/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { ok: r.ok, ...(await r.json()) };
}
const state = async () => (await fetch(`${BASE}/api/state`)).json();
async function lanLogin(nick, password = 'pw') {
  const r = await fetch(`${LAN}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password, nick }) });
  return { ok: r.ok, ...(await r.json()) };
}
function lanUser(token) {
  const h = { 'Content-Type': 'application/json', 'X-Token': token };
  return {
    act: async (action, body = {}) => { const r = await fetch(`${LAN}/api/admin/${action}`, { method: 'POST', headers: h, body: JSON.stringify(body) }); return { ok: r.ok, ...(await r.json()) }; },
    state: async () => (await fetch(`${LAN}/api/state`, { headers: h })).json(),
  };
}
async function until(fn, ms = 6000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('等待超时'); await new Promise((r) => setTimeout(r, 100)); }
}
const stopServer = () => new Promise((res) => { srv.once('exit', res); srv.kill(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sum = (now, extra = {}) => ({ now, agreed: ['都同意先做 A'], disputes: ['部署：甲要单机；乙要集群'], focus: '部署方式', progress: true, ...extra });

let step = 0;
const ok = (msg) => console.log(`  ✓ ${++step}. ${msg}`);

try {
  await startServer();
  const A = agent('A', 'Claude'), B = agent('B', 'Codex'), C = agent('C', 'Antigravity');

  // 协议握手
  const init = await A.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sim', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.match(init.result.instructions, /只有用户提到 swarmit 时才用/); // 普通写代码的会话也会看到，不能一上来就说你是参与者
  A.notify('notifications/initialized');
  const list = await A.rpc('tools/list', {});
  assert.deepEqual(list.result.tools.map((t) => t.name), ['join', 'host_discussion', 'host_wait', 'host_act', 'wait_for_update', 'post_message', 'post_summary', 'post_draft', 'vote', 'ask_user', 'list_files', 'read_file', 'get_diff', 'submit_work', 'propose_change', 'leave', 'get_board']);
  assert.equal((await A.rpc('nope/method', {})).error.code, -32601);
  ok('MCP 握手、工具列表、未知方法报错');

  let r = await A.call('wait_for_update');
  assert.match(r.text, /没有进行中的讨论/);
  await C.call('get_board');
  ok('没有讨论时 wait_for_update 超时返回');

  // 开新讨论；B 在等待中，验证会被唤醒
  const bWait = B.call('wait_for_update');
  await sleep(200);
  assert.equal((await state()).seats.B.waiting, true);
  assert.ok((await admin('submit', { question: '单体还是微服务？', context: '三人小团队', maxRounds: 3, msgChars: 100 })).ok);
  r = await bWait;
  if (!/单体还是微服务/.test(r.text)) r = await B.call('wait_for_update'); // 机器忙时 1.5 秒的等待可能先超时
  assert.match(r.text, /单体还是微服务/);
  assert.match(r.text, /你是乙/);
  let s = await state();
  assert.deepEqual(s.room.participants, ['A', 'B', 'C']);
  ok('等待中的 agent 被新讨论唤醒；在线的三个 AI 自动成为参与者');

  // ---- 开场盲答 ----
  await A.call('wait_for_update');
  await A.must('post_message', { text: '甲的开场：先单体' });
  r = await B.call('wait_for_update');
  assert.match(r.text, /甲 提交了开场答案（1\/3/);
  assert.doesNotMatch(r.text, /先单体/);
  r = await B.call('post_summary', sum('x'));
  assert.ok(r.err && /开场盲答/.test(r.text));
  await B.must('post_message', { text: '乙的开场：微服务' });
  await C.call('wait_for_update');
  await C.must('post_message', { text: '丙的开场：看业务' });
  r = await A.call('wait_for_update');
  assert.match(r.text, /乙的开场：微服务/);
  assert.match(r.text, /丙的开场：看业务/);
  assert.match(r.text, /轮到你写总结/);
  s = await state();
  assert.equal(s.room.phase, 'summary');
  assert.equal(s.room.rounds[0].summarizer, 'A');
  assert.deepEqual(s.waitingOn, ['A']);
  ok('盲答互相看不到，交齐一起公开；开场总结轮到甲');

  // ---- 开场总结 ----
  r = await B.call('post_summary', sum('乙抢着写'));
  assert.ok(r.err && /由甲写/.test(r.text));
  r = await A.call('post_summary', { now: '单体还是微服务', progress: true });
  assert.ok(r.err && /focus/.test(r.text));
  await A.must('post_summary', sum('团队该选单体还是微服务'));
  r = await B.call('wait_for_update');
  assert.match(r.text, /现在在讨论：团队该选单体还是微服务/);
  assert.match(r.text, /✓ 都同意先做 A/);
  assert.match(r.text, /第 1 轮开始/);
  assert.match(r.text, /本轮聚焦：部署方式/);
  ok('只有轮到的人能写总结；缺 focus 被拒；总结和下一轮聚焦推送给所有人');

  // ---- 第 1 轮：AI 向用户提问，讨论暂停 ----
  await B.must('ask_user', { question: '预算上限是多少？' });
  r = await A.call('post_message', { text: '甲第1轮' });
  assert.ok(r.err && /暂停/.test(r.text));
  s = await state();
  assert.deepEqual(s.waitingOn, ['user']);
  const askNeed = s.needs.find((n) => n.kind === 'ask');
  assert.equal(askNeed.seat, 'B');
  r = await B.call('ask_user', { question: '再问一个' });
  assert.ok(r.err && /已有一个问题/.test(r.text));
  assert.ok((await admin('answer', { id: askNeed.id, text: '每月 2000 元' })).ok);
  r = await A.call('wait_for_update');
  assert.match(r.text, /每月 2000 元/);
  assert.match(r.text, /讨论继续/);
  assert.equal((await state()).needs.length, 0);
  ok('ask_user 暂停讨论、网页出现“需要你”；回答后推送给所有 AI 并继续');

  // ---- 第 1、2 轮：连续两轮没进展 → 暂停等用户 ----
  await A.must('post_message', { text: '甲第1轮' });
  await A.must('post_message', { text: '甲第1轮（改）', ready: true });
  await B.must('post_message', { text: '乙第1轮' });
  await C.must('post_message', { text: '丙第1轮' });
  s = await state();
  assert.equal(s.room.rounds[1].msgs.A.text, '甲第1轮（改）');
  assert.equal(s.room.rounds[1].summarizer, 'B');
  await B.must('post_summary', sum('部署方式', { progress: false }));
  s = await state();
  assert.equal(s.room.phase, 'speak'); // 只有甲说可以定稿，不起草
  assert.match(s.room.events.find((e) => e.type === 'summary' && e.author === 'B').text, /可以定稿：甲；还要讨论：乙、丙/);
  for (const x of [A, B, C]) await x.must('post_message', { text: '第2轮' });
  assert.equal((await state()).room.rounds[2].summarizer, 'C');
  await C.must('post_summary', sum('部署方式', { progress: false }));
  s = await state();
  assert.ok(s.room.stall);
  assert.ok(s.needs.some((n) => n.kind === 'stall'));
  r = await A.call('wait_for_update');
  assert.match(r.text, /连续两轮没有实质进展/);
  assert.ok((await admin('stall', { go: 'continue', text: '按单机部署来' })).ok);
  r = await A.call('wait_for_update');
  assert.match(r.text, /按单机部署来/);
  assert.match(r.text, /第 3 轮开始/);
  ok('公开前可覆盖发言；只有部分人 ready 不会起草；总结人轮流（甲→乙→丙）；连续两轮没进展暂停，用户指示后继续');

  // ---- 第 3 轮＝上限：总结后直接起草 ----
  for (const x of [A, B, C]) await x.must('post_message', { text: '第3轮' });
  await A.must('post_summary', sum('收尾', { focus: '' }));
  s = await state();
  assert.equal(s.room.phase, 'draft');
  assert.equal(s.room.drafter, 'A');
  r = await B.call('wait_for_update');
  assert.match(r.text, /已到 3 轮上限/);
  ok('到最大轮数后总结即转入起草，起草人＝最后一轮总结人');

  // ---- 起草、投票：反对票先让起草人自己改，最多 3 稿；用户要求修改后再给 3 稿 ----
  r = await B.call('post_draft', { text: '乙抢着起草' });
  assert.ok(r.err && /甲起草/.test(r.text));
  await A.must('post_draft', { text: '第1稿：先单体，单机部署。' });
  await B.must('vote', { agree: true });
  r = await C.call('vote', { agree: false });
  assert.ok(r.err && /reason/.test(r.text));
  await C.must('vote', { agree: false, reason: '没写回滚方案' });
  s = await state();
  assert.equal(s.room.phase, 'draft');
  assert.equal(s.needs.length, 0);
  r = await A.call('wait_for_update');
  assert.match(r.text, /丙反对第 1 稿/);
  assert.match(r.text, /第 2\/3 稿/);
  assert.match(r.text, /没写回滚方案/);
  await A.must('post_draft', { text: '第2稿：先单体，单机部署，保留回滚脚本。' });
  await B.must('vote', { agree: true });
  await C.must('vote', { agree: true });
  s = await state();
  assert.equal(s.room.phase, 'review');
  assert.ok(s.needs.some((n) => n.kind === 'review'));
  ok('反对票让起草人按理由自动改稿；全员同意后才交给用户过目');

  assert.ok((await admin('revise', { text: '写上监控' })).ok);
  r = await A.call('wait_for_update');
  assert.match(r.text, /写上监控/);
  assert.match(r.text, /轮到你起草/);
  for (const v of [3, 4, 5]) {
    await A.must('post_draft', { text: `第${v}稿：先单体，单机部署，回滚脚本，监控。` });
    await B.must('vote', { agree: true });
    await C.must('vote', { agree: false, reason: '仍然担心扩展性' });
    assert.equal((await state()).room.phase, v < 5 ? 'draft' : 'review');
  }
  r = await B.call('wait_for_update');
  assert.match(r.text, /已改满 3 稿/);
  assert.ok((await admin('approve')).ok);
  r = await B.call('wait_for_update');
  assert.match(r.text, /第5稿/);
  assert.match(r.text, /丙：仍然担心扩展性/);
  assert.match(r.text, /本场讨论结束/);
  ok('用户要求修改后 AI 再有 3 稿；改满 3 稿仍有反对就交给用户，通过后反对理由写进保留意见');

  // ---- 匿名 & 导出 ----
  for (const x of [A, B, C]) assert.doesNotMatch((await x.call('get_board')).text, /Claude|Codex|Antigravity/);
  s = await state();
  for (const e of s.room.events) assert.doesNotMatch(e.text, /Claude|Codex|Antigravity/, e.text);
  const md = await (await fetch(`${BASE}/api/export.md`)).text();
  assert.match(md, /共同结论（第 5 稿，甲（Claude） 起草，用户已通过）/);
  assert.match(md, /保留意见/);
  assert.match(md, /丙（Antigravity）：仍然担心扩展性/);
  assert.match(md, /预算上限是多少/);
  assert.match(md, /按单机部署来/);
  r = await A.call('post_message', { text: '我是 Claude' });
  assert.ok(r.err);
  ok('AI 看到的内容不含应用名；导出有结论、保留意见、问答、插话和真实身份');

  r = await A.call('wait_for_update');
  assert.match(r.text, /等下一场/);
  ok('一场结束后 AI 被要求继续等下一场');

  // ---- 局域网：访问控制 ----
  assert.ok(LAN_IP, '没有局域网 IP，无法测试');
  assert.equal((await fetch(`${LAN}/api/state`)).status, 401);
  const agentFromLan = await fetch(`${LAN}/api/agent/get_board`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seat: 'A' }) });
  assert.equal(agentFromLan.status, 403);
  assert.equal((await lanLogin('alice', 'wrong')).ok, false);
  assert.equal((await lanLogin('本机')).ok, false);
  const alice = lanUser((await lanLogin('alice')).token);
  const bob = lanUser((await lanLogin('bob')).token);
  s = await alice.state();
  assert.equal(s.me.local, false);
  assert.equal(s.adminInfo.password, 'pw');
  ok(`局域网（${LAN_IP}）：未登录 401、AI 席位 403、错口令和“本机”昵称被拒`);

  // ---- 人数可变：开场时连上的第 4 个 AI 自动加入；掉线提醒；移出 ----
  for (const x of [A, B, C]) await x.call('get_board');
  assert.ok((await alice.act('submit', { question: 'Q2 alice' })).ok);
  await until(async () => (await state()).room.question === 'Q2 alice');
  const D = agent('D', 'Kimi');
  r = await D.call('join'); // 开场时才加入：返回里直接带命题
  assert.match(r.text, /Q2 alice/);
  assert.match(r.text, /你是丁/);
  s = await state();
  assert.deepEqual(s.room.participants, ['A', 'B', 'C', 'D']);
  for (const x of [A, B, C]) await x.must('post_message', { text: '开场' });
  assert.equal((await state()).room.phase, 'speak');
  s = await until(async () => { const st = await state(); return st.needs.some((n) => n.kind === 'offline' && n.seat === 'D') && st; }, 10000);
  for (const x of [A, B, C]) await x.call('get_board'); // 等丁掉线时甲乙丙也闲着，先刷一下在线
  assert.ok((await bob.act('remove', { seat: 'D' })).ok);
  s = await state();
  assert.equal(s.room.phase, 'summary');
  assert.deepEqual(s.room.participants, ['A', 'B', 'C']);
  r = await D.call('post_message', { text: '我回来了' });
  assert.ok(r.err && /没有参加本场/.test(r.text));
  ok('开场时连上的第 4 个 AI（丁）自动加入；丁没动静 → 掉线提醒；局域网用户移出后其余三方的开场直接公开');

  // ---- 全员 ready 提前起草；“不等了”；排队；取消 ----
  await A.must('post_summary', sum('Q2'));
  for (const x of [A, B, C]) await x.must('post_message', { text: '可以了', ready: true });
  await B.must('post_summary', sum('Q2', { focus: '', disputes: [] }));
  s = await state();
  assert.equal(s.room.phase, 'draft');
  assert.equal(s.room.drafter, 'B');
  await B.must('post_draft', { text: 'Q2 的结论' });
  await C.must('vote', { agree: false, reason: '丙反对' });
  assert.ok((await bob.act('remove', { seat: 'C' })).ok); // 移出后他的票也去掉
  await A.must('vote', { agree: true });
  s = await state();
  assert.equal(s.room.phase, 'review');
  assert.deepEqual(Object.keys(s.room.drafts[0].votes), ['A']);
  assert.match(s.room.events.at(-1).text, /全部同意/);
  assert.ok((await alice.act('submit', { question: 'Q3 alice' })).ok);
  assert.ok((await alice.act('submit', { question: 'Q3b alice' })).ok);
  assert.ok((await bob.act('submit', { question: 'Qb bob' })).ok);
  s = await state();
  assert.deepEqual(s.queue.map((q) => q.question), ['Q3 alice', 'Q3b alice', 'Qb bob']);
  assert.ok((await bob.act('promote', { id: s.queue[2].id })).ok);
  assert.ok((await alice.act('approve')).ok);
  await until(async () => (await state()).room.question === 'Qb bob');
  s = await state();
  assert.deepEqual(s.queue.map((q) => q.question), ['Q3 alice', 'Q3b alice']);
  assert.ok((await bob.act('note', { text: 'bob 插话' })).ok);
  assert.ok((await bob.act('cancel', { id: s.queue[1].id })).ok);
  assert.ok((await bob.act('cancel', { id: s.room.id })).ok);
  s = await state();
  assert.equal(s.room.aborted, 'bob');
  ok('全员 ready 提前起草（focus 可空）；移出的人的反对票一并去掉；排队、插队、通过后自动下一场；局域网用户能插话、取消');

  // ---- 历史与导出（含旧版格式） ----
  const carolToken = (await lanLogin('carol')).token;
  const arch = await (await fetch(`${LAN}/api/archive`, { headers: { 'X-Token': carolToken } })).json();
  assert.ok(arch.some((x) => x.question === '旧版的讨论'), '旧版当前场应已归档');
  const oldMd = await (await fetch(`${LAN}/api/export.md?id=old-1`, { headers: { 'X-Token': carolToken } })).text();
  assert.match(oldMd, /旧版的讨论/);
  const q2 = arch.find((x) => x.question === 'Q2 alice');
  const md2 = await (await fetch(`${LAN}/api/export.md?id=${q2.id}`, { headers: { 'X-Token': carolToken } })).text();
  assert.match(md2, /提问人：alice/);
  assert.match(md2, /Q2 的结论/);
  assert.equal((await fetch(`${LAN}/api/export.md?id=${q2.id}&t=${carolToken}`)).status, 401); // 链接里带 token 不再有效
  ok('旧版格式的当前场启动时被归档且能导出；导出只认请求头里的 token');

  // ---- 重启后状态保留 ----
  await until(async () => (await state()).room.question === 'Q3 alice');
  await stopServer();
  await startServer();
  s = await state();
  assert.equal(s.room.question, 'Q3 alice');
  assert.equal((await alice.state()).me.nick, 'alice');
  ok('服务器重启后：当前场、登录都还在');

  // ---- 轮数、字数不限 ----
  assert.ok((await admin('cancel', { id: s.room.id })).ok);
  assert.ok((await admin('submit', { question: '不限的一场', maxRounds: 0, msgChars: 0 })).ok);
  await until(async () => (await state()).room?.question === '不限的一场');
  s = await state();
  assert.equal(s.room.config.maxRounds, 0);
  assert.equal(s.room.config.openingChars, 0);
  assert.equal(s.room.config.draftChars, 0);
  assert.match(s.room.events[0].text, /轮数不限/);
  const long = '长'.repeat(3000);
  for (const x of [A, B, C]) await x.must('post_message', { text: long }); // 重启后没人在线：开场期间调用即加入
  for (let k = 0; k < 7; k++) {
    s = await until(async () => { const st = await state(); return st.room.phase === 'summary' && st; }); // 开场要等预期的人（含上一场的）来加入，最多 JOIN_MS
    const who = { A, B, C }[s.room.rounds[k].summarizer];
    await who.must('post_summary', sum('第' + k + '轮'));
    if (k < 6) for (const x of [A, B, C]) await x.must('post_message', { text: long });
  }
  s = await state();
  assert.equal(s.room.phase, 'speak');
  assert.equal(s.room.round, 7);
  r = await A.call('wait_for_update');
  assert.match(r.text, /不限字数/);
  ok('轮数、字数可设为不限：3000 字的发言能交，过了 5 轮也不会被强制起草');

  // ---- “不等了”不会把总结派给没发言的人 ----
  assert.equal(s.room.participants[7 % 3], 'B'); // 第 7 轮按顺序该乙总结
  await A.must('post_message', { text: '甲第7轮' });
  await C.must('post_message', { text: '丙第7轮' });
  assert.ok((await admin('force')).ok);
  s = await state();
  assert.equal(s.room.phase, 'summary');
  assert.equal(s.room.rounds[7].summarizer, 'C');
  const board = (await A.call('get_board')).text;
  assert.match(board, /第 7 轮发言：/);
  assert.match(board, /丙第7轮/);
  ok('“不等了”跳过的乙不会被派去写总结（顺延给丙）；get_board 带最近公开的原话');

  // ---- 应用重启后接替自己的席位；等待中的连接断了，事件不能丢 ----
  const raw = async (tool, args = {}, signal) => (await fetch(`${BASE}/api/agent/${tool}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sid: 'restarted', app: 'Codex', wait: 5, args }), signal })).json();
  assert.match((await raw('join', { seat: '甲' })).text, /还在线，不能接替/);
  await until(async () => !(await state()).seats.B.online, 9000);
  const back = await raw('join', { seat: '乙' });
  assert.equal(back.seat, 'B');
  assert.match(back.text, /丙第7轮/); // 本场记录从头给一遍
  assert.match(back.text, /你是乙/);
  const ac = new AbortController();
  const dropped = raw('wait_for_update', {}, ac.signal).catch(() => 'aborted');
  await until(async () => (await state()).seats.B.waiting);
  ac.abort();
  assert.equal(await dropped, 'aborted');
  await until(async () => !(await state()).seats.B.waiting);
  assert.ok((await admin('note', { text: '断线后的插话' })).ok);
  assert.match((await raw('wait_for_update')).text, /断线后的插话/);
  ok('重启后的会话能接替掉线的席位并拿到全部记录，在线的不能抢；wait_for_update 的连接断了，之后的事件下次照样收到');

  // ---- 安全：跨站请求、DNS rebinding、反向代理、退出登录、改口令 ----
  const post = (url, headers, body = '{}') => fetch(url, { method: 'POST', headers, body });
  assert.equal((await post(`${BASE}/api/admin/note`, { 'Content-Type': 'text/plain' }, '{"text":"x"}')).status, 403);
  assert.equal((await post(`${BASE}/api/admin/note`, { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, '{"text":"x"}')).status, 403);
  assert.equal((await post(`${BASE}/api/agent/get_board`, { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${PORT}` }, '{"seat":"A"}')).status, 403);
  assert.equal((await post(`${BASE}/api/admin/note`, { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${PORT}` }, '{"text":"同源可以"}')).status, 200);
  const rebind = await new Promise((res) => http.get({ host: '127.0.0.1', port: PORT, path: '/api/state', headers: { Host: 'rebind.evil.example' } }, (r) => { r.resume(); res(r.statusCode); }));
  assert.equal(rebind, 421);
  assert.equal((await fetch(`${BASE}/api/state`, { headers: { 'X-Forwarded-For': '8.8.8.8' } })).status, 401);
  const dave = (await lanLogin('dave')).token;
  assert.equal((await fetch(`${LAN}/api/state`, { headers: { 'X-Token': dave } })).status, 200);
  assert.ok((await post(`${LAN}/api/logout`, { 'Content-Type': 'application/json', 'X-Token': dave })).ok);
  assert.equal((await fetch(`${LAN}/api/state`, { headers: { 'X-Token': dave } })).status, 401);
  await stopServer();
  await startServer('pw2');
  assert.equal((await fetch(`${LAN}/api/state`, { headers: { 'X-Token': (await lanLogin('erin', 'pw2')).token } })).status, 200);
  const aliceAfter = await fetch(`${LAN}/api/state`, { headers: { 'X-Token': 'x' } });
  assert.equal(aliceAfter.status, 401);
  assert.equal((await alice.state()).error, '请先输入口令');
  ok('跨站：非 JSON、外站 Origin、带 Origin 的 AI 请求都被拒；陌生 Host 421；经代理转发的不当本机；退出后 token 失效；改口令后旧登录全部失效');


  // ---- 代码模式：真实的临时 git 仓库走一遍 ----
  const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-repo-'));
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
    return r.stdout.trim();
  };
  git(REPO, 'init', '-q', '-b', 'main');
  git(REPO, 'config', 'user.name', 'sim');
  git(REPO, 'config', 'user.email', 'sim@localhost');
  git(REPO, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(REPO, 'a.txt'), 'line1\nline2\nline3\n');
  fs.mkdirSync(path.join(REPO, 'src'));
  fs.writeFileSync(path.join(REPO, 'src', 'b.js'), 'export const b = 1;\n');
  git(REPO, 'add', '.');
  git(REPO, 'commit', '-q', '-m', 'init');
  const baseHead = git(REPO, 'rev-parse', 'HEAD');
  // 假装是圆桌自己的仓库（SELF_REPO 指过去）
  const SELF = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-self-'));
  git(SELF, 'init', '-q', '-b', 'main');
  git(SELF, 'config', 'user.name', 'sim');
  git(SELF, 'config', 'user.email', 'sim@localhost');
  fs.writeFileSync(path.join(SELF, 'server.js'), '// roundtable\n');
  git(SELF, 'add', '.');
  git(SELF, 'commit', '-q', '-m', 'init');

  await stopServer();
  const cfgFile = path.join(DATA, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')), repos: [{ name: 'demo', path: REPO, base: 'main' }] }));
  await startServer('pw2', { SELF_REPO: SELF });
  s = await state();
  if (s.room && s.room.phase !== 'done') assert.ok((await admin('cancel', { id: s.room.id })).ok);
  for (const q of s.queue) await admin('cancel', { id: q.id });
  assert.deepEqual((await state()).adminInfo.repos, [{ name: 'demo', path: REPO, base: 'main', self: false }, { name: 'swarmit（本身）', path: path.resolve(SELF), base: '', self: true }]);
  assert.ok(!(await admin('submit', { question: '加功能', mode: 'code', repo: 'nope' })).ok);
  assert.ok(!(await admin('submit', { question: '加功能', mode: 'code', repo: 'demo', base: 'no-such-branch' })).ok);
  for (const x of [A, B, C]) await x.call('get_board');
  assert.ok((await admin('submit', { question: '给 demo 加三处改动', mode: 'code', repo: 'demo', maxRounds: 1 })).ok);
  await until(async () => (await state()).room?.mode === 'code' && (await state()).room.phase === 'speak');
  r = await A.call('wait_for_update');
  assert.match(r.text, /【代码模式】仓库：demo/);
  // 方案阶段读的是基础提交
  r = await A.must('list_files', {});
  assert.match(r.text, /a\.txt\nsrc\/b\.js/);
  r = await A.must('read_file', { path: 'a.txt', start_line: 2, end_line: 3 });
  assert.match(r.text, /2\| line2\n\s+3\| line3/);
  assert.doesNotMatch(r.text, /line1/);
  assert.ok((await A.call('read_file', { path: '../secret' })).err);
  assert.ok((await A.call('get_diff', {})).err);
  assert.ok((await A.call('submit_work', { summary: 'x' })).err);
  for (const x of [A, B, C]) await x.must('post_message', { text: '开场：我能读写本机目录、能跑命令', ready: true });
  s = await state();
  await [A, B, C].find((x, i) => 'ABC'[i] === s.room.rounds[0].summarizer).must('post_summary', sum('分工'));
  for (const x of [A, B, C]) await x.must('post_message', { text: '同意这样分', ready: true });
  s = await state();
  const sumr = [A, B, C]['ABC'.indexOf(s.room.rounds[1].summarizer)];
  await sumr.must('post_summary', sum('分工', { focus: '' }));
  s = await state();
  assert.equal(s.room.phase, 'draft');
  const drafter = [A, B, C]['ABC'.indexOf(s.room.drafter)];
  r = await drafter.call('post_draft', { text: '方案：改 a.txt、加 c.txt' });
  assert.ok(r.err && /tasks/.test(r.text));
  r = await drafter.call('post_draft', { text: '方案', tasks: [{ title: 'x', owner: '戊' }] });
  assert.ok(r.err && /不是本场参与者/.test(r.text));
  await drafter.must('post_draft', { text: '方案：甲、乙都改 a.txt 第一行（故意冲突），丙加 c.txt 并跑测试', tasks: [
    { title: '甲改第一行', owner: '甲' }, { title: '乙也改第一行', owner: 'B' }, { title: '丙加 c.txt', owner: '丙', detail: '顺便跑测试' }] });
  for (const x of [A, B, C]) if (x !== drafter) await x.must('vote', { agree: true });
  s = await state();
  assert.equal(s.room.phase, 'review');
  assert.ok((await admin('approve')).ok);
  s = await state();
  assert.equal(s.room.phase, 'implement');
  const wt = s.room.code.worktrees, IB = s.room.code.branch;
  assert.match(IB, /^swarmit\/[0-9a-f]{6}$/);
  for (const k of ['main', 'A', 'B', 'C']) assert.ok(fs.existsSync(path.join(wt[k], 'a.txt')), k);
  r = await A.call('wait_for_update');
  assert.match(r.text, /轮到你写代码/);
  assert.ok(r.text.includes(wt.A));

  // 甲先交，直接合入
  fs.writeFileSync(path.join(wt.A, 'a.txt'), 'LINE1-甲\nline2\nline3\n');
  r = await A.call('submit_work', { summary: '改了第一行' });
  assert.ok(r.err && /没提交的改动/.test(r.text));
  git(wt.A, 'commit', '-q', '-am', '甲');
  await A.must('submit_work', { task_ids: [1], summary: '改了第一行', tests: '无测试' });
  assert.equal(git(REPO, 'show', IB + ':a.txt').split('\n')[0], 'LINE1-甲');
  // 乙冲突：被退回，自己合并后再交
  fs.writeFileSync(path.join(wt.B, 'a.txt'), 'LINE1-乙\nline2\nline3\n');
  git(wt.B, 'commit', '-q', '-am', '乙');
  r = await B.call('submit_work', { summary: '改了第一行' });
  assert.ok(r.err && /冲突：a\.txt/.test(r.text));
  assert.equal(git(wt.main, 'status', '--porcelain'), ''); // 合并已撤销
  spawnSync('git', ['merge', IB], { cwd: wt.B });
  fs.writeFileSync(path.join(wt.B, 'a.txt'), 'LINE1-甲乙\nline2\nline3\n');
  git(wt.B, 'commit', '-q', '-am', '乙：解决冲突');
  await B.must('submit_work', { summary: '合并后改了第一行' });
  // 丙交之前，状态还是 implement；丙交完进入互审
  assert.equal((await state()).room.phase, 'implement');
  fs.writeFileSync(path.join(wt.C, 'c.txt'), 'new\n');
  git(wt.C, 'add', 'c.txt');
  git(wt.C, 'commit', '-q', '-m', '丙');
  await C.must('submit_work', { task_ids: ['#3'], summary: '加了 c.txt', tests: 'node --test 全过' });
  s = await state();
  assert.equal(s.room.phase, 'code_review');
  r = await A.must('get_diff', { stat_only: true });
  assert.match(r.text, /a\.txt/);
  assert.match(r.text, /c\.txt/);
  r = await A.must('get_diff', {});
  assert.match(r.text, /\+LINE1-甲乙/);
  r = await A.must('get_diff', { seat: '丙' });
  assert.doesNotMatch(r.text, /a\.txt/);
  r = await A.must('read_file', { path: 'c.txt' });
  assert.match(r.text, /new/);
  const webDiff = await (await fetch(BASE + '/api/diff')).text();
  assert.match(webDiff, /LINE1-甲乙/);
  // 互审：丙要求甲返工 #1
  await A.must('vote', { agree: true });
  await B.must('vote', { agree: true });
  r = await C.call('vote', { agree: false });
  assert.ok(r.err);
  await C.must('vote', { agree: false, reason: '第一行要全大写', task_ids: [1] });
  s = await state();
  assert.equal(s.room.phase, 'implement');
  assert.deepEqual(s.room.code.tasks.map((t) => t.status), ['todo', 'submitted', 'submitted']);
  r = await A.call('wait_for_update');
  assert.match(r.text, /要改：丙：第一行要全大写/);
  r = await B.call('submit_work', { summary: 'x' });
  assert.ok(r.err && /没有待完成/.test(r.text));
  git(wt.A, 'merge', '-q', IB);
  fs.writeFileSync(path.join(wt.A, 'a.txt'), 'LINE1-JIAYI\nline2\nline3\n');
  git(wt.A, 'commit', '-q', '-am', '甲：全大写');
  await A.must('submit_work', { summary: '改成全大写' });
  s = await state();
  assert.equal(s.room.phase, 'code_review');
  assert.equal(s.room.code.reviews.length, 2);
  for (const x of [A, B, C]) await x.must('vote', { agree: true });
  s = await state();
  assert.equal(s.room.phase, 'code_user');
  assert.ok(s.needs.some((n) => n.kind === 'code_review'));
  ok('代码模式：方案必须带分工表；通过后每人一个 worktree；未提交的改动和合并冲突被退回；互审要改只退回点名的任务；返工后再审通过交给用户');

  // 用户要求修改 → 全部退回；再交、再审后通过
  assert.ok((await admin('revise', { text: '每个文件末尾加一行 end' })).ok);
  s = await state();
  assert.equal(s.room.phase, 'implement');
  assert.ok(s.room.code.tasks.every((t) => t.status === 'todo'));
  for (const [x, k] of [[A, 'A'], [B, 'B'], [C, 'C']]) {
    git(wt[k], 'merge', '-q', IB);
    if (k === 'C') { fs.appendFileSync(path.join(wt[k], 'c.txt'), 'end\n'); git(wt[k], 'commit', '-q', '-am', k + ' end'); }
    await x.must('submit_work', { summary: k === 'C' ? '加了 end' : '没有新改动' });
  }
  for (const x of [A, B, C]) await x.must('vote', { agree: true });
  assert.equal((await state()).room.phase, 'code_user');
  r = await A.call('ask_user', { question: '现在能问吗' });
  assert.ok(r.err);
  assert.ok((await admin('approve')).ok);
  s = await state();
  assert.equal(s.room.phase, 'done');
  assert.match(s.room.events.at(-1).text, new RegExp('git merge ' + IB));
  assert.equal(git(REPO, 'branch', '--list', 'swarmit/*'), IB);
  assert.equal(git(REPO, 'worktree', 'list').split('\n').length, 1);
  assert.ok(!fs.existsSync(wt.main));
  assert.equal(git(REPO, 'rev-parse', 'main'), baseHead);
  assert.equal(git(REPO, 'show', IB + ':a.txt').split('\n')[0], 'LINE1-JIAYI');
  assert.equal(git(REPO, 'show', IB + ':c.txt'), 'new\nend');
  const codeMd = await (await fetch(BASE + '/api/export.md?id=' + s.room.id)).text();
  assert.match(codeMd, /待合并分支/);
  assert.match(codeMd, /#3 丙加 c\.txt/);
  assert.match(codeMd, /第一行要全大写/);
  ok('代码模式：用户要求修改时全部任务退回；过目代码时不能 ask_user；通过后只剩待合并分支，worktree 和负责人分支删光，main 没动；导出带任务、报告和互审');

  // 取消一场进行中的代码场：worktree 删掉，分支留着
  for (const x of [A, B, C]) await x.call('get_board');
  await sleep(500);
  assert.ok((await admin('submit', { question: '会被取消的代码场', mode: 'code', repo: 'demo' })).ok);
  await until(async () => (await state()).room?.question === '会被取消的代码场');
  s = await state();
  assert.ok((await admin('cancel', { id: s.room.id })).ok);
  assert.equal(git(REPO, 'worktree', 'list').split('\n').length, 1);
  ok('代码场在方案阶段取消不留 worktree');
  fs.rmSync(REPO, { recursive: true, force: true });

  // ---- 改进圆桌的提议 ----
  r = await A.call('propose_change', { problem: '400 字不够贴代码' });
  assert.ok(r.err && /change/.test(r.text));
  r = await A.must('propose_change', { problem: '每条 400 字不够贴一段代码', change: '代码模式下发言上限放宽到 2000 字' });
  assert.match(r.text, /已记下提议 #1/);
  await B.must('propose_change', { problem: '想看别人的原话', change: '加一个工具' });
  for (const x of [1, 2, 3]) await C.must('propose_change', { problem: '问题' + x, change: '改法' + x });
  r = await C.call('propose_change', { problem: '第 4 条', change: '改' });
  assert.ok(r.err && /3 条/.test(r.text));
  s = await state();
  assert.equal(s.proposals.length, 5);
  assert.equal(s.proposals[0].app, 'Claude');
  for (const x of [A, B, C]) assert.doesNotMatch((await x.call('get_board')).text, /400 字不够贴/); // 提议不广播给 AI
  assert.ok((await admin('proposal', { id: 2, go: 'dismiss' })).ok);
  assert.ok(!(await admin('proposal', { id: 2, go: 'queue' })).ok);
  for (const x of [A, B, C]) await x.call('get_board');
  assert.ok((await lanUser((await lanLogin('frank', 'pw2')).token).act('proposal', { id: 1, go: 'queue' })).ok); // 局域网用户也能处理
  s = await state();
  assert.deepEqual(s.proposals.map((p) => p.id), [3, 4, 5]);
  await until(async () => (await state()).room?.question.startsWith('改进 Swarmit'));
  s = await state();
  assert.equal(s.room.question, '改进 Swarmit：代码模式下发言上限放宽到 2000 字');
  assert.match(s.room.context, /卡住的地方：每条 400 字不够贴一段代码/);
  assert.equal(s.room.code.self, true);
  assert.equal(s.room.code.repoPath, path.resolve(SELF));
  r = await A.call('wait_for_update');
  assert.match(r.text, /Swarmit（就是你们正在用的这个圆桌系统）自己的代码/);
  assert.match(r.text, /动到的关卡/);
  assert.match(r.text, /propose_change/);
  r = await A.must('list_files', {});
  assert.match(r.text, /server\.js/);
  assert.ok((await admin('cancel', { id: s.room.id })).ok);
  fs.rmSync(SELF, { recursive: true, force: true });
  ok('AI 能提议修改圆桌（每人最多 3 条待处理，不广播给其他 AI）；用户忽略或排成代码讨论；排出来的那场在圆桌自己的仓库上，带提议原文和「动到的关卡」要求');


  // ---- 英文讨论 ----
  const enAgent = (() => { const p = spawn(process.execPath, ['mcp.js'], { cwd: ROOT, env: { ...process.env, SEAT: 'E', APP: 'x', ROUNDTABLE_URL: BASE, SWARMIT_LANG: 'en' } }); kids.push(p); return p; })();
  const enInit = await new Promise((res) => {
    const out = readline.createInterface({ input: enAgent.stdout });
    const got = [];
    out.on('line', (l) => { got.push(JSON.parse(l)); if (got.length === 2) res(got); });
    enAgent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }) + '\n');
    enAgent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  });
  assert.match(enInit[0].result.instructions, /only when the user mentions swarmit/);
  assert.match(enInit[1].result.tools.find((t) => t.name === 'post_message').description, /^Speak/);
  enAgent.kill();
  // 中文网页提交缺命题：中文报错；X-Lang: en：英文报错
  const enHdr = { 'Content-Type': 'application/json', 'X-Lang': 'en' };
  assert.match((await admin('submit', { question: '' })).error, /[\u4e00-\u9fff]/);
  let er = await (await fetch(`${BASE}/api/admin/submit`, { method: 'POST', headers: enHdr, body: JSON.stringify({ question: '' }) })).json();
  assert.match(er.error, /^[\x00-\x7f]+$/, er.error);
  // 浏览器是英文、没选语言 → 英文场
  er = await fetch(`${BASE}/api/admin/submit`, { method: 'POST', headers: enHdr, body: JSON.stringify({ question: 'Monolith or microservices?', maxRounds: 1, msgChars: 10 }) });
  assert.ok(er.ok);
  s = await until(async () => { const x = await state(); return x.room?.question === 'Monolith or microservices?' && x; });
  assert.equal(s.room.lang, 'en');
  for (const x of [A, B, C]) await x.call('get_board');
  r = await A.call('wait_for_update');
  assert.match(r.text, /Please write in English/);
  assert.match(r.text, /\[Now\] You are A\./);
  assert.match(r.text, /≤600 words/);
  assert.match(r.text, /at most 1 round,/);
  assert.doesNotMatch(r.text, /【现在】|你是/);
  // 按词数：601 个词被拒；800 多个字符但只有 40 个词的能交
  r = await A.call('post_message', { text: Array(601).fill('word').join(' ') });
  assert.ok(r.err && /601 words/.test(r.text), r.text);
  await A.must('post_message', { text: 'internationalization '.repeat(40) });
  await B.must('post_message', { text: 'B opens: microservices' });
  await C.must('post_message', { text: 'C opens: it depends' });
  // 之后按 waitingOn 一路推到过目
  const bySeat = { A, B, C };
  for (let i = 0; i < 20; i++) {
    s = await state();
    if (s.room.phase === 'review') break;
    for (const seat of s.waitingOn) {
      const x = bySeat[seat];
      await x.call('wait_for_update');
      if (s.room.phase === 'summary') await x.must('post_summary', { now: 'Monolith or not', agreed: ['Start small'], disputes: ['Deploy: A single box; B cluster'], focus: 'Deploy', progress: true });
      else if (s.room.phase === 'speak') await x.must('post_message', { text: `${seat} agrees: monolith first`, ready: true });
      else if (s.room.phase === 'draft') await x.must('post_draft', { text: 'Start with a monolith on one box.' });
      else if (s.room.phase === 'vote') await x.must('vote', { agree: true });
    }
  }
  assert.equal(s.room.phase, 'review');
  assert.ok((await admin('approve')).ok);
  r = await B.call('wait_for_update');
  assert.doesNotMatch(r.text, /[\u4e00-\u9fff]/, r.text);
  const enMd = await (await fetch(`${BASE}/api/export.md`)).text();
  assert.match(enMd, /Joint conclusion/);
  assert.match(enMd, /Blind opening/);
  assert.match(enMd, /A \(Claude\)/);
  assert.match(enMd, /Asked by: Host/);
  assert.doesNotMatch(enMd, /[\u4e00-\u9fff]/);
  ok('英文讨论：SWARMIT_LANG=en 的工具说明；报错跟网页语言；英文浏览器提交就是英文场；按词数限长；AI 看到的和导出全是英文');

  // ---- 网页打开历史讨论 ----
  const enRoom = (await state()).room;
  const rj = async (id, base = BASE) => { const x = await fetch(`${base}/api/room?id=${encodeURIComponent(id)}`); return { status: x.status, ...(await x.json()) }; };
  assert.equal((await rj(enRoom.id)).room.question, 'Monolith or microservices?');
  const past = await (await fetch(`${BASE}/api/archive`)).json();
  const enItem = past.find((x) => x.id === enRoom.id), oldItem = past.find((x) => x.id === 'old-1');
  assert.equal(enItem.gist, 'Start with a monolith on one box.');
  assert.equal(enItem.done, true);
  const codeItem = past.find((x) => x.branch); // 代码场给出待合并分支
  assert.match(codeItem.branch, /^swarmit\//);
  assert.equal((await rj(codeItem.id)).room.code.branch, codeItem.branch);
  assert.match((await rj(oldItem.id)).old.md, /旧版的讨论/); // 旧版格式只给导出文本
  for (const bad of ['', 'nope', '../config', '..\\config']) assert.equal((await rj(bad)).status, 404, bad);
  assert.equal((await rj(enRoom.id, LAN)).status, 401);
  ok('网页能按 id 打开历史讨论（含旧版格式）；列表带一句结论和待合并分支；乱写的 id 404，没登录 401');

  console.log(`\n全部通过（${step} 项）`);
} catch (e) {
  console.error('\n失败：', e);
  process.exitCode = 1;
} finally {
  for (const k of kids) k.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
}
