// Swarmit 服务器：唯一的状态持有者。
// 流程：命题 → 开场盲答 → 按轮讨论（每人每轮一条，齐了一起公开）→ 每轮一张总结卡（参与者轮流写）
//       → 起草一份共同结论 → 其余各方投票（反对理由＝保留意见）→ 用户过目通过。
// 需要用户的时候（AI 提问、连续两轮没进展、定稿过目、AI 掉线）讨论暂停，网页提醒。
// - /api/agent/<tool>  给 mcp.js（每个桌面应用一个）调用 —— 只接受本机请求
// - /api/login, /api/state, /api/admin/*  给网页调用 —— 局域网可访问，需要口令；本机免口令。所有人权限相同
// 数据：data/room.json（当前场）、queue.json、sessions.json、config.json；旧讨论归档到 data/archive/。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as G from './git.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8880);
const HOST = process.env.HOST || '0.0.0.0';
const WAIT_MS = Number(process.env.WAIT_MS || 45000);
const GAP_MS = Number(process.env.GAP_MS ?? 60000); // 一场结束到下一场开始的间隔，让大家看完结果
const OFFLINE_MS = Number(process.env.OFFLINE_MS || 5 * 60000); // 参与者多久没动静算掉线
const JOIN_MS = Number(process.env.JOIN_MS || 120000); // 开场盲答最多等预期的 AI 多久来加入（Codex 一次 wait 最长 110 秒）
const ONLINE_GRACE = Number(process.env.ONLINE_GRACE || 20000); // 上次调用后多久内还算在线（AI 在思考）
const DATA = process.env.DATA_DIR || path.join(DIR, 'data');
const ARCHIVE = path.join(DATA, 'archive');
const F = {
  room: path.join(DATA, 'room.json'),
  queue: path.join(DATA, 'queue.json'),
  sessions: path.join(DATA, 'sessions.json'),
  config: path.join(DATA, 'config.json'),
  proposals: path.join(DATA, 'proposals.json'),
};
fs.mkdirSync(ARCHIVE, { recursive: true });

export const SEATS = ['A', 'B', 'C', 'D', 'E', 'F'];
const NAMES = {
  zh: { A: '甲', B: '乙', C: '丙', D: '丁', E: '戊', F: '己' },
  en: { A: 'A', B: 'B', C: 'C', D: 'D', E: 'E', F: 'F' },
};
const DEFAULTS = { maxRounds: 5, msgChars: 400, openingChars: 600, draftChars: 1500 }; // 0 ＝不限；英文场按词数

// ---------- 语言 ----------
// 每场有自己的语言（room.lang）：发给 AI 的提示、报错、本场记录、导出都用它 → L(中文, English)
// 只给网页用户看的（网页报错、阶段名）用请求头 X-Lang → W(中文, English)
let webLang = null; // 正在处理的网页请求的语言
let agentLang = null; // 正在处理的 AI 请求的语言（mcp.js 的 SWARMIT_LANG），只在没有讨论时用
let forceLang = null; // inLang() 临时指定
const normLang = (x) => (x === 'en' ? 'en' : x === 'zh' ? 'zh' : null);
const roomLang = () => forceLang || (room ? (room.lang === 'en' ? 'en' : 'zh') : agentLang || webLang || 'zh');
const L = (zh, en) => (roomLang() === 'en' ? en : zh);
const W = (zh, en) => ((forceLang || webLang || roomLang()) === 'en' ? en : zh);
G.setTranslator(W);
function withAgentLang(lang, fn) {
  const prev = agentLang;
  agentLang = lang;
  try { return fn(); } finally { agentLang = prev; }
}
function inLang(lang, fn) {
  const prev = forceLang;
  forceLang = lang === 'en' ? 'en' : 'zh';
  try { return fn(); } finally { forceLang = prev; }
}
// 中文按字数，英文按词数（中日韩文字每个字算一个词）
const words = (s) => (String(s).match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]|[^\s\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]+/g) || []).length;
const count = (s) => (roomLang() === 'en' ? words(s) : [...s].length);
const lim = (n) => (n ? L(`≤${n} 字`, `≤${n} words`) : L('不限字数', 'no length limit'));
const capped = (c) => c.maxRounds > 0 && room.round >= c.maxRounds; // 到轮数上限了
const LOCAL_NICK = '本机';
const who = (n) => (n === LOCAL_NICK ? L('本机', 'Host') : n); // 显示昵称：本机在英文里叫 Host
const MAX_AUTO_DRAFTS = 3; // 有反对票时 AI 之间最多改到第几稿，之后交给用户
const MAX_CODE_CYCLES = 3; // 代码互审有人要改时，AI 之间最多返工几轮，之后交给用户
const STARTED = Date.now();

// 自报身份会破坏匿名：拒收这类句子，请对方改写。
const SELF_ID = /(我是|作为|身为|我们是)\s*(一个|一名|一款)?\s*(Claude|Anthropic|GPT|ChatGPT|OpenAI|Codex|Gemini|Google|谷歌|Antigravity|DeepMind)(?!\s*的)|\b(as|i am|i'm)\s+(an?\s+)?(claude|gpt|chatgpt|openai|codex|gemini|google|antigravity)\b/i;

const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function writeJson(f, v) {
  fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1));
  for (let i = 0; ; i++) {
    try { fs.renameSync(f + '.tmp', f); return; } catch (e) {
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      pause(50 * (i + 1));
    }
  }
}

// 设置：口令首次启动时随机生成，存在 data/config.json；环境变量可覆盖
const config = { ...readJson(F.config, {}) };
delete config.agendaTimeoutMin; // 旧版的定议程时限，已不用
if (!config.password) config.password = crypto.randomBytes(4).toString('hex');
writeJson(F.config, config);
if (process.env.ROUNDTABLE_PASSWORD) config.password = process.env.ROUNDTABLE_PASSWORD;
// 代码模式能用的仓库：只能在本机的 data/config.json 里配，局域网的人只能从列表里选
// "repos": [{ "name": "my-app", "path": "D:/code/my-app", "base": "main" }]
// 圆桌自己的目录是 git 仓库时自动加进列表，AI 提议修改圆桌时用；SELF_REPO=off 关掉，或指向别的目录
const SELF_REPO = process.env.SELF_REPO === 'off' ? null : path.resolve(process.env.SELF_REPO || DIR);
const SELF_NAME = 'swarmit（本身）';
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
let selfCache = { at: 0, ok: false };
function selfOk() {
  if (!SELF_REPO) return false;
  if (Date.now() - selfCache.at > 30000) {
    let ok = false;
    try { const top = G.toplevel(SELF_REPO); ok = !!top && samePath(top, SELF_REPO); } catch {}
    selfCache = { at: Date.now(), ok };
  }
  return selfCache.ok;
}
const repos = () => {
  const list = (Array.isArray(config.repos) ? config.repos : []).filter((r) => r && r.name && r.path)
    .map((r) => (SELF_REPO && samePath(path.resolve(r.path), SELF_REPO) ? { ...r, self: true } : r));
  if (selfOk() && !list.some((r) => r.self)) list.push({ name: SELF_NAME, path: SELF_REPO, base: '', self: true });
  return list;
};
const repoByName = (name) => repos().find((r) => r.name === name);

let room = readJson(F.room, null);
if (room && room.v !== 3) { // 旧版格式：归档后清空
  if (room.events?.length) writeJson(path.join(ARCHIVE, room.id + '.json'), room);
  room = null;
  try { fs.unlinkSync(F.room); } catch {}
}
let queue = readJson(F.queue, []);
let proposals = readJson(F.proposals, []); // AI 提的「改进圆桌」提议，跨场保留
const sessions = readJson(F.sessions, {}); // token -> { nick, created }
let nextAt = null; // 下一场计划开始的时间
let webVer = 1; // 网页版本号：任何变化（含在线状态）都 +1
const presence = {}; // seat -> { apps:Set, lastSeen, waiting, waitMs }
const agentWaiters = new Set();
const webWaiters = new Set();

function saveRoom() { if (room) writeJson(F.room, room); }
function touchWeb() { webVer++; for (const w of webWaiters) w(); }
function changed() {
  saveRoom();
  writeJson(F.queue, queue);
  writeJson(F.proposals, proposals);
  for (const w of agentWaiters) w();
  touchWeb();
}
function emit(type, text, { author = null } = {}) {
  room.rev++;
  room.events.push({ rev: room.rev, type, author, text, ts: Date.now() });
}
const len = (s) => [...s].length;
const nm = (seat) => NAMES[roomLang()][seat] || seat;
const names = (seats) => seats.map(nm).join(L('、', ', '));

class RuleError extends Error {}
const fail = (msg) => { throw new RuleError(msg); };

function online(seat) {
  const p = presence[seat];
  return !!p && (p.waiting || Date.now() - p.lastSeen < (p.waitMs || WAIT_MS) + ONLINE_GRACE);
}
const lastActive = (seat) => (presence[seat]?.waiting ? Date.now() : presence[seat]?.lastSeen || STARTED);

// ---------- 排队与场次 ----------

function makeItem({ question, context = '', maxRounds, msgChars, mode, repo, base, lang }, owner) {
  lang = normLang(lang) || (webLang === 'en' ? 'en' : 'zh'); // 没指定就跟提交人的网页语言
  const cfg = { ...DEFAULTS };
  for (const [k, v] of Object.entries({ maxRounds, msgChars })) {
    const n = Number(v);
    if (v !== '' && v !== null && Number.isFinite(n) && n >= 0) cfg[k] = Math.floor(n);
  }
  if (cfg.msgChars === 0) cfg.openingChars = cfg.draftChars = 0; // 字数不限：开场、发言、结论都不限
  let code = null;
  if (mode === 'code') {
    const r = repoByName(String(repo || ''));
    if (!r) fail(W('代码模式要选一个仓库；仓库列表在本机的 data/config.json 的 repos 里配置。', 'Code mode needs a repository; the list is configured under "repos" in data/config.json on the host machine.'));
    const b = String(base || '').trim() || r.base || '';
    try {
      G.checkRepo(r.path);
      if (!G.git(r.path, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFail: true }).ok) fail(W(`仓库「${r.name}」还没有任何提交，先在 ${r.path} 里 commit 一次。`, `Repository "${r.name}" has no commits yet. Make a first commit in ${r.path}.`));
      G.resolveCommit(r.path, b || G.currentBranch(r.path));
    } catch (e) { if (e instanceof G.GitError) fail(e.message); throw e; }
    code = { repo: r.name, base: b || G.currentBranch(r.path) };
  }
  return {
    id: new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(2).toString('hex'),
    question, context, config: cfg, owner, submittedAt: Date.now(), mode: code ? 'code' : 'discuss', code, lang,
  };
}

function archiveRoom() {
  if (room && room.events.length) writeJson(path.join(ARCHIVE, room.id + '.json'), room);
}

const newRound = (n) => ({ n, msgs: {}, summarizer: null, summary: null });

function startRoom(item) {
  const prev = room?.participants || []; // 上一场的人：重启后还没重新连上，也应该等它们
  archiveRoom();
  room = {
    v: 3, id: item.id, question: item.question, context: item.context, config: item.config, owner: item.owner,
    submittedAt: item.submittedAt, createdAt: Date.now(), phase: 'speak', round: 0,
    participants: SEATS.filter(online), removed: [], expected: [...new Set([...SEATS.filter(online), ...prev])].sort(),
    rounds: [newRound(0)], drafts: [], drafter: null, feedback: null, autoDrafts: 0,
    asks: [], nextAskId: 1, notes: [], stall: null, stallFrom: 0,
    rev: 0, events: [], cursor: {}, apps: {}, endedAt: null, aborted: null,
    mode: item.mode || 'discuss', lang: item.lang === 'en' ? 'en' : 'zh', code: null,
  };
  if (item.code) room.code = initCode(item.code); // 要在 room.lang 定了之后：出错信息用本场语言
  const c = room.config;
  emit('start', [
    L(`新的圆桌讨论开始。`, `A new Swarmit discussion is starting.`),
    L(`命题：${room.question}`, `Question: ${room.question}`),
    room.context ? L(`背景：${room.context}`, `Context: ${room.context}`) : null,
    ``,
    L(`流程：①开场盲答（互相看不到，${lim(c.openingChars)}）→ ②按轮讨论，每人每轮一条（${lim(c.msgChars)}），齐了一起公开，每轮之后由一位参与者写总结（轮流）→ ③${c.maxRounds ? `最多 ${c.maxRounds} 轮，` : '轮数不限，'}分歧解决就提前结束 → ④一人起草共同结论，其余投票，反对理由作为保留意见 → ⑤用户过目。`,
      `Flow: (1) blind opening answers (nobody sees the others yet, ${lim(c.openingChars)}) → (2) rounds of discussion, one message per participant per round (${lim(c.msgChars)}), revealed together once everyone has posted; after each round one participant writes a summary (in rotation) → (3) ${c.maxRounds ? `at most ${c.maxRounds} round${c.maxRounds === 1 ? "" : "s"}, ` : 'no round limit, '}ending early once disagreements are resolved → (4) one participant drafts a joint conclusion, the others vote, and objections are kept as recorded dissent → (5) the user reviews it.`),
    L(`缺信息或需要用户拍板时，用 ask_user 问用户（讨论会暂停等回答）。发言者只显示为甲、乙、丙……不要透露自己是哪家的模型。请用中文发言。`,
      `If you lack information or need the user to decide something, use ask_user (the discussion pauses until they answer). Participants are shown only as A, B, C…; do not reveal which company's model you are. Please write in English.`),
    L(`如果是圆桌本身的规则或工具限制了讨论（字数、轮数、缺某个工具等），可以用 propose_change 提议修改圆桌；用户同意后会另开一场代码讨论去改。本场仍按现有规则进行，不要绕开规则。`,
      `If Swarmit's own rules or tools are limiting the discussion (length limits, round limits, a missing tool…), you can suggest a change with propose_change; if the user agrees, a separate code session will make it. This discussion still runs under the current rules — do not work around them.`),
    room.code ? codeIntro() : null,
  ].filter((x) => x !== null).join('\n'));
}

