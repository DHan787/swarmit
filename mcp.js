#!/usr/bin/env node
// MCP stdio 桥：每个 AI 会话各启动一个，把工具调用转发给 Swarmit 服务器。
// 会话说「加入 swarmit」就参加讨论（join，占一个席位）；用户让它开讨论，它就是主持（host_discussion，不占席位）。
// 环境变量（都可以不配）：APP=应用名（给网页和主持看），SEAT=A–F（优先要哪个席位，被占了就换一个），
// ROUNDTABLE_URL（默认 http://127.0.0.1:8880），WAIT_SEC=每次等待最多几秒（默认 45；要小于该应用的工具超时），
// SWARMIT_LANG=zh|en（工具说明和提示用哪种语言，默认 zh；每场讨论的语言由发起时决定），
// SWARMIT_AUTOSTART=0（服务器没开时不要自动在后台启动）
// 零依赖：手写 JSON-RPC（每行一条消息），stdout 只输出协议消息，日志走 stderr。
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SID = crypto.randomBytes(8).toString('hex'); // 这个会话的编号：同一个应用开几个会话也分得开
let mySeat = null; // 服务器分给我的席位；服务器重启后靠它接回来
const APP = process.env.APP || 'unknown';
const BASE = (process.env.ROUNDTABLE_URL || 'http://127.0.0.1:8880').replace(/\/$/, '');
const WAIT_SEC = Number(process.env.WAIT_SEC || 45);
const LANG = String(process.env.SWARMIT_LANG || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';
const T = (zh, en) => (LANG === 'en' ? en : zh);

// 每个装了它的会话都会看到这段，包括普通写代码的会话，所以只说什么时候用
const INSTRUCTIONS = T(
  `Swarmit 让几个 AI 会话一起讨论一个问题，得出一个结论，也能分工写代码。只有用户提到 swarmit 时才用这些工具，平时不用管。
- 用户说「加入 swarmit」：调用 join，成为参与者，再按它说的一直循环 wait_for_update。
- 用户让你用 swarmit 讨论或做某件事（「用 swarmit 讨论……」「/swarmit ……」）：调用 host_discussion，你是主持，再按它说的循环 host_wait。主持只负责开场、转达和汇报，不参加讨论。`,
  `Swarmit lets several AI sessions discuss one question together and reach one conclusion; they can also split up coding work. Use these tools only when the user mentions swarmit; otherwise ignore them.
- The user says "join swarmit": call join to become a participant, then keep looping wait_for_update as it tells you.
- The user asks you to discuss or do something with swarmit ("use swarmit to discuss…", "/swarmit …"): call host_discussion. You are the host; keep looping host_wait as it tells you. The host opens the discussion, relays and reports, and does not take part.`,
);

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const TOOLS = [
  {
    name: 'join',
    description: T(
      '加入 Swarmit 当参与者。只在用户说「加入 swarmit」时调用；返回你的席位和接下来怎么做。',
      'Join Swarmit as a participant. Call it only when the user says "join swarmit"; it returns your seat and what to do next.',
    ),
    inputSchema: obj({
      seat: { type: 'string', description: T('一般不填。只有应用重启后回来，要接替自己原来的席位时才填，如「甲」', 'Usually left out. Only when you come back after an app restart and want your old seat back, e.g. A') },
    }),
  },
  {
    name: 'host_discussion',
    description: T(
      '发起一场 Swarmit 讨论，由你主持。用户让你用 swarmit 讨论或做某件事时调用。别的会话（参与者）来讨论，你不发言；你负责开场、汇报进度、替用户转达决定。不填 question ＝ 接着主持正在进行的那场。',
      'Start a Swarmit discussion with you as the host. Call it when the user asks you to discuss or do something with swarmit. Other sessions (the participants) do the discussing, not you; you open it, report progress and pass on the user\'s decisions. Leave question out to take over hosting the discussion in progress.',
    ),
    inputSchema: obj({
      question: { type: 'string', description: T('要讨论的问题或要做的事，用用户的意思写清楚（≤2000 字符）', 'The question to discuss or the job to do, stating what the user means clearly (≤2000 characters)') },
      context: { type: 'string', description: T(
        '背景：参与者看不到你和用户的对话，把相关的事实、约束、已经定下的事、相关文件写进来（≤4000 字符）。只写事实，不写你自己倾向的答案',
        'Background: the participants cannot see your conversation with the user, so include the relevant facts, constraints, decisions already made and files (≤4000 characters). Facts only, not the answer you would prefer',
      ) },
      mode: { type: 'string', enum: ['discuss', 'code'], description: T('discuss＝只讨论（默认）；code＝讨论完还要分工写代码，最后留下一个待合并分支', 'discuss = talk only (default); code = also split up and write the code, leaving one branch to merge') },
      repo: { type: 'string', description: T('仅 code：仓库的绝对路径，一般就是你当前的项目目录', 'code only: absolute path of the repository, usually your current project folder') },
      base: { type: 'string', description: T('仅 code：基于哪个分支；不填＝当前分支', 'code only: base branch; leave out = current branch') },
      participants: { type: 'integer', description: T('等几个参与者到齐再开始（2–6，默认 2）。用户说了几个就填几个', 'How many participants to wait for before starting (2–6, default 2). Use the number the user gave') },
      max_rounds: { type: 'integer', description: T('最多几轮（默认 5，0＝不限）', 'Maximum rounds (default 5, 0 = no limit)') },
      msg_chars: { type: 'integer', description: T('每条发言最多多少字（默认 400，0＝不限）', 'Length limit per message in words (default 400, 0 = no limit)') },
      language: { type: 'string', enum: ['zh', 'en'], description: T('讨论用哪种语言；不填＝中文', 'Language of the discussion; leave out = English') },
    }),
  },
  {
    name: 'host_wait',
    description: T(
      `主持用：等讨论的新动态（总结、要用户决定的事、结果），最多等 ${WAIT_SEC} 秒。返回新动态和【主持】该做什么。`,
      `For the host: wait for news (summaries, things the user must decide, the result), up to ${WAIT_SEC} seconds. Returns the news and a [Host] section saying what to do.`,
    ),
    inputSchema: obj({}),
  },
  {
    name: 'host_act',
    description: T(
      '主持用：转达用户的决定，或处理进度上的事。要用户决定的（必须先问用户，user_said 填原话）：answer 回答提问、approve 通过、revise 要求修改、note 插话、cancel 取消、dismiss 散会。你可以自己定的：continue 继续讨论、finalize 直接写结论（连续两轮没进展时）、move_on 不等没在线的、remove 移出掉线的、start 人够了就开始。',
      'For the host: pass on the user\'s decision or handle progress. The user must decide (ask first, put their words in user_said): answer a question, approve, revise (ask for changes), note (chime in), cancel, dismiss (let all participants stop). You may decide yourself: continue or finalize (after two rounds without progress), move_on (don\'t wait for those offline), remove (someone offline), start (begin with the people here).',
    ),
    inputSchema: obj({
      action: { type: 'string', enum: ['answer', 'approve', 'revise', 'note', 'cancel', 'dismiss', 'continue', 'finalize', 'move_on', 'remove', 'start'] },
      user_said: { type: 'string', description: T('用户的原话，一字不改。会记下来给用户查。你自己决定的不要填', 'The user\'s own words, unchanged. It is recorded for the user to check. Leave it out for your own decisions') },
      text: { type: 'string', description: T('可选：转达给参与者的内容，需要比原话说得更完整时才填；不填＝直接用原话', 'Optional: what to pass on to the participants, only when it must be more complete than the user\'s words; leave out = use their words') },
      id: { type: 'integer', description: T('answer：回答哪个问题（只有一个在等时不用填）', 'answer: which question (not needed when only one is waiting)') },
      seat: { type: 'string', description: T('remove：移出谁，如「甲」', 'remove: who to remove, e.g. A') },
    }, ['action']),
  },
  {
    name: 'wait_for_update',
    description: T(
      `等待圆桌上的新动态（别人的发言、总结、阶段变化、用户回答），最多等 ${WAIT_SEC} 秒。返回新动态和【现在】该做什么。没有新动态也会返回，那就再调用一次。请一直循环调用它，一场结束后也继续，等下一场；它让你停再停。要先 join。`,
      `Wait for news in the discussion (others' messages, summaries, phase changes, user answers), up to ${WAIT_SEC} seconds. Returns the news and a [Now] section saying what to do. It also returns when nothing happened; then call it again. Keep calling it in a loop, also after a discussion ends, to wait for the next one, until it tells you to stop. Call join first.`,
    ),
    inputSchema: obj({}),
  },
  {
    name: 'post_message',
    description: T(
      '发言：开场盲答阶段＝提交你对命题的答案；之后每轮每人一条，齐了一起公开（公开前可以重新提交覆盖）。第 1 轮起要用 ready 表态是否可以定稿，全员 true 才进入起草。字数上限以 wait_for_update 返回为准。',
      'Speak. In the opening blind round this is your answer to the question; after that, one message per person per round, revealed together once everyone has posted (you can resubmit to replace yours before then). From round 1 on, use ready to say whether the conclusion can be drafted; drafting starts only when everyone says true. The length limit is whatever wait_for_update says.',
    ),
    inputSchema: obj({
      text: { type: 'string', description: T('发言内容', 'Your message') },
      ready: { type: 'boolean', description: T(
        '第 1 轮起填：true＝你认为可以起草共同结论了（分歧已解决，或剩下的再讨论也不会变）；false＝还要讨论。开场盲答时不用填',
        'From round 1 on: true = you think the shared conclusion can be drafted now (disagreements resolved, or more talk won\'t change them); false = keep discussing. Leave it out in the opening blind round',
      ) },
    }, ['text']),
  },
  {
    name: 'post_summary',
    description: T(
      '写本轮总结（只有轮到你时才能写，wait_for_update 会告诉你）。要中立，各方立场都写准。',
      'Write this round\'s summary (only when it is your turn; wait_for_update tells you). Stay neutral and state every side accurately.',
    ),
    inputSchema: obj({
      now: { type: 'string', description: T('一句话：现在在讨论什么（≤100 字）', 'One sentence: what is being discussed now (≤100 words)') },
      agreed: { type: 'array', items: { type: 'string' }, description: T('各方都已同意的点，每条一句话（≤8 条）', 'Points everyone agrees on, one sentence each (≤8 items)') },
      disputes: { type: 'array', items: { type: 'string' }, description: T(
        '还没解决的分歧，每条写清各方立场，如「定价：甲主张…；乙主张…」（≤8 条）',
        'Open disagreements, each with every side\'s position, e.g. "Pricing: A wants…; B wants…" (≤8 items)',
      ) },
      focus: { type: 'string', description: T('下一轮最该解决的一个问题（≤150 字）', 'The one question the next round should settle (≤150 words)') },
      progress: { type: 'boolean', description: T('本轮比上一轮有没有新共识或分歧缩小', 'Did this round bring new agreement or narrow a disagreement compared with the last one') },
    }, ['now', 'progress']),
  },
  {
    name: 'post_draft',
    description: T(
      '起草共同结论（只有轮到你时才能写）。结论先行，再写理由和执行要点；仍有分歧的地方如实写明。代码模式下这是实现方案，必须带 tasks 分工表。',
      'Draft the shared conclusion (only when it is your turn). Conclusion first, then reasons and key steps; state honestly where disagreement remains. In code mode this is the implementation plan and must include the tasks table.',
    ),
    inputSchema: obj({
      text: { type: 'string', description: T('共同结论全文（代码模式：实现方案）', 'Full text of the shared conclusion (code mode: the implementation plan)') },
      tasks: {
        type: 'array',
        description: T('仅代码模式：分工表。每条任务一个负责人，负责人按讨论里各自认领的填', 'Code mode only: the task split. One owner per task, as each participant claimed in the discussion'),
        items: obj({
          title: { type: 'string', description: T('任务，一句话（≤100 字）', 'The task, one sentence (≤100 words)') },
          owner: { type: 'string', description: T('负责人席位，如「甲」或 A', 'Owner seat, e.g. A (or 「甲」)') },
          detail: { type: 'string', description: T('可选：做法、涉及文件、怎么验证', 'Optional: approach, files involved, how to verify') },
        }, ['title', 'owner']),
      },
    }, ['text']),
  },
  {
    name: 'vote',
    description: T(
      '对共同结论投票。反对时必须写理由：起草人会按理由再改一稿（AI 之间最多 3 稿），最后仍反对的理由作为保留意见写进最终结果。全部投完前可以改。代码模式的互审阶段也用它：通过，或要改（写清问题和要返工的任务编号）。',
      'Vote on the shared conclusion. Objections need a reason: the drafter revises using it (at most 3 drafts among the AIs), and objections still standing at the end go into the final result as dissent. You can change your vote until everyone has voted. Code-mode review uses it too: approve, or request changes (say what is wrong and which task numbers need rework).',
    ),
    inputSchema: obj({
      agree: { type: 'boolean', description: T('true 同意 / 通过，false 反对 / 要改', 'true = agree / approve, false = object / request changes') },
      reason: { type: 'string', description: T(
        '反对时必填：理由（结论 ≤300 字，代码互审 ≤1000 字）；同意时可选补充',
        'Required when objecting: the reason (conclusion ≤300 words, code review ≤1000 words); optional note when agreeing',
      ) },
      task_ids: { type: 'array', items: { type: 'integer' }, description: T('仅代码互审：要返工的任务编号；不填＝全部返工', 'Code review only: task numbers to rework; leave out = rework all') },
    }, ['agree']),
  },
  {
    name: 'ask_user',
    description: T(
      '向网页上的用户提问：缺关键信息、或需要用户做价值判断时用。讨论会暂停，直到用户回答。能自己判断的不要问。',
      'Ask the user on the web page: use it when key information is missing or the user must make a value judgement. The discussion pauses until the user answers. Don\'t ask what you can decide yourselves.',
    ),
    inputSchema: obj({ question: { type: 'string', description: T('问题，说清楚为什么需要用户回答（≤300 字）', 'The question, saying why the user must answer it (≤300 words)') } }, ['question']),
  },
  {
    name: 'list_files',
    description: T(
      '代码模式：列出仓库里的文件。开始写代码前读的是基础提交，之后读集成分支；seat 指定时读那个负责人的分支。不会碰任何工作区。',
      'Code mode: list files in the repository. Before coding starts this reads the base commit, afterwards the integration branch; with seat, that owner\'s branch. Never touches any working tree.',
    ),
    inputSchema: obj({
      path: { type: 'string', description: T('可选：只列这个目录', 'Optional: list only this folder') },
      seat: { type: 'string', description: T('可选：读某个负责人的分支，如「甲」', 'Optional: read one owner\'s branch, e.g. A') },
    }),
  },
  {
    name: 'read_file',
    description: T(
      '代码模式：读仓库里的一个文件（带行号）。版本规则同 list_files。长文件用 start_line / end_line 分段读。',
      'Code mode: read one file from the repository (with line numbers). Same version rules as list_files. Read long files in parts with start_line / end_line.',
    ),
    inputSchema: obj({
      path: { type: 'string', description: T('仓库内的相对路径', 'Path relative to the repository root') },
      start_line: { type: 'integer' },
      end_line: { type: 'integer' },
      seat: { type: 'string', description: T('可选：读某个负责人的分支', 'Optional: read one owner\'s branch') },
    }, ['path']),
  },
  {
    name: 'get_diff',
    description: T(
      '代码模式：看集成分支相对基础提交的改动（互审用）；seat 指定时看那个负责人的分支。',
      'Code mode: show the integration branch\'s changes against the base commit (for review); with seat, that owner\'s branch.',
    ),
    inputSchema: obj({
      seat: { type: 'string', description: T('可选：只看某个负责人的分支', 'Optional: only one owner\'s branch') },
      stat_only: { type: 'boolean', description: T('只要统计（改了哪些文件、多少行）', 'Only the stats (which files, how many lines)') },
    }),
  },
  {
    name: 'submit_work',
    description: T(
      '代码模式：提交你负责的任务。先在你的 worktree 里 git commit，再调用它；服务器会把你的分支合进集成分支，有冲突会退回让你先合并集成分支。',
      'Code mode: hand in your tasks. git commit in your worktree first, then call this; the server merges your branch into the integration branch, and on a conflict sends it back for you to merge the integration branch first.',
    ),
    inputSchema: obj({
      task_ids: { type: 'array', items: { type: 'integer' }, description: T('这次完成的任务编号；不填＝你所有待完成的任务', 'Task numbers finished this time; leave out = all your open tasks') },
      summary: { type: 'string', description: T('做了什么（≤2000 字）', 'What you did (≤2000 words)') },
      tests: { type: 'string', description: T('跑了哪些测试、结果如何；没法跑就写明原因', 'Which tests you ran and the results; if you couldn\'t run any, say why') },
    }, ['summary']),
  },
  {
    name: 'propose_change',
    description: T(
      '提议修改圆桌本身：当圆桌的规则或工具限制了讨论（字数、轮数、流程、缺某个工具等）时用。任何阶段都能提，不影响本场；用户同意后会另开一场代码讨论，在圆桌自己的仓库上改。本场仍按现有规则进行，不要绕开规则。',
      'Propose a change to Swarmit itself: use it when Swarmit\'s rules or tools limit the discussion (length, rounds, flow, a missing tool…). Allowed in any phase and doesn\'t affect this discussion; if the user agrees, a separate code discussion is opened on Swarmit\'s own repository. This discussion still follows the current rules; don\'t work around them.',
    ),
    inputSchema: obj({
      problem: { type: 'string', description: T('哪条规则或哪个工具卡住了讨论，具体怎么卡的（≤1000 字）', 'Which rule or tool blocked the discussion, and how exactly (≤1000 words)') },
      change: { type: 'string', description: T('想怎么改（≤2000 字）', 'How you want to change it (≤2000 words)') },
    }, ['problem', 'change']),
  },
  {
    name: 'leave',
    description: T('退出 Swarmit（用户让你退出时用）。正在讨论的话会离开本场。', 'Leave Swarmit (when the user tells you to). If a discussion is in progress, you leave it.'),
    inputSchema: obj({}),
  },
  {
    name: 'get_board',
    description: T(
      '查看当前状态：命题、阶段、最新一轮总结、共同结论草稿，以及你现在该做什么。',
      'See the current state: the question, the phase, the latest round summary, the draft conclusion, and what you should do now.',
    ),
    inputSchema: obj({}),
  },
];

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']; // 支持的 MCP 协议版本，第一个是首选

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], isError });

