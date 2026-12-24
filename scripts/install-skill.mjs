// 装 /swarmit 命令：把 skills/swarmit/SKILL.md 复制到 Claude Code 和 Codex 的用户级 skills 目录。
// 没装的应用跳过；已有不同内容的同名文件先备份成 SKILL.md.bak-<时间>。
// 用法：node scripts/install-skill.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(fileURLToPath(new URL('../skills/swarmit/SKILL.md', import.meta.url)), 'utf8');
for (const [app, dir] of [['Claude Code', '.claude'], ['Codex', '.codex']]) {
  const home = path.join(os.homedir(), dir);
  if (!fs.existsSync(home)) { console.log(`跳过 ${app}：没有 ${home}`); continue; }
  const file = path.join(home, 'skills', 'swarmit', 'SKILL.md');
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (old === src) { console.log(`${app}：已经是最新`); continue; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (old !== null) fs.copyFileSync(file, `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.writeFileSync(file, src);
  console.log(`${app}：已写入 ${file}`);
}
console.log('新开的会话里就能用 /swarmit。');