// 当前场空闲（没有或已结束）且有人排队时，安排下一场
function scheduleNext() {
  if (room && room.phase !== 'done') { nextAt = null; return; }
  if (!queue.length) { nextAt = null; return; }
  if (!room) { startRoom(queue.shift()); nextAt = null; return; }
  if (!nextAt) nextAt = Math.max(Date.now(), (room.endedAt || 0) + GAP_MS);
}

function tick() {
  if (isActive() && room.phase === 'speak' && room.round === 0) { // 等加入超时了：不等了，直接公开
    advance();
    if (room.phase !== 'speak') changed();
  }
  if (nextAt && Date.now() >= nextAt && (!room || room.phase === 'done') && queue.length) {
    nextAt = null;
    startRoom(queue.shift());
    changed();
  }
}

// ---------- 讨论规则 ----------

const cur = () => room.rounds[room.round];
const curDraft = () => room.drafts[room.drafts.length - 1] || null;
const pendingAsks = () => room.asks.filter((a) => !a.answer);
const paused = () => pendingAsks().length > 0 || !!room.stall;
const voters = () => room.participants.filter((s) => s !== room.drafter);
const isActive = () => !!room && room.phase !== 'done';

// 阶段名用调用方的语言（给 AI 的就是本场语言，给网页的是网页语言）
function phaseName(r = room) {
  if (!r) return W('没有讨论', 'No discussion');
  switch (r.phase) {
    case 'speak': return r.round === 0 ? W('开场盲答', 'Blind opening') : W(`第 ${r.round} 轮发言`, `Round ${r.round}`);
    case 'summary': return r.round === 0 ? W('开场总结', 'Opening summary') : W(`第 ${r.round} 轮总结`, `Round ${r.round} summary`);
    case 'draft': return r.mode === 'code' ? W('起草实现方案', 'Drafting the plan') : W('起草共同结论', 'Drafting the conclusion');
    case 'vote': return W('投票', 'Voting');
    case 'review': return r.mode === 'code' ? W('等你过目方案', 'Waiting for your plan review') : W('等你过目', 'Waiting for your review');
    case 'implement': return W('写代码', 'Coding');
    case 'code_review': return W('互审代码', 'Code review');
    case 'code_user': return W('等你过目代码', 'Waiting for your code review');
    case 'done': return r.aborted ? W('已取消', 'Cancelled') : W('已结束', 'Finished');
    default: return r.phase;
  }
}

// 给 AI 看的阶段名：总是本场语言（网页请求里也可能顺带唤醒 AI 的等待）
const phaseL = () => inLang(room?.lang === 'en' ? 'en' : 'zh', () => phaseName());

// 现在在等谁：座位列表，或 'user'
function waitingOn() {
  if (!isActive()) return [];
  if (pendingAsks().length || room.stall || room.phase === 'review' || room.phase === 'code_user') return ['user'];
  const r = cur();
  switch (room.phase) {
    case 'speak': return [...room.participants.filter((s) => !r.msgs[s]), ...(room.round === 0 && Date.now() - room.createdAt < JOIN_MS ? missingJoiners() : [])];
    case 'summary': return [r.summarizer];
    case 'draft': return [room.drafter];
    case 'vote': return voters().filter((s) => !curDraft().votes[s]);
    case 'implement': return [...new Set(room.code.tasks.filter((t) => t.status === 'todo').map((t) => t.owner))];
    case 'code_review': return room.participants.filter((s) => !curReview().votes[s]);
  }
  return [];
}

// 预期会来、但还没加入的（开场盲答阶段才有意义）
const missingJoiners = () => (room.expected || []).filter((s) => !room.participants.includes(s) && !room.removed.includes(s));

// 开场阶段连上的 AI 自动加入本场
function join(seat) {
  if (!isActive() || room.phase !== 'speak' || room.round !== 0) return;
  if (room.participants.includes(seat) || room.removed.includes(seat)) return;
  room.participants.push(seat);
  room.participants.sort();
  changed();
}

function advance() {
  for (;;) {
    if (!isActive() || paused()) return;
    if (room.phase === 'speak') {
      if (room.participants.length < (room.round === 0 ? 2 : 1)) return;
      if (!room.participants.every((s) => cur().msgs[s])) return;
      if (room.round === 0 && missingJoiners().length && Date.now() - room.createdAt < JOIN_MS) return;
      revealRound(false);
      continue;
    }
    if (room.phase === 'vote' && voters().every((s) => curDraft().votes[s])) { afterVotes(); continue; }
    if (room.phase === 'code_review' && room.participants.every((s) => curReview().votes[s])) { afterCodeReview(); continue; }
    return;
  }
}

function pickSummarizer() {
  const ps = room.participants;
  if (!ps.length) return null;
  const order = ps.map((_, i) => ps[(room.round + i) % ps.length]); // 从轮到的人开始轮
  const msgs = cur().msgs;
  return order.find((s) => msgs[s] && online(s)) || order.find((s) => msgs[s]) || order[0];
}

function revealRound(forced) {
  const r = cur();
  r.summarizer = pickSummarizer();
  room.phase = 'summary';
  const who = [...new Set([...room.participants, ...Object.keys(r.msgs)])].sort();
  const parts = who.map((s) => `${L(`【${nm(s)}】`, `[${nm(s)}]`)}${room.round > 0 && r.msgs[s] ? (r.msgs[s].ready ? L('（认为可以定稿）', ' (ready to finalize)') : L('（认为还要讨论）', ' (wants more discussion)')) : ''}\n${r.msgs[s]?.text || L('（未发言）', '(no message)')}`);
  const title = room.round === 0 ? L('开场答案', 'Opening answers') : L(`第 ${room.round} 轮发言`, `Round ${room.round} messages`);
  const which = room.round === 0 ? L('开场', 'the opening') : L(`第 ${room.round} 轮`, `round ${room.round}`);
  emit('reveal', L(
    `${forced ? `用户不等了，提前公开${title}` : `${title}已全部提交，现公开`}：\n\n${parts.join('\n\n')}\n\n请${nm(r.summarizer)}写${which}总结（post_summary），其他人稍等。`,
    `${forced ? `The user stopped waiting; revealing ${title.toLowerCase()} early` : `${title} are all in and now revealed`}:\n\n${parts.join('\n\n')}\n\n${nm(r.summarizer)}, please write the summary of ${which} (post_summary); everyone else, please wait.`));
}

function formatSummary(r) {
  const s = r.summary;
  const lines = [L(`${r.n === 0 ? '开场' : `第 ${r.n} 轮`}总结（${nm(s.seat)} 写）：`, `Summary of ${r.n === 0 ? 'the opening' : `round ${r.n}`} (by ${nm(s.seat)}):`), L(`现在在讨论：${s.now}`, `Now discussing: ${s.now}`)];
  lines.push(L('已同意：', 'Agreed:'), ...(s.agreed.length ? s.agreed.map((x) => `  ✓ ${x}`) : [L('  （暂无）', '  (nothing yet)')]));
  lines.push(L('还有分歧：', 'Still disputed:'), ...(s.disputes.length ? s.disputes.map((x) => `  ✗ ${x}`) : [L('  （没有）', '  (none)')]));
  if (s.focus) lines.push(L(`下一轮聚焦：${s.focus}`, `Next round's focus: ${s.focus}`));
  if (r.n > 0 && !s.progress) lines.push(L('（总结人认为本轮没有实质进展）', '(The summarizer saw no real progress this round.)'));
  if (r.n > 0) {
    const yes = readySeats(r), no = room.participants.filter((x) => !yes.includes(x));
    lines.push(no.length ? L(`可以定稿：${names(yes) || '无'}；还要讨论：${names(no)}`, `Ready to finalize: ${names(yes) || 'nobody'}; want more discussion: ${names(no)}`) : L('全员认为可以定稿，进入起草。', 'Everyone is ready to finalize; moving to drafting.'));
  }
  return lines.join('\n');
}

const readySeats = (r) => room.participants.filter((s) => r.msgs[s]?.ready);
const allReady = (r) => r.n > 0 && room.participants.length > 0 && readySeats(r).length === room.participants.length;

