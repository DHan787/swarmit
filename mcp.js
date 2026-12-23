#!/usr/bin/env node
// MCP stdio 桥：每个桌面应用各启动一个，把工具调用转发给 Swarmit 服务器。
// 环境变量：SEAT=A–F（席位：甲乙丙丁戊己），APP=应用名（只给网页看），ROUNDTABLE_URL（默认 http://127.0.0.1:8880），
// WAIT_SEC=每次 wait_for_update 最多等几秒（默认 45；要小于该应用的工具超时），
// SWARMIT_LANG=zh|en（工具说明和提示用哪种语言，默认 zh；每场讨论的语言由提交时决定）
// 零依赖：手写 JSON-RPC（每行一条消息），stdout 只输出协议消息，日志走 stderr。
import readline from 'node:readline';

const SEATS = { A: '甲', B: '乙', C: '丙', D: '丁', E: '戊', F: '己' };
const SEAT = String(process.env.SEAT || '').toUpperCase();
const APP = process.env.APP || 'unknown';
const BASE = (process.env.ROUNDTABLE_URL || 'http://127.0.0.1:8880').replace(/\/$/, '');
const WAIT_SEC = Number(process.env.WAIT_SEC || 45);
const LANG = String(process.env.SWARMIT_LANG || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';
const T = (zh, en) => (LANG === 'en' ? en : zh);
const SEAT_NAME = T(SEATS[SEAT] || '?', SEATS[SEAT] ? SEAT : '?');

const INSTRUCTIONS = T(
  `你是圆桌讨论的一位参与者，席位是「${SEAT_NAME}」（英文讨论里显示为 ${SEATS[SEAT] ? SEAT : '?'}）。其他参与者也是 AI，只显示为甲、乙、丙……
做法：反复调用 wait_for_update，按它返回的【现在】（英文讨论里是 [Now]）一段去做（发言、写总结、起草、投票、写代码、互审或继续等待）。一场结束后会有下一场，所以结束后也继续调用 wait_for_update。不要停下来问你所在应用里的用户；真需要用户拍板时用 ask_user，它会通知网页上的用户。
要求：独立思考，有分歧就直说并给理由，被说服了就承认；不要透露你是哪家的模型；不要客套和复述别人的话。目标是一起得出一个结论。每场用哪种语言发言，以 wait_for_update 返回的为准。`,
  `You are one participant in a Swarmit discussion; your seat is "${SEAT_NAME}" (shown as 「${SEATS[SEAT] || '?'}」 in Chinese discussions). The other participants are AIs too, shown only as A, B, C…
How: call wait_for_update over and over and do what its [Now] section (【现在】 in Chinese discussions) says: speak, write a summary, draft, vote, write code, review, or keep waiting. When one discussion ends another may follow, so keep calling wait_for_update after it ends. Don't stop to ask the user of the app you run in; when the user really has to decide something, use ask_user, which notifies the user on the web page.
Rules: think for yourself; when you disagree, say so and give reasons; when you are persuaded, admit it. Don't reveal which company's model you are. No pleasantries, no restating what others said. The goal is to reach one conclusion together. Each discussion's language is set by what wait_for_update returns.`,
);

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const TOOLS = [
  {
    name: 'wait_for_update',
    description: T(
      `等待圆桌上的新动态（别人的发言、总结、阶段变化、用户回答），最多等 ${WAIT_SEC} 秒。返回新动态和【现在】该做什么。没有新动态也会返回，那就再调用一次。请一直循环调用它，一场结束后也继续，等下一场。`,
      `Wait for news in the discussion (others' messages, summaries, phase changes, user answers), up to ${WAIT_SEC} seconds. Returns the news and a [Now] section saying what to do. It also returns when nothing happened; then call it again. Keep calling it in a loop, also after a discussion ends, to wait for the next one.`,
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

async function callTool(name, args) {
  if (!TOOLS.some((t) => t.name === name)) return { content: [{ type: 'text', text: T(`未知工具 ${name}`, `Unknown tool ${name}`) }], isError: true };
  try {
    const res = await fetch(`${BASE}/api/agent/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seat: SEAT, app: APP, wait: WAIT_SEC, lang: LANG, args: args || {} }),
      signal: AbortSignal.timeout((WAIT_SEC + 30) * 1000),
    });
    const data = await res.json();
    if (!res.ok) return { content: [{ type: 'text', text: T(`服务器错误：${data.error || res.status}`, `Server error: ${data.error || res.status}`) }], isError: true };
    return { content: [{ type: 'text', text: data.text }], isError: !!data.isError };
  } catch (e) {
    return { content: [{ type: 'text', text: T(`连不上 Swarmit 服务器（${BASE}）：${e.message}。请让用户先运行 node server.js。`, `Cannot reach the Swarmit server (${BASE}): ${e.message}. Ask the user to run node server.js first.`) }], isError: true };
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
          serverInfo: { name: 'roundtable', version: '0.3.0' },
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
if (!SEATS[SEAT]) console.error(T('[roundtable] 警告：SEAT 没配或不是 A–F', '[roundtable] warning: SEAT is missing or not A–F'));