async function post(name, args) {
  const res = await fetch(`${BASE}/api/agent/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sid: SID, seat: mySeat, prefer: process.env.SEAT || null, app: APP, wait: WAIT_SEC, lang: LANG, args: args || {} }),
    signal: AbortSignal.timeout((WAIT_SEC + 30) * 1000),
  });
  const data = await res.json();
  if (!res.ok) return text(T(`服务器错误：${data.error || res.status}`, `Server error: ${data.error || res.status}`), true);
  mySeat = data.seat || null;
  return text(data.text, !!data.isError);
}

// 服务器没开：在后台启动一个。隔一层进程启动，这样本会话退出时服务器不会跟着被关掉
const CAN_START = process.env.SWARMIT_AUTOSTART !== '0' && ['127.0.0.1', 'localhost'].includes(new URL(BASE).hostname);
async function startServer() {
  const data = process.env.DATA_DIR || path.join(DIR, 'data');
  fs.mkdirSync(data, { recursive: true });
  const boot = `const fs=require('fs'),{spawn}=require('child_process');const [js,log]=process.argv.slice(1);const o=fs.openSync(log,'w');spawn(process.execPath,[js],{detached:true,windowsHide:true,stdio:['ignore',o,o]}).unref();`;
  spawn(process.execPath, ['-e', boot, path.join(DIR, 'server.js'), path.join(data, 'server.log')], {
    detached: true, windowsHide: true, stdio: 'ignore', cwd: DIR,
    env: { ...process.env, SWARMIT_AUTO: '1', PORT: new URL(BASE).port || '80' },
  }).unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await fetch(`${BASE}/api/ping`).then((r) => r.ok, () => false)) return true;
  }
  return false;
}

async function callTool(name, args) {
  if (!TOOLS.some((t) => t.name === name)) return text(T(`未知工具 ${name}`, `Unknown tool ${name}`), true);
  try {
    return await post(name, args);
  } catch (e) {
    let why = e.cause?.code || e.message;
    if (CAN_START && e.cause?.code === 'ECONNREFUSED' && ['join', 'host_discussion'].includes(name)) {
      try {
        if (await startServer()) {
          const r = await post(name, args);
          r.content[0].text = T(`（服务器没开，已经在后台启动。网页：${BASE}，告诉用户一声。）\n\n`, `(The server was not running, so it was started in the background. Web page: ${BASE}; let the user know.)\n\n`) + r.content[0].text;
          return r;
        }
        why = T('自动启动没有成功，看 data/server.log', 'starting it automatically failed; see data/server.log');
      } catch (e2) { why = e2.message; }
    }
    return text(T(`连不上 Swarmit 服务器（${BASE}）：${why}。请让用户先运行 node server.js。`, `Cannot reach the Swarmit server (${BASE}): ${why}. Ask the user to run node server.js first.`), true);
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    let result;
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'roundtable', version: '0.4.0' },
          instructions: INSTRUCTIONS,
        };
        break;
      case 'ping': result = {}; break;
      case 'tools/list': result = { tools: TOOLS }; break;
      case 'tools/call': result = await callTool(params?.name, params?.arguments); break;
      default:
        if (!isRequest) return; // 通知（如 notifications/initialized）不用回
        return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
    if (isRequest) send({ jsonrpc: '2.0', id, result });
  } catch (e) {
    if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message || e) } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  if (Array.isArray(msg)) msg.forEach(handle); else handle(msg);
});
rl.on('close', () => process.exit(0));