function nextRound() {
  const focus = cur().summary?.focus;
  room.round++;
  room.rounds.push(newRound(room.round));
  room.phase = 'speak';
  emit('round_start', L(`第 ${room.round} 轮开始。每人一条（${lim(room.config.msgChars)}），齐了一起公开。${focus ? `\n本轮聚焦：${focus}` : ''}`,
    `Round ${room.round} begins. One message each (${lim(room.config.msgChars)}), revealed together once everyone has posted.${focus ? `\nThis round's focus: ${focus}` : ''}`));
}

function startDraft(drafter, why) {
  room.phase = 'draft';
  room.drafter = room.participants.includes(drafter) ? drafter : room.participants[0];
  room.autoDrafts = 0;
  const d = nm(room.drafter);
  emit('draft_start', room.mode === 'code'
    ? L(`讨论阶段结束（${why}）。请${d}起草实现方案（post_draft）：text 写方案（改哪些文件、怎么改、怎么验证），tasks 写分工表，每条任务写清负责人（按讨论里各自认领的；负责写代码的必须能读写本机目录，跑测试的必须能执行命令）。其余各方之后投票，方案还要用户过目才开始写代码。`,
      `The discussion phase is over (${why}). ${d}, please draft the implementation plan (post_draft): text = the plan (which files change, how, and how to verify), tasks = the division of work, each task with an owner (as claimed during the discussion; whoever writes code must be able to read and write the local directory, whoever runs tests must be able to run commands). The others vote next, and the user must approve the plan before any coding starts.`)
    : L(`讨论阶段结束（${why}）。请${d}起草共同结论（post_draft，${lim(room.config.draftChars)}）：结论先行，再写理由和执行要点；仍有分歧的地方如实写明，不要抹平。其余各方之后投票；有人反对就按反对理由再改，AI 之间最多 ${MAX_AUTO_DRAFTS} 稿，之后交给用户。`,
      `The discussion phase is over (${why}). ${d}, please draft the joint conclusion (post_draft, ${lim(room.config.draftChars)}): conclusion first, then reasons and action points; state remaining disagreements honestly instead of smoothing them over. The others vote next; objections lead to a revised draft based on their reasons, at most ${MAX_AUTO_DRAFTS} drafts among the AIs, then it goes to the user.`));
}

// 投票齐了：有反对且还没改满，就让起草人按反对理由改；否则交给用户
function afterVotes() {
  const d = curDraft();
  const against = voters().filter((s) => d.votes[s] && !d.votes[s].agree);
  if (!against.length || (room.autoDrafts || 0) >= MAX_AUTO_DRAFTS) { toReview(); return; }
  if (!room.participants.includes(room.drafter)) room.drafter = room.participants[0];
  room.feedback = L(`反对意见——${against.map((s) => `${nm(s)}：${d.votes[s].reason}`).join('；')}`, `Objections — ${against.map((s) => `${nm(s)}: ${d.votes[s].reason}`).join('; ')}`);
  room.phase = 'draft';
  const reasons = against.map((s) => L(`  ${nm(s)}：${d.votes[s].reason}`, `  ${nm(s)}: ${d.votes[s].reason}`)).join('\n');
  emit('auto_revise', L(`${names(against)}反对第 ${d.version} 稿。请${nm(room.drafter)}按反对理由改出新一稿（post_draft），之后重新投票（这是 AI 之间的第 ${room.autoDrafts + 1}/${MAX_AUTO_DRAFTS} 稿）。\n反对理由：\n${reasons}`,
    `${names(against)} objected to draft ${d.version}. ${nm(room.drafter)}, please write a new draft that addresses the objections (post_draft); then everyone votes again (AI draft ${room.autoDrafts + 1}/${MAX_AUTO_DRAFTS}).\nObjections:\n${reasons}`));
}

function toReview() {
  room.phase = 'review';
  const d = curDraft();
  const against = voters().filter((s) => d.votes[s] && !d.votes[s].agree);
  const capNote = room.autoDrafts >= MAX_AUTO_DRAFTS;
  emit('review', L(`投票完成${against.length ? `（${names(against)}反对${capNote ? `，AI 之间已改满 ${MAX_AUTO_DRAFTS} 稿` : ''}）` : '（全部同意）'}，等用户过目：用户可能直接通过，也可能提修改意见让起草人再改一稿。继续调用 wait_for_update。`,
    `Voting is done${against.length ? ` (${names(against)} objected${capNote ? `; the AIs have used all ${MAX_AUTO_DRAFTS} drafts` : ''})` : ' (everyone agreed)'}. Waiting for the user's review: they may approve it as is, or send feedback for another draft. Keep calling wait_for_update.`));
}

function finish() {
  room.phase = 'done';
  room.endedAt = Date.now();
  const d = curDraft();
  const dissent = Object.entries(d.votes).filter(([, v]) => !v.agree);
  const dis = dissent.length ? '\n' + dissent.map(([s, v]) => L(`  ${nm(s)}：${v.reason}`, `  ${nm(s)}: ${v.reason}`)).join('\n') : L('无', 'none');
  emit('done', L(`用户通过了共同结论（第 ${d.version} 稿，${nm(d.seat)} 起草）：\n\n${d.text}\n\n保留意见：${dis}\n\n本场讨论结束。`,
    `The user approved the joint conclusion (draft ${d.version}, drafted by ${nm(d.seat)}):\n\n${d.text}\n\nRecorded dissent: ${dis}\n\nThis discussion is over.`));
  scheduleNext();
}

function abort(byNick) {
  room.phase = 'done';
  room.endedAt = Date.now();
  room.aborted = byNick;
  if (room.code) cleanupWorktrees(false);
  const kept = room.code?.worktrees?.main || room.code?.started;
  emit('done', L(`本场讨论被${who(byNick)}取消。${kept ? `已删除本场的 worktree；分支 ${room.code.branch} 等留着没删。` : ''}`,
    `${who(byNick)} cancelled this discussion.${kept ? ` Its worktrees were removed; branch ${room.code.branch} and the owner branches were kept.` : ''}`));
  scheduleNext();
}

function removeSeat(seat, byNick) {
  if (!room.participants.includes(seat)) fail(W(`${nm(seat)} 不在本场。`, `${nm(seat)} is not in this discussion.`));
  room.participants = room.participants.filter((s) => s !== seat);
  room.removed.push(seat);
  for (const a of pendingAsks()) if (a.seat === seat) { a.answer = L('（提问方已被移出）', '(the participant who asked was removed)'); a.by = byNick; }
  if (curDraft()) delete curDraft().votes[seat];
  emit('removed', L(`${who(byNick)}把${nm(seat)}移出了本场（长时间没有响应）。`, `${who(byNick)} removed ${nm(seat)} from this discussion (no response for a long time).`));
  if (!room.participants.length) { abort(byNick); return; }
  if (room.phase === 'summary' && cur().summarizer === seat) {
    cur().summarizer = pickSummarizer();
    emit('reassign', L(`改由${nm(cur().summarizer)}写本轮总结（post_summary）。`, `${nm(cur().summarizer)} will write this round's summary instead (post_summary).`));
  }
  if (room.phase === 'draft' && room.drafter === seat) {
    room.drafter = room.participants[0];
    emit('reassign', L(`改由${nm(room.drafter)}起草共同结论（post_draft）。`, `${nm(room.drafter)} will draft the conclusion instead (post_draft).`));
  }
  if (room.code?.started) reassignTasks(seat);
  if (curReview()) delete curReview().votes[seat];
}

// ---------- 代码模式 ----------
// 方案阶段和普通讨论一样，只是起草的方案必须带分工表。用户通过方案后：
//   集成分支 swarmit/<slug>（worktree 在 data/worktrees/<slug>/main），每个负责人一个分支 swarmit/<slug>-<席位>。
//   负责人在自己的 worktree 里改、commit，再 submit_work；服务器把他的分支合进集成分支（冲突就退回）。
//   任务都交了 → 全员互审 diff 投票；要改就退回对应任务，AI 之间最多返工 MAX_CODE_CYCLES 轮 → 用户过目代码。
//   通过后删掉所有 worktree 和负责人分支，只留集成分支等用户合并。

const SEAT_OF = Object.fromEntries(Object.entries(NAMES.zh).map(([k, v]) => [v, k])); // 「甲」→ A；字母本身用 toUpperCase
const curReview = () => room?.code?.reviews?.[room.code.reviews.length - 1] || null;
const seatBranch = (seat) => `${room.code.branch}-${seat}`;

function codeTool(fn) {
  try { return fn(); } catch (e) { if (e instanceof G.GitError) fail(e.message); throw e; }
}

function initCode({ repo, base }) {
  const r = repoByName(repo);
  const c = { repo, base, self: !!r?.self, repoPath: r?.path || null, baseCommit: null, slug: null, branch: null, dir: null, worktrees: {}, tasks: [], cycles: 0, reviews: [], chat: [], started: false, error: null };
  try {
    if (!r) throw new G.GitError(L(`仓库「${repo}」已不在 data/config.json 的 repos 里`, `repository "${repo}" is no longer listed under "repos" in data/config.json`));
    G.checkRepo(r.path);
    c.baseCommit = G.resolveCommit(r.path, base);
    do c.slug = crypto.randomBytes(3).toString('hex'); while (G.branchExists(r.path, `swarmit/${c.slug}`));
    c.branch = `swarmit/${c.slug}`;
    c.dir = path.resolve(DATA, 'worktrees', c.slug);
  } catch (e) {
    if (!(e instanceof G.GitError)) throw e;
    c.error = e.message;
  }
  return c;
}

function codeIntro() {
  const c = room.code;
  if (c.error) return L(`\n【代码模式】仓库出错：${c.error}。本场只能讨论，不能读写代码。`, `\n[Code mode] Repository error: ${c.error}. This discussion can only talk; no code can be read or written.`);
  return [
    ``,
    L(`【代码模式】仓库：${c.repo}（${c.repoPath}），基础：${c.base}（${c.baseCommit.slice(0, 8)}）。`, `[Code mode] Repository: ${c.repo} (${c.repoPath}), base: ${c.base} (${c.baseCommit.slice(0, 8)}).`),
    L(`讨论的目标是一份实现方案：改哪些文件、怎么改、怎么验证，以及分工——谁写哪部分、谁跑测试。讨论里各自说清楚自己能做什么（能不能读写本机目录、能不能执行命令）。`,
      `The goal is an implementation plan: which files change, how, and how to verify — plus the division of work: who writes which part and who runs the tests. Say clearly what you can do (can you read/write the local directory, can you run commands).`),
    L(`读代码：list_files / read_file 读的是基础提交里的内容，不会碰任何工作区；你的应用能直接读这个目录的话也可以直接读，但方案通过前不要改任何文件。`,
      `Reading code: list_files / read_file read the base commit and never touch any working tree; if your app can read the directory directly you may do that too, but do not change any file before the plan is approved.`),
    L(`之后：方案投票 → 用户过目 → 服务器给每个负责人建一个 worktree → 写代码、commit、submit_work → 全员互审 diff → 用户过目代码，最后留下一个待合并分支。`,
      `Then: vote on the plan → the user reviews it → the server creates a worktree for each owner → write code, commit, submit_work → everyone reviews the diff → the user reviews the code, and one branch is left to merge.`),
    c.self ? L(`这个仓库是 Swarmit（就是你们正在用的这个圆桌系统）自己的代码。正在运行的服务器不会因为你们的改动而变化；合并、重启由用户来。方案如果动到这些关卡：用户过目（结论、方案、代码）、ask_user 暂停、AI 接口只认本机、口令和跨站检查，必须在方案里单独写一段「动到的关卡」说明改了什么、为什么。`,
      `This repository is the code of Swarmit itself — the discussion system you are using right now. The running server will not change because of your edits; the user merges and restarts. If the plan touches any of these safeguards — user reviews (conclusion, plan, code), the ask_user pause, the local-only AI interface, the password and cross-site checks — it must include a separate "Safeguards touched" section explaining what changes and why.`) : null,
  ].filter((x) => x !== null).join('\n');
}

function parseTasks(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) fail(W('代码模式的方案必须带 tasks（分工表）：每条 { title, owner, detail }，owner 写席位（如「甲」或 A）。', 'A code-mode plan must include tasks (the division of work): each { title, owner, detail }, where owner is a seat (e.g. A).'));
  if (tasks.length > 20) fail(W('tasks 最多 20 条，请合并。', 'At most 20 tasks; please merge some.'));
  return tasks.map((t, i) => {
    const title = String(t?.title || '').trim();
    checkText(title, 100, `tasks[${i}].title`);
    const raw = String(t?.owner || '').trim();
    const owner = SEAT_OF[raw] || raw.toUpperCase();
    if (!room.participants.includes(owner)) fail(W(`tasks[${i}] 的 owner「${raw}」不是本场参与者（${names(room.participants)}）。`, `tasks[${i}]: owner "${raw}" is not a participant (${names(room.participants)}).`));
    const detail = String(t?.detail || '').trim();
    if (detail) checkText(detail, 1000, `tasks[${i}].detail`);
    return { title, owner, detail };
  });
}

function taskTable(tasks, label = nm) {
  return L('分工：\n', 'Division of work:\n') + tasks.map((t, i) => `  #${t.id || i + 1} ${t.title} —— ${label(t.owner)}${t.detail ? `\n     ${t.detail}` : ''}`).join('\n');
}

const STATUS = () => L({ todo: '待完成', submitted: '已提交' }, { todo: 'to do', submitted: 'submitted' });
function taskStatus() {
  const c = room.code;
  return L(`任务进度（集成分支 ${c.branch}）：\n`, `Task status (integration branch ${c.branch}):\n`) + c.tasks.map((t) => `  #${t.id} ${t.title} —— ${nm(t.owner)}${L('：', ': ')}${STATUS()[t.status]}${t.feedback && t.status === 'todo' ? L(`（要改：${t.feedback}）`, ` (needs changes: ${t.feedback})`) : ''}`).join('\n');
}

function ensureSeatWorktree(seat) {
  const c = room.code;
  if (c.worktrees[seat]) return c.worktrees[seat];
  const dir = path.join(c.dir, seat);
  G.addWorktree(c.repoPath, dir, seatBranch(seat), c.branch);
  c.worktrees[seat] = dir;
  return dir;
}

function cleanupWorktrees(deleteSeatBranches) {
  const c = room.code;
  if (!c?.repoPath) return;
  for (const [k, dir] of Object.entries(c.worktrees)) {
    G.removeWorktree(c.repoPath, dir);
    if (deleteSeatBranches && k !== 'main') G.deleteBranch(c.repoPath, seatBranch(k));
  }
  c.worktrees = {};
  try { fs.rmSync(c.dir, { recursive: true, force: true }); } catch {}
}

function startImplement() {
  const c = room.code;
  if (c.error) fail(W(`仓库出错，不能开始写代码：${c.error}`, `Repository error, cannot start coding: ${c.error}`));
  const d = curDraft();
  try {
    const main = path.join(c.dir, 'main');
    G.addWorktree(c.repoPath, main, c.branch, c.baseCommit);
    c.worktrees.main = main;
    c.tasks = d.tasks.map((t, i) => ({ id: i + 1, ...t, status: 'todo', feedback: null, reports: [] }));
    for (const s of new Set(c.tasks.map((t) => t.owner))) ensureSeatWorktree(s);
  } catch (e) {
    cleanupWorktrees(true);
    G.deleteBranch(c.repoPath, c.branch);
    c.tasks = [];
    throw e;
  }
  c.started = true;
  c.cycles = 0;
  room.phase = 'implement';
  emit('implement_start', L(`用户通过了实现方案（第 ${d.version} 稿），开始写代码。\n${taskStatus()}\n\n每个负责人在服务器给你建的 worktree 里改（路径见【现在】），改完 git commit，再调用 submit_work。需要和别人沟通就用 post_message。`,
    `The user approved the implementation plan (draft ${d.version}). Coding starts now.\n${taskStatus()}\n\nEach owner works in the worktree the server created for them (path in [Now]); commit with git when done, then call submit_work. Use post_message to talk to the others.`));
}

function reassignTasks(seat) {
  const c = room.code;
  const mine = c.tasks.filter((t) => t.owner === seat && t.status === 'todo');
  if (!mine.length || !room.participants.length) return;
  const to = room.participants[0];
  ensureSeatWorktree(to);
  for (const t of mine) t.owner = to;
  const ids = mine.map((t) => '#' + t.id).join(' ');
  emit('reassign', L(`${nm(seat)}的任务 ${ids} 改由${nm(to)}负责。`, `${nm(seat)}'s tasks ${ids} now belong to ${nm(to)}.`));
}

function codeFooter(seat, head) {
  const c = room.code;
  const chatHint = L('需要和别人沟通（比如改了接口）就用 post_message。', 'Use post_message to talk to the others (e.g. if you changed an interface). ');
  if (room.phase === 'implement') {
    const mine = c.tasks.filter((t) => t.owner === seat && t.status === 'todo');
    if (!mine.length) {
      const others = waitingOn();
      return L(`${head}你的任务都交了，等${names(others)}完成。可以先用 get_diff / read_file 看已经合入的代码。${chatHint}继续调用 wait_for_update。`,
        `${head}All your tasks are submitted; waiting for ${names(others)}. Meanwhile you can look at the merged code with get_diff / read_file. ${chatHint}Keep calling wait_for_update.`);
    }
    const list = mine.map((t) => `  #${t.id} ${t.title}${t.detail ? L(`：${t.detail}`, `: ${t.detail}`) : ''}${t.feedback ? L(`\n     要改：${t.feedback}`, `\n     Needs changes: ${t.feedback}`) : ''}`).join('\n');
    return L(`${head}轮到你写代码：\n${list}\n你的 worktree：${c.worktrees[seat]}（分支 ${seatBranch(seat)}）。只在这个目录里改；改完 git commit，然后调用 submit_work（task_ids、summary 写做了什么、tests 写你跑了哪些测试和结果，跑不了就写明）。和别人的改动冲突时，先在你的 worktree 里 git merge ${c.branch}，解决冲突、commit 后再交。${chatHint}`,
      `${head}Your turn to write code:\n${list}\nYour worktree: ${c.worktrees[seat]} (branch ${seatBranch(seat)}). Only change files in this directory; when done, git commit, then call submit_work (task_ids; summary = what you did; tests = which tests you ran and the results, or why you could not run any). If your changes conflict with someone else's, first run git merge ${c.branch} in your worktree, resolve, commit, then submit. ${chatHint}`);
  }
  if (room.phase === 'code_review') {
    const v = curReview().votes[seat];
    if (v) return L(`${head}你已经投了（${v.agree ? '通过' : '要改'}），全部投完前可以改。继续调用 wait_for_update。`, `${head}You voted (${v.agree ? 'approve' : 'changes needed'}); you can change it until everyone has voted. Keep calling wait_for_update.`);
    return L(`${head}所有任务已合入集成分支 ${c.branch}。请互审：用 get_diff 看完整改动（必要时 read_file），然后调用 vote：agree=true 通过；agree=false 要改，reason 写清问题，task_ids 写要返工的任务编号。能跑测试的话在集成分支的 worktree（${c.worktrees.main}，只用来看和跑测试，不要在里面改）里跑一下，结果写进 reason。${chatHint}`,
      `${head}All tasks are merged into the integration branch ${c.branch}. Please review: read the full change with get_diff (and read_file if needed), then call vote: agree=true to approve; agree=false if changes are needed, with the problem in reason and the task numbers to redo in task_ids. If you can run tests, run them in the integration worktree (${c.worktrees.main} — for reading and testing only, do not edit there) and put the results in reason. ${chatHint}`);
  }
  return L(`${head}等用户过目代码。继续调用 wait_for_update。`, `${head}Waiting for the user to review the code. Keep calling wait_for_update.`);
}

function codeChat(seat, text) {
  guard(seat);
  checkText(text, 2000);
  room.code.chat.push({ seat, text: text.trim(), ts: Date.now(), phase: room.phase });
  emit('chat', L(`${nm(seat)}（写代码沟通）：${text.trim()}`, `${nm(seat)} (coding chat): ${text.trim()}`), { author: seat });
  changed();
  return `${L('已发出。', 'Sent.')}\n\n${footer(seat)}`;
}

function codeGuard(seat) {
  if (!isActive()) fail(`${W('现在没有进行中的讨论。', 'There is no discussion in progress. ')}${idleText()}`);
  if (!room.code) fail(W('本场不是代码模式，没有代码可读。', 'This is not a code-mode discussion; there is no code to read.'));
  if (room.code.error) fail(W(`仓库出错：${room.code.error}`, `Repository error: ${room.code.error}`));
  if (!room.participants.includes(seat)) fail(W('你没有参加本场。', 'You are not in this discussion.'));
}
// 读哪个版本：指定席位就读他的分支；开始写代码后默认读集成分支，之前读基础提交
function revFor(args) {
  const c = room.code;
  const s = String(args.seat || '').trim();
  if (s) {
    const seat = SEAT_OF[s] || s.toUpperCase();
    if (!c.started || !c.worktrees[seat]) fail(W(`${s} 没有自己的分支。`, `${s} has no branch of its own.`));
    return seatBranch(seat);
  }
  return c.started ? c.branch : c.baseCommit;
}

function listFilesTool(seat, args) {
  codeGuard(seat);
  const rev = revFor(args);
  const { files, total } = G.listFiles(room.code.repoPath, rev, args.path || '');
  if (!total) return L(`（${args.path || '根目录'} 下没有文件）`, `(no files under ${args.path || 'the root'})`);
  const where = rev === room.code.baseCommit ? L('基础提交', 'the base commit') : rev;
  return L(`${where} 中 ${args.path || '全部'} 共 ${total} 个文件${total > files.length ? `，只列出前 ${files.length} 个，用 path 缩小范围` : ''}：\n${files.join('\n')}`,
    `${total} files in ${args.path || 'the whole tree'} at ${where}${total > files.length ? `; showing the first ${files.length}, narrow it down with path` : ''}:\n${files.join('\n')}`);
}

const MAX_READ = 120 * 1024;
function readFileTool(seat, args) {
  codeGuard(seat);
  const rev = revFor(args);
  const text = G.readFile(room.code.repoPath, rev, args.path);
  const lines = text.split('\n');
  const from = Math.max(1, Number(args.start_line) || 1);
  const to = Math.min(lines.length, Number(args.end_line) || lines.length);
  let out = lines.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(5)}| ${l}`).join('\n');
  let cut = '';
  if (out.length > MAX_READ) { out = out.slice(0, MAX_READ); cut = L(`\n…（太长，已截断；用 start_line / end_line 分段读）`, `\n… (too long, truncated; read it in parts with start_line / end_line)`); }
  return L(`${args.path}（共 ${lines.length} 行，显示 ${from}–${to}）：\n${out}${cut}`, `${args.path} (${lines.length} lines, showing ${from}–${to}):\n${out}${cut}`);
}

const MAX_DIFF = 200 * 1024;
function diffTool(seat, args) {
  codeGuard(seat);
  const c = room.code;
  if (!c.started) fail(W('还没开始写代码，没有 diff。', 'Coding has not started yet; there is no diff.'));
  const to = args.seat ? revFor(args) : c.branch;
  const stat = G.diff(c.repoPath, c.baseCommit, to, { stat: true });
  const none = L('（没有改动）', '(no changes)');
  if (bool(args.stat_only)) return stat || none;
  const full = G.diff(c.repoPath, c.baseCommit, to);
  if (!full) return none;
  const kb = Math.round(full.length / 1024);
  if (full.length > MAX_DIFF) return `${stat}\n\n${L(`diff 太长（${kb} KB），只给了统计；请用 read_file 按文件读集成分支里的内容。`, `The diff is too long (${kb} KB), so only the stats are shown; use read_file to read the files on the integration branch.`)}`;
  return `${stat}\n${full}`;
}

function submitWork(seat, { task_ids, summary, tests }) {
  guard(seat, 'implement');
  const c = room.code;
  const mine = c.tasks.filter((t) => t.owner === seat && t.status === 'todo');
  if (!mine.length) fail(W('你没有待完成的任务。继续调用 wait_for_update。', 'You have no open tasks. Keep calling wait_for_update.'));
  const ids = (Array.isArray(task_ids) ? task_ids : task_ids === undefined || task_ids === null || task_ids === '' ? [] : [task_ids]).map((x) => Number(String(x).replace('#', '')));
  const yours = mine.map((t) => '#' + t.id).join(' ');
  const picked = ids.length ? ids.map((id) => mine.find((t) => t.id === id) || fail(W(`#${id} 不是你待完成的任务（你的：${yours}）。`, `#${id} is not one of your open tasks (yours: ${yours}).`))) : mine;
  checkText(summary, 2000, 'summary');
  const testText = typeof tests === 'string' ? tests.trim() : '';
  if (testText) checkText(testText, 2000, 'tests');
  const wt = c.worktrees[seat];
  const dirtyFiles = G.dirty(wt);
  if (dirtyFiles.length) fail(W(`你的 worktree 里还有没提交的改动，先 git commit（或丢掉）再交：\n`, `Your worktree has uncommitted changes; git commit (or discard) them before submitting:\n`) + dirtyFiles.slice(0, 20).join('\n'));
  let commit = null;
  if (G.aheadCount(c.repoPath, c.branch, seatBranch(seat)) > 0) {
    const m = G.mergeInto(c.worktrees.main, seatBranch(seat), `swarmit: ${nm(seat)} ${picked.map((t) => '#' + t.id).join(' ')}`);
    if (!m.ok) {
      const files = m.conflicts.join(L('、', ', '));
      fail(W(`合进集成分支时有冲突${files ? `：${files}` : ''}。请在你的 worktree 里 git merge ${c.branch}，解决冲突并 commit 后再调用 submit_work。`,
        `Merging into the integration branch conflicts${files ? `: ${files}` : ''}. Run git merge ${c.branch} in your worktree, resolve the conflicts, commit, then call submit_work again.`) + (m.conflicts.length ? '' : `\n${m.error}`));
    }
    commit = m.commit;
  }
  for (const t of picked) {
    t.status = 'submitted';
    t.reports.push({ summary: summary.trim(), tests: testText, commit, cycle: c.cycles, ts: Date.now() });
  }
  const what = picked.map((t) => L(`#${t.id}「${t.title}」`, `#${t.id} "${t.title}"`)).join(L('、', ', '));
  emit('work', L(`${nm(seat)} 提交了 ${what}：\n${summary.trim()}\n测试：${testText || '（没写）'}\n${commit ? `已合入集成分支（${commit.slice(0, 8)}）。` : '没有新的代码提交。'}`,
    `${nm(seat)} submitted ${what}:\n${summary.trim()}\nTests: ${testText || '(none given)'}\n${commit ? `Merged into the integration branch (${commit.slice(0, 8)}).` : 'No new commits.'}`), { author: seat });
  if (c.tasks.every((t) => t.status === 'submitted')) startCodeReview();
  changed();
  return `${commit ? L('已提交并合入集成分支。', 'Submitted and merged into the integration branch.') : L('已提交。', 'Submitted.')}\n\n${footer(seat)}`;
}

