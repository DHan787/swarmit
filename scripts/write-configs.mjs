// 把 roundtable MCP 写进 Claude 桌面版（甲）和 Antigravity（丙）的配置。Codex（乙）用 TOML，手动加，见 README。
// 只改 mcpServers.roundtable 这一项，其余原样保留；改之前把原文件备份成 <文件>.bak-<时间>。
// 文件不是合法 JSON 时不动它，提示你手动改。
// 用法：node scripts/write-configs.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE = process.execPath;
const MCP = fileURLToPath(new URL('../mcp.js', import.meta.url));
const entry = (SEAT, APP) => ({ command: NODE, args: [MCP], env: { SEAT, APP } });

const home = os.homedir();
const claudeDir = process.platform === 'win32' ? path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude')
  : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Claude')
  : path.join(home, '.config', 'Claude');

const targets = [
  [path.join(claudeDir, 'claude_desktop_config.json'), entry('A', 'Claude')],
  [path.join(home, '.gemini', 'config', 'mcp_config.json'), entry('C', 'Antigravity')],
];

let failed = 0;
for (const [file, e] of targets) {
  let j = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.trim()) {
      try { j = JSON.parse(raw); } catch (err) {
        console.error(`跳过 ${file}：不是合法的 JSON（${err.message}），请按 README 手动加 roundtable。`);
        failed++;
        continue;
      }
    }
    const bak = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, bak);
    console.log('已备份', bak);
  } else if (!fs.existsSync(path.dirname(file))) {
    console.log(`跳过 ${file}：目录不存在（没装这个应用？）`);
    continue;
  }
  j.mcpServers = { ...(j.mcpServers || {}), roundtable: e };
  fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n');
  console.log('已写入', file, '→ SEAT', e.env.SEAT);
}
if (failed) process.exitCode = 1;
console.log('改完要重启对应的应用。');