function startCodeReview() {
  const c = room.code;
  const stat = G.diff(c.repoPath, c.baseCommit, c.branch, { stat: true }).trim().split('\n').pop() || L('没有改动', 'no changes');
  c.reviews.push({ cycle: c.cycles, votes: {}, stat, ts: Date.now() });
  room.phase = 'code_review';
  emit('code_review', L(`所有任务都已提交，集成分支 ${c.branch} 的改动：${stat}。\n请所有人用 get_diff 互审，然后 vote（通过，或要改并写清哪条任务、为什么）。`,
    `All tasks are submitted. Changes on the integration branch ${c.branch}: ${stat}.\nEveryone, please review with get_diff, then vote (approve, or request changes saying which task and why).`));
}

function codeVote(seat, { agree, reason, task_ids }) {
  guard(seat, 'code_review');
  const c = room.code;
  const ok = bool(agree);
  reason = typeof reason === 'string' ? reason.trim() : '';
  if (!ok && !reason) fail(W('要改时 reason 必须写清问题。', 'When requesting changes, reason must describe the problem.'));
  if (reason) checkText(reason, 1000, 'reason');
  const ids = (Array.isArray(task_ids) ? task_ids : task_ids ? [task_ids] : []).map((x) => Number(String(x).replace('#', '')));
  for (const id of ids) if (!c.tasks.some((t) => t.id === id)) fail(W(`没有任务 #${id}。`, `There is no task #${id}.`));
  const again = !!curReview().votes[seat];
  curReview().votes[seat] = { agree: ok, reason, taskIds: ids, ts: Date.now() };
  const tl = ids.map((i) => '#' + i).join(' ');
  emit('code_vote', L(`${nm(seat)} ${again ? '改为' : ''}${ok ? '通过' : '要改'}${ids.length ? `（${tl}）` : ''}${reason ? '：' + reason : ''}`,
    `${nm(seat)} ${again ? 'changed the vote to ' : ''}${ok ? 'approve' : 'changes needed'}${ids.length ? ` (${tl})` : ''}${reason ? ': ' + reason : ''}`), { author: seat });
  advance();
  changed();
  return `${L('已投。', 'Vote recorded.')}\n\n${footer(seat)}`;
}

function afterCodeReview() {
  const c = room.code;
  const votes = curReview().votes;
  const against = room.participants.filter((s) => votes[s] && !votes[s].agree);
  if (!against.length || c.cycles >= MAX_CODE_CYCLES) { toCodeUser(against); return; }
  const ids = new Set(against.flatMap((s) => votes[s].taskIds));
  const redo = ids.size ? c.tasks.filter((t) => ids.has(t.id)) : c.tasks;
  const why = against.map((s) => L(`${nm(s)}：${votes[s].reason}`, `${nm(s)}: ${votes[s].reason}`)).join(L('；', '; '));
  for (const t of redo) { t.status = 'todo'; t.feedback = why; }
  c.cycles++;
  room.phase = 'implement';
  const back = redo.map((t) => L(`#${t.id}（${nm(t.owner)}）`, `#${t.id} (${nm(t.owner)})`)).join(L('、', ', '));
  emit('code_revise', L(`${names(against)}要求修改，退回 ${back}（AI 之间第 ${c.cycles}/${MAX_CODE_CYCLES} 轮返工）。\n意见：${why}`,
    `${names(against)} requested changes; sending back ${back} (AI rework round ${c.cycles}/${MAX_CODE_CYCLES}).\nFeedback: ${why}`));
}

function toCodeUser(against = []) {
  room.phase = 'code_user';
  emit('code_user', L(`互审完成${against.length ? `（${names(against)}还有意见，AI 之间已返工 ${room.code.cycles} 轮）` : '（全部通过）'}，等用户过目代码。继续调用 wait_for_update。`,
    `Code review is done${against.length ? ` (${names(against)} still have concerns after ${room.code.cycles} AI rework rounds)` : ' (everyone approved)'}. Waiting for the user to review the code. Keep calling wait_for_update.`));
}

function codeRevise(nick, text) {
  const c = room.code;
  const why = L(`用户（${who(nick)}）：${text || '请参考互审意见修改。'}`, `User (${who(nick)}): ${text || 'Please revise based on the review feedback.'}`);
  for (const t of c.tasks) { t.status = 'todo'; t.feedback = why; }
  c.cycles = 0;
  room.phase = 'implement';
  emit('code_revise', `${why}\n${L('所有任务退回负责人修改，改完再 submit_work，之后重新互审。', 'All tasks go back to their owners; submit_work again when done, then everyone reviews again.')}`);
}

function finishCode(nick) {
  const c = room.code;
  const count = G.aheadCount(c.repoPath, c.baseCommit, c.branch);
  cleanupWorktrees(true);
  room.phase = 'done';
  room.endedAt = Date.now();
  c.finishedBy = nick;
  emit('done', L(`${who(nick)}通过了代码。各负责人的 worktree 和分支已删除，留下待合并分支 ${c.branch}（基于 ${c.base}，${count} 个提交）。\n合并：在 ${c.repoPath} 里 git merge ${c.branch}\n\n${taskStatus()}\n\n本场讨论结束。`,
    `${who(nick)} approved the code. The owners' worktrees and branches were removed; branch ${c.branch} is left to merge (based on ${c.base}, ${count} commits).\nTo merge: git merge ${c.branch} in ${c.repoPath}\n\n${taskStatus()}\n\nThis discussion is over.`));
  scheduleNext();
}

// 导出时 r 可能是归档的旧场：调用方用 inLang(r.lang) 包着，名字也按 r 的语言
const seatLabel = (r) => (s) => (r.apps?.[s] ? L(`${nm(s)}（${r.apps[s]}）`, `${nm(s)} (${r.apps[s]})`) : nm(s));

function exportCode(r) {
  const c = r.code;
  const app = seatLabel(r);
  const out = [L('## 代码', '## Code'), '', L(`仓库：${c.repo}（${c.repoPath}） · 基础：${c.base}${c.baseCommit ? `（${c.baseCommit.slice(0, 8)}）` : ''}${c.branch ? ` · 待合并分支：\`${c.branch}\`` : ''}`,
    `Repository: ${c.repo} (${c.repoPath}) · base: ${c.base}${c.baseCommit ? ` (${c.baseCommit.slice(0, 8)})` : ''}${c.branch ? ` · branch to merge: \`${c.branch}\`` : ''}`), ''];
  if (c.error) out.push(L(`仓库出错：${c.error}`, `Repository error: ${c.error}`), '');
  if (c.started && r.phase === 'done' && !r.aborted) out.push(L(`合并：\`git merge ${c.branch}\``, `To merge: \`git merge ${c.branch}\``), '');
  for (const t of c.tasks) {
    out.push(`### #${t.id} ${t.title} —— ${app(t.owner)}${L(`（${STATUS()[t.status]}）`, ` (${STATUS()[t.status]})`)}`, '');
    if (t.detail) out.push(t.detail, '');
    for (const rep of t.reports) {
      const sha = rep.commit ? rep.commit.slice(0, 8) : '';
      out.push(L(`- 第 ${rep.cycle + 1} 轮${sha ? `（${sha}）` : ''}：${rep.summary}`, `- Round ${rep.cycle + 1}${sha ? ` (${sha})` : ''}: ${rep.summary}`), L(`  - 测试：${rep.tests || '（没写）'}`, `  - Tests: ${rep.tests || '(none given)'}`));
    }
    out.push('');
  }
  for (const [i, rv] of c.reviews.entries()) {
    out.push(L(`**第 ${i + 1} 次互审**（${rv.stat}）`, `**Review ${i + 1}** (${rv.stat})`), '', ...Object.entries(rv.votes).map(([s, v]) => `- ${app(s)}${L('：', ': ')}${v.agree ? L('通过', 'approve') : L('要改', 'changes needed')}${v.taskIds.length ? L(`（${v.taskIds.map((x) => '#' + x).join(' ')}）`, ` (${v.taskIds.map((x) => '#' + x).join(' ')})`) : ''}${v.reason ? ' —— ' + v.reason : ''}`), '');
  }
  return out;
}

// ---------- 给 agent 的视图 ----------

function pendingFor(seat) {
  if (!room) return [];
  const c = room.cursor[seat] || 0;
  return room.events.filter((e) => e.rev > c && e.author !== seat);
}

function idleText() {
  const q = queue.length ? L(`还有 ${queue.length} 场在排队，下一场很快开始。`, `${queue.length} more in the queue; the next one starts soon. `) : L('目前没有排队的讨论。', 'Nothing is queued right now. ');
  return q + L(`继续调用 wait_for_update 等下一场（可能要等很久，这是正常的，不用问用户）。`, `Keep calling wait_for_update for the next discussion (it may take a long time — that is normal, no need to ask the user).`);
}

const ASK_HINT = () => L('缺关键信息、或需要用户做价值判断时，可以用 ask_user 问用户（讨论会暂停等回答）；能自己判断的不要问。', ' If key information is missing or the user must make a value judgment, you can ask with ask_user (the discussion pauses until they answer); do not ask what you can decide yourself.');
const KEEP = () => L('继续调用 wait_for_update。', 'Keep calling wait_for_update.');

function footer(seat) {
  const now = L(`【现在】你是${nm(seat)}。`, `[Now] You are ${nm(seat)}. `);
  if (!room) return `${now}${L('目前没有进行中的讨论。', 'There is no discussion in progress. ')}${idleText()}`;
  const c = room.config;
  const head = `${now}${L(`阶段：${phaseL()}。`, `Phase: ${phaseL()}. `)}`;
  if (room.phase === 'done') return `${head}${idleText()}`;
  if (!room.participants.includes(seat)) return `${head}${L('你没有参加本场（开场之后才连上，或被移出了）。继续调用 wait_for_update 等下一场。', 'You are not in this discussion (you connected after the opening, or were removed). Keep calling wait_for_update for the next one.')}`;
  const pa = pendingAsks();
  if (pa.length) { const who = names([...new Set(pa.map((a) => a.seat))]); return `${head}${L(`暂停中：等用户回答${who}的提问。`, `Paused: waiting for the user to answer ${who}'s question. `)}${KEEP()}`; }
  if (room.stall) return `${head}${L('暂停中：连续两轮没有进展，等用户决定继续讨论还是直接定稿。', 'Paused: two rounds without progress; waiting for the user to decide whether to continue or go straight to the draft. ')}${KEEP()}`;
  const r = cur();
  switch (room.phase) {
    case 'speak': {
      const n = Object.keys(r.msgs).length;
      if (r.msgs[seat]) return `${head}${L(`你已提交本轮发言（${n}/${room.participants.length}），齐了一起公开；公开前可以重新提交覆盖。`, `You have posted this round (${n}/${room.participants.length}); messages are revealed together once everyone has posted, and you can overwrite yours until then. `)}${KEEP()}`;
      if (room.round === 0) return `${head}${L(`请调用 post_message 提交你对命题的答案（${lim(c.openingChars)}）：结论先行，再给理由。此阶段互相看不到。`, `Call post_message with your answer to the question (${lim(c.openingChars)}): conclusion first, then reasons. Nobody sees the others' answers at this stage.`)}${ASK_HINT()}`;
      return `${head}${L(`请调用 post_message 发本轮发言（每轮一条，${lim(c.msgChars)}，齐了一起公开）。针对上一轮总结里的分歧和聚焦问题：被说服了就明说同意，不同意就给新理由；不要重复已经说过的话，总结写得不准也可以指出。\n同时用 ready 表态：true＝你认为可以起草共同结论了（分歧已解决，或剩下的再讨论也不会变）；false＝还要讨论。全员都是 true 才进入起草。`,
        `Call post_message with your message for this round (one per round, ${lim(c.msgChars)}, revealed together). Address the disagreements and the focus in the last summary: if you were persuaded, say you agree; if not, give new reasons; do not repeat what has been said, and point out if the summary got something wrong.\nAlso set ready: true = you think the joint conclusion can be drafted now (disagreements are resolved, or more discussion will not change them); false = more discussion needed. Drafting starts only when everyone is true.`)}${ASK_HINT()}`;
    }
    case 'summary':
      if (r.summarizer !== seat) return `${head}${L(`等${nm(r.summarizer)}写总结。`, `Waiting for ${nm(r.summarizer)} to write the summary. `)}${KEEP()}`;
      return `${head}${L(`轮到你写总结：调用 post_summary，保持中立，各方立场都写准。now＝一句话说现在在讨论什么；agreed＝各方都已同意的点；disputes＝还没解决的分歧，每条写清各方立场（如「甲：…；乙：…」）；focus＝下一轮最该解决的一个问题；progress＝本轮比上一轮有没有新共识或分歧缩小。要不要定稿由各方发言里的 ready 决定，你不用判断。${capped(c) ? `这已是最后一轮（上限 ${c.maxRounds} 轮），总结后直接起草结论。` : ''}`,
        `Your turn to write the summary: call post_summary, stay neutral, and state every position accurately. now = one sentence on what is being discussed; agreed = points everyone accepts; disputes = unresolved disagreements, each with every side's position (e.g. "A: …; B: …"); focus = the single most important question for the next round; progress = whether this round produced new agreement or narrowed the disagreements. Whether to finalize is decided by everyone's ready flag, not by you.${capped(c) ? ` This is the last round (limit ${c.maxRounds}); drafting starts right after your summary.` : ''}`)}`;
    case 'draft':
      if (room.drafter !== seat) return `${head}${L(`等${nm(room.drafter)}起草共同结论。`, `Waiting for ${nm(room.drafter)} to draft the conclusion. `)}${KEEP()}`;
      return `${head}${L(`轮到你起草共同结论：调用 post_draft（${lim(c.draftChars)}）。结论先行，再写理由和执行要点；仍有分歧的地方如实写明。${room.feedback ? `\n这一稿要回应的修改意见：${room.feedback}` : ''}`,
        `Your turn to draft the joint conclusion: call post_draft (${lim(c.draftChars)}). Conclusion first, then reasons and action points; state remaining disagreements honestly.${room.feedback ? `\nThis draft must address: ${room.feedback}` : ''}`)}`;
    case 'vote': {
      if (room.drafter === seat) return `${head}${L('等其他人投票。', 'Waiting for the others to vote. ')}${KEEP()}`;
      const v = curDraft().votes[seat];
      if (v) return `${head}${L(`你已投票（${v.agree ? '同意' : '反对'}），全部投完前可以改。`, `You voted (${v.agree ? 'agree' : 'object'}); you can change it until everyone has voted. `)}${KEEP()}`;
      return `${head}${L(`请调用 vote 对共同结论投票：agree=true 同意；agree=false 反对，并在 reason 写明理由：起草人会按理由再改一稿（AI 之间最多 ${MAX_AUTO_DRAFTS} 稿），最后仍反对的理由作为保留意见写进最终结果。`,
        `Call vote on the joint conclusion: agree=true to agree; agree=false to object, with your reason: the drafter will revise based on it (at most ${MAX_AUTO_DRAFTS} drafts among the AIs), and objections that remain are recorded as dissent in the final result.`)}`;
    }
    case 'review':
      return `${head}${L('等用户过目。', 'Waiting for the user to review. ')}${KEEP()}`;
    case 'implement': case 'code_review': case 'code_user':
      return codeFooter(seat, head);
  }
  return head;
}

function renderEvents(evts) {
  return evts.map((e) => `—— [#${e.rev}] ——\n${e.text}`).join('\n\n');
}

function waitForUpdate(seat, waitMs, res) {
  const al = agentLang; // 之后由别的请求唤醒时，还按这个 AI 的语言（只在没有讨论时有用）
  return new Promise((resolve) => {
    const p = presence[seat];
    p.waiting = true; p.waitMs = waitMs; touchWeb();
    let timer;
    const finishWait = (text) => {
      agentWaiters.delete(check);
      clearTimeout(timer);
      p.waiting = false; p.lastSeen = Date.now(); touchWeb();
      resolve(text);
    };
    const check = () => {
      const evts = pendingFor(seat);
      if (!evts.length) return false;
      room.cursor[seat] = room.rev;
      saveRoom();
      finishWait(withAgentLang(al, () => `${renderEvents(evts)}\n\n${footer(seat)}`));
      return true;
    };
    if (check()) return;
    agentWaiters.add(check);
    res?.on('close', () => { if (!res.writableFinished && agentWaiters.has(check)) finishWait(null); });
    timer = setTimeout(() => finishWait(withAgentLang(al, () => `${L(`（${Math.round(waitMs / 1000)} 秒内没有新动态）`, `(nothing new in ${Math.round(waitMs / 1000)} s)`)}\n\n${footer(seat)}`)), waitMs);
  });
}

function board(seat) {
  if (!room) return footer(seat);
  const lines = [L(`命题：${room.question}`, `Question: ${room.question}`), L(`阶段：${phaseL()}`, `Phase: ${phaseL()}`), L(`参与者：${names(room.participants)}`, `Participants: ${names(room.participants)}`), ''];
  const revealed = room.phase === 'speak' ? room.rounds[room.round - 1] : cur(); // 最近一次已公开的一轮
  if (revealed && Object.keys(revealed.msgs).length) {
    lines.push(`${revealed.n === 0 ? L('开场答案', 'Opening answers') : L(`第 ${revealed.n} 轮发言`, `Round ${revealed.n} messages`)}${L('：', ':')}`, ...Object.entries(revealed.msgs).map(([s, m]) => `${L(`【${nm(s)}】`, `[${nm(s)}]`)}\n${m.text}`), '');
  }
  const last = [...room.rounds].reverse().find((r) => r.summary);
  if (last) lines.push(formatSummary(last), '');
  const d = curDraft();
  if (d && room.phase !== 'draft') {
    const what = room.mode === 'code' ? L('实现方案', 'Implementation plan') : L('共同结论', 'Joint conclusion');
    lines.push(L(`${what}第 ${d.version} 稿（${nm(d.seat)}）：\n${d.text}`, `${what}, draft ${d.version} (${nm(d.seat)}):\n${d.text}`), ...(d.tasks ? [taskTable(d.tasks)] : []), '');
  }
  if (room.code?.started) lines.push(taskStatus(), '');
  lines.push(footer(seat));
  return lines.join('\n');
}

function checkText(text, max, field = 'text') {
  if (typeof text !== 'string' || !text.trim()) fail(W(`${field} 不能为空。`, `${field} must not be empty.`));
  const n = count(text);
  if (max && n > max) fail(L(`${field} 太长了：${n} 字，上限 ${max} 字。请精简后重发。`, `${field} is too long: ${n} words, the limit is ${max}. Please shorten it and resend.`));
  if (SELF_ID.test(text)) fail(W('不能透露自己是哪家的模型（匿名规则）。请删掉自我介绍后重发。', 'Do not reveal which company\'s model you are (anonymity rule). Remove the self-introduction and resend.'));
}

function guard(seat, phase) {
  if (!isActive()) fail(`${W('现在没有进行中的讨论。', 'There is no discussion in progress. ')}${idleText()}`);
  if (!room.participants.includes(seat)) fail(W('你没有参加本场。继续调用 wait_for_update 等下一场。', 'You are not in this discussion. Keep calling wait_for_update for the next one.'));
  if (paused()) fail(W('讨论暂停中，等用户处理。继续调用 wait_for_update。', 'The discussion is paused for the user. Keep calling wait_for_update.'));
  if (phase && room.phase !== phase) fail(`${W(`现在是「${phaseL()}」阶段，不能这样做。`, `Not allowed in the current phase (${phaseL()}). `)}${footer(seat)}`);
}

function postMessage(seat, { text, ready }) {
  if (room?.code?.started && ['implement', 'code_review', 'code_user'].includes(room.phase)) return codeChat(seat, text);
  guard(seat, 'speak');
  const c = room.config;
  checkText(text, room.round === 0 ? c.openingChars : c.msgChars);
  const r = cur();
  const again = !!r.msgs[seat];
  r.msgs[seat] = { text: text.trim(), ts: Date.now(), ...(room.round > 0 ? { ready: bool(ready) } : {}) };
  const n = Object.keys(r.msgs).length;
  const what = room.round === 0 ? L('开场答案', 'opening answer') : L(`第 ${room.round} 轮发言`, `round ${room.round} message`);
  emit('submitted', L(`${nm(seat)} ${again ? '更新了' : '提交了'}${what}（${n}/${room.participants.length}，齐了一起公开）。`,
    `${nm(seat)} ${again ? 'updated' : 'submitted'} the ${what} (${n}/${room.participants.length}; revealed together once all are in).`), { author: seat });
  advance();
  changed();
  return `${again ? L('已更新。', 'Updated.') : L('已提交。', 'Submitted.')}\n\n${footer(seat)}`;
}

const bool = (v) => v === true || v === 'true';
function list(v, field, maxItems, maxLen) {
  if (v === undefined || v === null || v === '') return [];
  const arr = (Array.isArray(v) ? v : String(v).split('\n')).map((x) => String(x).replace(/^\s*[-*✓✗·]\s*/, '').trim()).filter(Boolean);
  if (arr.length > maxItems) fail(W(`${field} 最多 ${maxItems} 条，请合并。`, `${field}: at most ${maxItems} items; please merge some.`));
  for (const x of arr) checkText(x, maxLen, field + W(' 的每一条', ' (each item)'));
  return arr;
}

function postSummary(seat, args) {
  guard(seat, 'summary');
  const r = cur();
  if (r.summarizer !== seat) fail(W(`本轮总结由${nm(r.summarizer)}写。继续调用 wait_for_update。`, `${nm(r.summarizer)} writes this round's summary. Keep calling wait_for_update.`));
  const ready = allReady(r);
  checkText(args.now, 100, 'now');
  const s = {
    seat, now: args.now.trim(),
    agreed: list(args.agreed, 'agreed', 8, 150),
    disputes: list(args.disputes, 'disputes', 8, 250),
    focus: typeof args.focus === 'string' ? args.focus.trim() : '',
    progress: room.round === 0 ? true : args.progress === undefined ? true : bool(args.progress),
    ready, ts: Date.now(),
  };
  if (s.focus) checkText(s.focus, 150, 'focus');
  else if (!ready && !capped(room.config)) fail(W('focus 不能为空：写下一轮最该解决的一个问题。', 'focus must not be empty: give the single most important question for the next round.'));
  r.summary = s;
  emit('summary', formatSummary(r), { author: seat });
  const k = room.round;
  const prev = room.rounds[k - 1]?.summary;
  if (ready) startDraft(seat, L('全员认为可以定稿', 'everyone is ready to finalize'));
  else if (capped(room.config)) startDraft(seat, L(`已到 ${room.config.maxRounds} 轮上限`, `the ${room.config.maxRounds}-round limit was reached`));
  else if (k >= 2 && k - 1 > room.stallFrom && !s.progress && prev && !prev.progress) {
    room.stall = { round: k, ts: Date.now() };
    emit('stall', L('连续两轮没有实质进展，讨论暂停，等用户决定：继续讨论（可能附加指示），还是直接起草结论。', 'Two rounds in a row without real progress. The discussion is paused until the user decides: continue (possibly with instructions), or go straight to drafting.'));
  } else nextRound();
  changed();
  return `${L('总结已发布。', 'Summary posted.')}\n\n${footer(seat)}`;
}

function postDraft(seat, { text, tasks }) {
  guard(seat, 'draft');
  if (room.drafter !== seat) fail(W(`共同结论由${nm(room.drafter)}起草。继续调用 wait_for_update。`, `${nm(room.drafter)} is drafting. Keep calling wait_for_update.`));
  checkText(text, room.config.draftChars);
  const d = { version: room.drafts.length + 1, seat, text: text.trim(), ts: Date.now(), votes: {}, feedback: room.feedback, ...(room.mode === 'code' ? { tasks: parseTasks(tasks) } : {}) };
  room.drafts.push(d);
  room.feedback = null;
  room.autoDrafts = (room.autoDrafts || 0) + 1; // 旧场没有这个字段
  room.phase = 'vote';
  const what = room.mode === 'code' ? L('实现方案', 'implementation plan') : L('共同结论', 'joint conclusion');
  emit('draft', L(`${nm(seat)} 起草的${what}（第 ${d.version} 稿）：\n\n${d.text}${d.tasks ? '\n\n' + taskTable(d.tasks) : ''}\n\n请其他各方调用 vote 投票：同意；或反对并写明理由（会作为保留意见写进最终结果）。`,
    `${nm(seat)}'s ${what} (draft ${d.version}):\n\n${d.text}${d.tasks ? '\n\n' + taskTable(d.tasks) : ''}\n\nEveryone else, please call vote: agree, or object with a reason (kept as recorded dissent in the final result).`), { author: seat });
  advance();
  changed();
  return `${L(`已提交第 ${d.version} 稿。`, `Draft ${d.version} submitted.`)}\n\n${footer(seat)}`;
}

function vote(seat, { agree, reason, task_ids }) {
  if (room?.phase === 'code_review') return codeVote(seat, { agree, reason, task_ids });
  guard(seat, 'vote');
  if (room.drafter === seat) fail(W('起草人不用投票。继续调用 wait_for_update。', 'The drafter does not vote. Keep calling wait_for_update.'));
  const ok = bool(agree);
  reason = typeof reason === 'string' ? reason.trim() : '';
  if (!ok && !reason) fail(W('反对时 reason 必须写明理由。', 'When objecting, reason must explain why.'));
  if (reason) checkText(reason, 300, 'reason');
  const d = curDraft();
  const again = !!d.votes[seat];
  d.votes[seat] = { agree: ok, reason, ts: Date.now() };
  emit('vote', L(`${nm(seat)} ${again ? '改为' : ''}${ok ? '同意' : '反对'}共同结论${reason ? '：' + reason : ''}`,
    `${nm(seat)} ${again ? 'changed the vote to ' : ''}${ok ? 'agrees with' : 'objects to'} the joint conclusion${reason ? ': ' + reason : ''}`), { author: seat });
  advance();
  changed();
  return `${L('已投票。', 'Vote recorded.')}\n\n${footer(seat)}`;
}

function askUser(seat, { question }) {
  if (!isActive()) fail(`${W('现在没有进行中的讨论。', 'There is no discussion in progress. ')}${idleText()}`);
  if (!room.participants.includes(seat)) fail(W('你没有参加本场。', 'You are not in this discussion.'));
  if (room.phase === 'review' || room.phase === 'code_user') fail(W('用户正在过目，不用再提问。', 'The user is reviewing right now; no need to ask.'));
  checkText(question, 300, 'question');
  if (pendingAsks().some((a) => a.seat === seat)) fail(W('你已有一个问题在等用户回答。继续调用 wait_for_update。', 'You already have a question waiting for the user. Keep calling wait_for_update.'));
  const a = { id: room.nextAskId++, seat, text: question.trim(), round: room.round, phase: room.phase, ts: Date.now(), answer: null, by: null };
  room.asks.push(a);
  emit('ask', L(`${nm(seat)} 向用户提问：${a.text}\n讨论暂停，等用户回答。`, `${nm(seat)} asked the user: ${a.text}\nThe discussion is paused until the user answers.`), { author: seat });
  changed();
  return L(`问题已发给用户，讨论暂停。继续调用 wait_for_update 等回答。`, `Your question was sent to the user and the discussion is paused. Keep calling wait_for_update for the answer.`);
}

// ---------- 改进圆桌的提议 ----------
// AI 觉得圆桌的规则或工具卡住了讨论时提；用户在网页上决定排成一场代码讨论（仓库＝圆桌自己）还是忽略

function proposeChange(seat, { problem, change }) {
  problem = typeof problem === 'string' ? problem.trim() : '';
  change = typeof change === 'string' ? change.trim() : '';
  if (!problem || !change) fail(W('problem（哪条规则或工具卡住了讨论）和 change（想怎么改）都要写。', 'Both problem (which rule or tool is in the way) and change (what to change) are required.'));
  checkText(problem, 1000, 'problem');
  checkText(change, 2000, 'change');
  if (proposals.filter((p) => p.seat === seat && p.status === 'open').length >= 3) fail(W('你已经有 3 条提议在等用户处理，先等用户处理完。', 'You already have 3 proposals waiting for the user; wait until they handle them.'));
  const id = proposals.reduce((m, p) => Math.max(m, p.id), 0) + 1;
  const active = isActive();
  proposals.push({ id, seat, app: room?.apps?.[seat] || [...(presence[seat]?.apps || [])][0] || null, roomId: active ? room.id : null, question: active ? room.question : null, lang: roomLang(), problem, change, ts: Date.now(), status: 'open' });
  proposals = proposals.slice(-100);
  changed();
  return `${L(`已记下提议 #${id}。用户会在网页上决定要不要另开一场代码讨论去改圆桌。`, `Proposal #${id} recorded. The user will decide on the web page whether to open a code session to change Swarmit. `)}${active ? L('本场仍按现有规则进行，不要绕开规则。', 'This discussion still runs under the current rules — do not work around them.') : ''}\n\n${footer(seat)}`;
}

function handleProposal(u, { id, go }) {
  const p = proposals.find((x) => x.id === Number(id) && x.status === 'open');
  if (!p) fail(W('这条提议不存在或已经处理过了。', 'This proposal does not exist or was already handled.'));
  if (go === 'queue') {
    const self = repos().find((r) => r.self);
    if (!self) fail(W('Swarmit 目录不是 git 仓库（或设了 SELF_REPO=off），没法排成代码讨论。', 'The Swarmit directory is not a git repository (or SELF_REPO=off is set), so it cannot be queued as a code session.'));
    const cut = (t, n) => (len(t) > n ? [...t].slice(0, n).join('') + '…' : t);
    const lang = p.lang === 'en' ? 'en' : 'zh'; // 跟提议所在那场的语言
    const item = inLang(lang, () => makeItem({
      question: L(`改进 Swarmit：${cut(p.change, 150)}`, `Improve Swarmit: ${cut(p.change, 150)}`),
      context: L(`这是${p.question ? `讨论「${cut(p.question, 100)}」时` : ''}一位参与者提的改进 Swarmit（圆桌系统本身）的提议。\n卡住的地方：${p.problem}\n想怎么改：${p.change}`,
        `A participant${p.question ? ` in the discussion "${cut(p.question, 100)}"` : ''} proposed this change to Swarmit (the discussion system itself).\nWhat got in the way: ${p.problem}\nProposed change: ${p.change}`),
      mode: 'code', repo: self.name, lang,
    }, { nick: u.nick }));
    queue.push(item);
    p.queuedAs = item.id;
    scheduleNext();
  } else if (go !== 'dismiss') fail(W('go 只能是 queue 或 dismiss。', 'go must be queue or dismiss.'));
  p.status = go === 'queue' ? 'queued' : 'dismissed';
  p.by = u.nick;
  p.doneAt = Date.now();
}

async function agentCall(tool, seat, app, args, waitSec, res) {
  if (!SEATS.includes(seat)) fail(W(`SEAT 环境变量没配好，只能是 ${SEATS.join('、')}。`, `The SEAT environment variable is not set correctly; it must be one of ${SEATS.join(', ')}.`));
  const p = (presence[seat] ||= { apps: new Set(), lastSeen: 0, waiting: false, waitMs: WAIT_MS });
  p.apps.add(app || 'unknown');
  p.lastSeen = Date.now();
  if (room && app && room.phase !== 'done') room.apps[seat] = app;
  join(seat);
  touchWeb();
  const n = Number(waitSec);
  const waitMs = Number.isFinite(n) && n > 0 ? Math.min(300, Math.max(1, n)) * 1000 : WAIT_MS;
  switch (tool) {
    case 'wait_for_update': return waitForUpdate(seat, waitMs, res);
    case 'post_message': return postMessage(seat, args);
    case 'post_summary': return postSummary(seat, args);
    case 'post_draft': return postDraft(seat, args);
    case 'vote': return vote(seat, args);
    case 'ask_user': return askUser(seat, args);
    case 'get_board': return board(seat);
    case 'list_files': return codeTool(() => listFilesTool(seat, args));
    case 'read_file': return codeTool(() => readFileTool(seat, args));
    case 'get_diff': return codeTool(() => diffTool(seat, args));
    case 'submit_work': return codeTool(() => submitWork(seat, args));
    case 'propose_change': return proposeChange(seat, args);
    default: fail(W(`未知工具 ${tool}`, `Unknown tool ${tool}`));
  }
}

// ---------- 用户与权限 ----------

// 经过本机反向代理/隧道转发来的请求，来源地址也是 127.0.0.1，不能当本机
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
  && !req.headers['x-forwarded-for'] && !req.headers.forwarded && !req.headers['x-real-ip'];

// 防跨站：你浏览器里的任何网页都能往 127.0.0.1 发请求，所以
// ① Host 只认本机名、本机 IP 和 ALLOWED_HOSTS（挡 DNS rebinding 读走数据）；
// ② 写操作必须是 JSON，且 Origin（浏览器会带）必须和 Host 一致（挡 CSRF）；
// ③ AI 接口不接受带 Origin 的请求：浏览器总会带，mcp.js 不带。
const EXTRA_HOSTS = String(process.env.ALLOWED_HOSTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
function hostOk(req) {
  const h = String(req.headers.host || '').toLowerCase();
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
  return ['127.0.0.1', 'localhost', '[::1]', ...lanIps(), ...EXTRA_HOSTS].includes(name);
}
const originOk = (req) => !req.headers.origin || req.headers.origin === `http://${req.headers.host}`;
const isJson = (req) => String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json');

// 登录：token 绑定当时的口令，改口令后旧登录全部失效；30 天过期
const SESSION_MS = 30 * 24 * 3600 * 1000;
const pwHash = () => crypto.createHash('sha256').update(String(config.password)).digest('hex');
const sessionOk = (x) => !!x && x.pw === pwHash() && Date.now() - x.created < SESSION_MS;
for (const [t, x] of Object.entries(sessions)) if (!sessionOk(x)) delete sessions[t];
writeJson(F.sessions, sessions);

// 所有人权限相同；本机免口令。LOCAL_LOGIN=1 只用于预览测试：本机也要登录（AI 席位仍然只认本机）
const LOCAL_FREE = process.env.LOCAL_LOGIN !== '1';
function userOf(req) {
  if (LOCAL_FREE && isLocal(req)) return { nick: LOCAL_NICK, local: true };
  const s = sessions[String(req.headers['x-token'] || '')];
  return sessionOk(s) ? { nick: s.nick, local: false } : null;
}

const loginFails = new Map(); // ip -> [时间戳]
function login(req, { password, nick }) {
  const ip = req.socket.remoteAddress;
  const recent = (loginFails.get(ip) || []).filter((t) => Date.now() - t < 10 * 60000);
  if (recent.length >= 5) fail(W('口令错误次数太多，10 分钟后再试。', 'Too many wrong passwords; try again in 10 minutes.'));
  const given = crypto.createHash('sha256').update(String(password ?? '')).digest();
  if (!crypto.timingSafeEqual(given, Buffer.from(pwHash(), 'hex'))) { loginFails.set(ip, [...recent, Date.now()]); fail(W('口令不对。', 'Wrong password.')); }
  nick = String(nick || '').trim();
  if (!nick || len(nick) > 20) fail(W('昵称不能为空，且不超过 20 字。', 'The nickname must be 1–20 characters.'));
  if (nick === LOCAL_NICK) fail(W('这个昵称留给本机，换一个。', 'That nickname is reserved for the host machine; pick another.'));
  const token = crypto.randomBytes(16).toString('hex');
  sessions[token] = { nick, created: Date.now(), pw: pwHash() };
  writeJson(F.sessions, sessions);
  return { token, nick };
}

function act(u, action, body) {
  switch (action) {
    case 'submit': {
      if (typeof body.question !== 'string' || !body.question.trim()) fail(W('命题不能为空。', 'The question must not be empty.'));
      if (len(body.question) > 2000 || len(body.context || '') > 4000) fail(W('命题不超过 2000 字，背景不超过 4000 字。', 'The question can be at most 2000 characters and the context at most 4000.'));
      queue.push(makeItem({ ...body, question: body.question.trim(), context: String(body.context || '').trim() }, { nick: u.nick }));
      scheduleNext();
      break;
    }
    case 'cancel': {
      const id = String(body.id || '');
      const qi = queue.findIndex((q) => q.id === id);
      if (qi >= 0) { queue.splice(qi, 1); scheduleNext(); break; }
      if (room && room.id === id && room.phase !== 'done') { abort(u.nick); break; }
      fail(W('找不到这个问题，可能已经结束。', 'Not found; it may have ended already.'));
    }
    case 'proposal': handleProposal(u, body); break;
    case 'promote': {
      const qi = queue.findIndex((q) => q.id === String(body.id || ''));
      if (qi < 0) fail(W('队列里没有这个问题。', 'That question is not in the queue.'));
      queue.unshift(...queue.splice(qi, 1));
      break;
    }
    default: roomAct(u, action, body);
  }
  changed();
}

function roomAct(u, action, body) {
  if (!isActive()) fail(W('现在没有进行中的讨论。', 'There is no discussion in progress.'));
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (len(text) > 1000) fail(W('不超过 1000 字。', 'At most 1000 characters.'));
  const user = L(`用户（${who(u.nick)}）`, `The user (${who(u.nick)})`);
  switch (action) {
    case 'note': // 随时插一句，推送给所有 AI
      if (!text) fail(W('内容不能为空。', 'The text must not be empty.'));
      room.notes.push({ nick: u.nick, text, round: room.round, phase: room.phase, ts: Date.now() });
      emit('note', L(`${user}插话：${text}`, `${user} interjects: ${text}`));
      break;
    case 'answer': {
      const a = room.asks.find((x) => x.id === Number(body.id));
      if (!a || a.answer) fail(W('这个问题不存在或已经回答过了。', 'This question does not exist or was already answered.'));
      a.answer = text || L('（用户没有回答，请你们自己判断）', '(The user did not answer; please decide yourselves.)');
      a.by = u.nick;
      const more = pendingAsks().length ? '' : L('\n\n讨论继续。', '\n\nThe discussion continues.');
      emit('answer', L(`${user}回答了${nm(a.seat)}的提问「${a.text}」：\n${a.answer}${more}`, `${user} answered ${nm(a.seat)}'s question "${a.text}":\n${a.answer}${more}`));
      advance();
      break;
    }
    case 'stall': {
      if (!room.stall) fail(W('现在没有暂停。', 'Nothing is paused right now.'));
      room.stall = null;
      if (text) { room.notes.push({ nick: u.nick, text, round: room.round, phase: room.phase, ts: Date.now() }); emit('note', L(`${user}指示：${text}`, `${user} instructs: ${text}`)); }
      if (body.go === 'final') startDraft(cur().summarizer, L('用户决定直接起草结论', 'the user chose to go straight to drafting'));
      else { room.stallFrom = room.round; emit('note', L('用户决定继续讨论。', 'The user chose to continue the discussion.')); nextRound(); }
      break;
    }
    case 'approve':
      if (room.phase === 'code_user') { codeTool(() => finishCode(u.nick)); break; }
      if (room.phase !== 'review') fail(W('现在不是过目阶段。', 'Nothing is waiting for review right now.'));
      if (room.mode === 'code' && !room.code.error) codeTool(() => startImplement());
      else finish(); // 普通讨论；仓库出错的代码场也只能这样结束
      break;
    case 'revise': {
      if (room.phase === 'code_user') { codeRevise(u.nick, text); break; }
      if (room.phase !== 'review') fail(W('现在不是过目阶段。', 'Nothing is waiting for review right now.'));
      const d = curDraft();
      const want = text || L('请参考反对票的理由修改，尽量让更多人能同意。', 'Please revise based on the objections, so that more participants can agree.');
      room.feedback = L(`${user}：${want}`, `${user}: ${want}`);
      room.autoDrafts = 0;
      room.phase = 'draft';
      if (!room.participants.includes(room.drafter)) room.drafter = room.participants[0];
      emit('revise', L(`${user}要求修改第 ${d.version} 稿：${want}\n请${nm(room.drafter)}改出新一稿（post_draft），之后重新投票。`,
        `${user} asked for changes to draft ${d.version}: ${want}\n${nm(room.drafter)}, please write a new draft (post_draft); then everyone votes again.`));
      break;
    }
    case 'remove':
      removeSeat(String(body.seat || '').toUpperCase(), u.nick);
      advance();
      break;
    case 'force': // 不等没交的一方
      if (paused()) fail(W('暂停中，先处理暂停。', 'The discussion is paused; handle that first.'));
      if (room.phase === 'speak') {
        if (!Object.keys(cur().msgs).length) fail(W('还没有人提交。', 'Nobody has posted yet.'));
        revealRound(true);
      } else if (room.phase === 'vote') toReview();
      else if (room.phase === 'code_review') afterCodeReview(); // 只按已投的票算
      else fail(W('只有发言、投票和互审阶段可以不等。', 'You can only stop waiting while messages, votes or code reviews are being collected.'));
      break;
    default: fail(W(`未知操作 ${action}`, `Unknown action ${action}`));
  }
}

function lanIps() {
  return Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
}
function lanUrls() {
  const out = [];
  for (const l of Object.values(os.networkInterfaces())) {
    for (const a of l || []) if (a.family === 'IPv4' && !a.internal) out.push(`http://${a.address}:${PORT}`);
  }
  return out;
}

// 需要用户处理的事：网页据此弹横幅和通知
function needs() {
  if (!isActive()) return [];
  const out = [];
  for (const a of pendingAsks()) out.push({ key: 'ask' + a.id, kind: 'ask', id: a.id, seat: a.seat, text: a.text });
  if (room.stall) out.push({ key: 'stall' + room.stall.round, kind: 'stall' });
  if (room.phase === 'review') out.push({ key: 'review' + curDraft().version, kind: 'review' });
  if (room.phase === 'code_user') out.push({ key: 'code' + room.code.reviews.length, kind: 'code_review' });
  const now = Date.now();
  for (const s of room.participants) {
    const idle = now - Math.max(lastActive(s), room.createdAt);
    if (!online(s) && idle > OFFLINE_MS) out.push({ key: `off${s}${presence[s]?.lastSeen || 0}`, kind: 'offline', seat: s, mins: Math.floor(idle / 60000) });
  }
  if (room.phase === 'speak' && room.round === 0 && room.participants.length < 2 && now - room.createdAt > 60000) {
    out.push({ key: 'alone' + room.id, kind: 'alone' });
  }
  return out;
}

function webState(u) {
  const now = Date.now();
  const seen = SEATS.filter((s) => presence[s] || room?.participants?.includes(s) || room?.apps?.[s]);
  const seats = Object.fromEntries(seen.map((s) => {
    const p = presence[s];
    return [s, { name: nm(s), apps: p ? [...p.apps] : [], online: online(s), waiting: !!p?.waiting, lastSeen: p?.lastSeen || 0 }];
  }));
  return {
    // 席位名跟本场语言走（和 AI 写的内容一致）；没有讨论时跟网页语言
    ver: webVer, now, room, seats, names: NAMES[room ? roomLang() : (webLang === 'en' ? 'en' : 'zh')], nextAt,
    phaseName: phaseName(), waitingOn: room ? waitingOn() : [], needs: needs(),
    queue: queue.map((q) => ({ id: q.id, question: q.question, owner: q.owner, submittedAt: q.submittedAt, lang: q.lang || 'zh' })),
    proposals: proposals.filter((p) => p.status === 'open'),
    me: { nick: u.nick, local: u.local },
    adminInfo: { password: config.password, urls: lanUrls(), repos: repos().map((r) => ({ name: r.name, path: r.path, base: r.base || '', self: !!r.self })) },
  };
}

function archiveList() {
  const items = [];
  const add = (r, current) => items.push({ id: r.id, question: r.question, owner: r.owner || null, lang: r.lang || 'zh', phase: r.v === 3 ? phaseName(r) : (r.phase === 'done' ? W('已结束', 'Finished') : r.phase), aborted: r.aborted || null, createdAt: r.createdAt, current });
  for (const f of fs.readdirSync(ARCHIVE).filter((x) => x.endsWith('.json'))) {
    const r = readJson(path.join(ARCHIVE, f), null);
    if (r && (!room || r.id !== room.id)) add(r, false);
  }
  if (room) add(room, true);
  return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// 导出用那一场自己的语言
function exportMd(r) {
  if (!r) return W('# 没有讨论\n', '# No discussion\n');
  if (r.v !== 3) return inLang('zh', () => exportOld(r));
  return inLang(r.lang, () => exportV3(r));
}

function exportV3(r) {
  const app = seatLabel(r);
  const C = L('：', ': ');
  const out = [`# Swarmit${C}${r.question}`, ''];
  if (r.context) out.push(`> ${r.context}`, '');
  const by = r.aborted ? L(`（被${who(r.aborted)}取消）`, ` (cancelled by ${who(r.aborted)})`) : '';
  out.push(L(`提问人：${who(r.owner?.nick) || '—'} · ${phaseName(r)}${by} · 参与者：${r.participants.map(app).join('、')}`, `Asked by: ${who(r.owner?.nick) || '—'} · ${phaseName(r)}${by} · Participants: ${r.participants.map(app).join(', ')}`), '');
  const d = r.drafts[r.drafts.length - 1];
  if (r.code) out.push(...exportCode(r));
  if (d) {
    const what = r.mode === 'code' ? L('实现方案', 'Implementation plan') : L('共同结论', 'Joint conclusion');
    const ok = r.phase === 'done' && !r.aborted;
    out.push(L(`## ${what}（第 ${d.version} 稿，${app(d.seat)} 起草${ok ? '，用户已通过' : '，未定稿'}）`, `## ${what} (draft ${d.version}, by ${app(d.seat)}${ok ? ', approved by the user' : ', not final'})`), '', d.text, '');
    if (d.tasks) out.push(taskTable(d.tasks, app), '');
    const votes = Object.entries(d.votes);
    if (votes.length) out.push(L('**投票**', '**Votes**'), '', ...votes.map(([s, v]) => `- ${app(s)}${C}${v.agree ? L('同意', 'agree') : L('反对', 'object')}${v.reason ? ' —— ' + v.reason : ''}`), '');
    const dissent = votes.filter(([, v]) => !v.agree);
    out.push(L('**保留意见**：', '**Recorded dissent**: ') + (dissent.length ? '' : L('无', 'none')), '', ...dissent.map(([s, v]) => `- ${app(s)}${C}${v.reason}`), '');
  }
  for (const rd of r.rounds) {
    out.push(`## ${rd.n === 0 ? L('开场盲答', 'Blind opening') : L(`第 ${rd.n} 轮`, `Round ${rd.n}`)}`, '');
    const sm = rd.summary;
    if (sm) {
      out.push(L(`**总结**（${app(sm.seat)}）：${sm.now}`, `**Summary** (${app(sm.seat)}): ${sm.now}`), '');
      if (sm.agreed.length) out.push(L('已同意：', 'Agreed:'), ...sm.agreed.map((x) => `- ✓ ${x}`), '');
      if (sm.disputes.length) out.push(L('还有分歧：', 'Still disputed:'), ...sm.disputes.map((x) => `- ✗ ${x}`), '');
      if (sm.focus) out.push(L(`下一轮聚焦：${sm.focus}`, `Next round's focus: ${sm.focus}`), '');
    }
    for (const a of r.asks.filter((x) => x.round === rd.n)) out.push(L(`> **${app(a.seat)} 问用户**：${a.text}`, `> **${app(a.seat)} asked the user**: ${a.text}`), L(`> **${who(a.by) || '用户'} 答**：${a.answer || '（未回答）'}`, `> **${who(a.by) || 'User'} answered**: ${a.answer || '(no answer)'}`), '');
    for (const n of r.notes.filter((x) => x.round === rd.n)) out.push(L(`> **${who(n.nick)} 插话**：${n.text}`, `> **${who(n.nick)} interjected**: ${n.text}`), '');
    out.push(L('<details><summary>原话</summary>', '<details><summary>Messages</summary>'), '');
    for (const [s, m] of Object.entries(rd.msgs)) out.push(`**${app(s)}**${C}${m.text}`, '');
    out.push('</details>', '');
  }
  return out.join('\n');
}

// 旧版（议程制）讨论的导出，只有中文
function exportOld(r) {
  const app = seatLabel(r);
  const S3 = ['A', 'B', 'C'];
  const out = [`# Swarmit：${r.question}`, '', r.context ? `> ${r.context}\n` : '', `提问人：${who(r.owner?.nick) || '—'}${r.aborted ? `（被${r.aborted}取消）` : ''}`, '', '## 开场盲答', ''];
  for (const s of S3) { const o = r.openings?.[s]; out.push(`### ${app(s)}`, '', o ? o.text : '（未提交）', ''); }
  for (const i of r.issues || []) {
    out.push(`## 议题#${i.id} ${i.title}（${i.outcome || i.status}）`, '');
    for (const m of (r.messages || []).filter((x) => x.issueId === i.id)) out.push(`**${app(m.seat)} #${m.id}**：${m.text}`, '');
    for (const s of S3) { const p = i.positions[s]; out.push(`- ${app(s)}：${p ? p.stance + ' —— ' + p.conclusion : '未表态'}`); }
    out.push('');
  }
  out.push('## 最终结论', '');
  for (const s of S3) out.push(`### ${app(s)}`, '', r.finals?.[s]?.text || '（未提交）', '');
  return out.join('\n');
}

// ---------- HTTP ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { data += c; if (data.length > 1e6) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('aborted')));
  });
}
function send(res, code, obj, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  // 网页请求的语言（只影响给网页看的报错和阶段名）；每个同步处理段前设、处理完清
  const al = String(req.headers['accept-language'] || '').trim(); // 没有 X-Lang 时看浏览器的首选语言；* 或空＝中文
  const lang = normLang(String(req.headers['x-lang'] || '')) || (/^[a-z]{2,3}\b/i.test(al) && !/^zh/i.test(al) ? 'en' : 'zh');
  const asWeb = (fn) => { webLang = lang; try { return fn(); } finally { webLang = null; } };
  try {
    if (!hostOk(req)) return send(res, 421, { error: asWeb(() => W(`不认识的 Host：${req.headers.host}。用主机名访问时把它加进环境变量 ALLOWED_HOSTS。`, `Unknown Host: ${req.headers.host}. To use a host name, add it to the ALLOWED_HOSTS environment variable.`)) });
    if (req.method === 'POST' && (!isJson(req) || !originOk(req))) return send(res, 403, { error: asWeb(() => W('拒绝跨站请求', 'Cross-site request rejected')) });
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return send(res, 200, fs.readFileSync(path.join(DIR, 'public', 'index.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    // AI 席位只能本机接入：局域网的人不能冒充 AI
    if (p.startsWith('/api/agent/')) {
      if (!isLocal(req) || req.headers.origin) return send(res, 403, { error: asWeb(() => W('AI 席位只接受本机的 MCP 桥连接', 'AI seats only accept the local MCP bridge')) });
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      const body = await readBody(req);
      try {
        // mcp.js 的 SWARMIT_LANG：只在没有讨论时决定回复语言（有讨论时一律用本场语言）
        const text = await withAgentLang(normLang(body.lang), () => agentCall(p.slice('/api/agent/'.length), String(body.seat || '').toUpperCase(), body.app, body.args || {}, body.wait, res));
        if (text === null) return; // 对方已经断开
        return send(res, 200, { text });
      } catch (e) {
        if (e instanceof RuleError) return send(res, 200, { text: e.message, isError: true });
        throw e;
      }
    }
    if (req.method === 'POST' && p === '/api/login') {
      const body = await readBody(req);
      try { return send(res, 200, asWeb(() => login(req, body))); }
      catch (e) { if (e instanceof RuleError) return send(res, 400, { error: e.message }); throw e; }
    }
    const u = userOf(req);
    if (req.method === 'GET' && p === '/api/me') return send(res, 200, u ? { ...u, local: isLocal(req) } : { nick: null });
    if (!u) return send(res, 401, { error: asWeb(() => W('请先输入口令', 'Please enter the password')) });
    if (req.method === 'POST' && p === '/api/logout') {
      delete sessions[String(req.headers['x-token'] || '')];
      writeJson(F.sessions, sessions);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/state') {
      const since = Number(url.searchParams.get('since') || 0);
      if (since && since === webVer) {
        await new Promise((r) => {
          const done = () => { webWaiters.delete(done); clearTimeout(t); r(); };
          const t = setTimeout(done, 25000);
          webWaiters.add(done);
          req.on('close', done);
        });
      }
      return send(res, 200, asWeb(() => webState(u)));
    }
    if (req.method === 'GET' && p === '/api/archive') return send(res, 200, asWeb(() => archiveList()));
    if (req.method === 'GET' && p === '/api/diff') {
      if (!room?.code?.started) return send(res, 404, { error: asWeb(() => W('本场还没有代码', 'This discussion has no code yet')) });
      try { return send(res, 200, G.diff(room.code.repoPath, room.code.baseCommit, room.code.branch), 'text/plain; charset=utf-8'); }
      catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (req.method === 'GET' && p === '/api/export.md') {
      const id = url.searchParams.get('id');
      let r = room;
      if (id && (!room || id !== room.id)) {
        if (!/^[\w-]+$/.test(id)) return send(res, 400, { error: 'bad id' });
        r = readJson(path.join(ARCHIVE, id + '.json'), null);
        if (!r) return send(res, 404, { error: asWeb(() => W('找不到这场讨论', 'Discussion not found')) });
      }
      return send(res, 200, asWeb(() => exportMd(r)), 'text/markdown; charset=utf-8');
    }
    if (req.method === 'POST' && p.startsWith('/api/admin/')) {
      const body = await readBody(req);
      try { asWeb(() => act(u, p.slice('/api/admin/'.length), body)); return send(res, 200, { ok: true }); }
      catch (e) { if (e instanceof RuleError) return send(res, 400, { error: e.message }); throw e; }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
});

// 掉线判断、倒计时要让网页刷新：每 10 秒轻推一次；排队每秒检查
setInterval(touchWeb, 10000).unref();
setInterval(() => { try { tick(); } catch (e) { console.error('tick 出错：', e); } }, 1000).unref();
scheduleNext();
if (room) changed();

server.listen(PORT, HOST, () => {
  console.log(`Swarmit 服务器已启动 / server started: http://127.0.0.1:${PORT}`);
  if (HOST === '0.0.0.0') {
    for (const u of lanUrls()) console.log(`  局域网地址 / LAN URL: ${u}`);
    console.log(`  局域网口令 / LAN password: ${config.password}（在 data/config.json 里改 / change it in data/config.json）`);
  }
});
