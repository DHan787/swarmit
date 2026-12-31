// 代码模式用到的 git 操作。服务器只执行 git，不跑测试、构建或任何别的命令。
// 读代码一律读 git 对象（git show / ls-tree），不碰你的工作区；改代码只发生在本场新建的 worktree 里。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_OUT = 64 * 1024 * 1024;

export class GitError extends Error {}

// 报错文字的语言由服务器决定：setTranslator((zh, en) => …)，默认中文
let T = (zh) => zh;
export function setTranslator(fn) { T = fn; }

// 跑一条 git 命令；失败时抛 GitError（带 stderr），ok:true 时返回 stdout
export function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: MAX_OUT, timeout: 120000, windowsHide: true });
  if (r.error) throw new GitError(T(`git 执行失败：${r.error.message}`, `git failed: ${r.error.message}`));
  if (r.status !== 0 && !allowFail) throw new GitError((r.stderr || r.stdout || T(`git ${args[0]} 失败`, `git ${args[0]} failed`)).trim());
  return allowFail ? { ok: r.status === 0, out: r.stdout, err: r.stderr } : r.stdout;
}

// 路径：仓库内的相对路径，不能以 - 开头（防止被当成参数），不能有 ..
export function cleanPath(p) {
  const s = String(p ?? '').replace(/\\/g, '/').replace(/^\.?\/+/, '').trim();
  if (s.startsWith('-') || s.split('/').includes('..')) throw new GitError(T(`路径不合法：${p}`, `Invalid path: ${p}`));
  return s;
}

export function checkRepo(repoPath) {
  if (!repoPath || !path.isAbsolute(repoPath) || !fs.existsSync(repoPath)) throw new GitError(T(`仓库目录不存在：${repoPath}`, `Repository folder not found: ${repoPath}`));
  const top = git(repoPath, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!top.ok) throw new GitError(T(`不是 git 仓库：${repoPath}`, `Not a git repository: ${repoPath}`));
}

// 仓库的根目录（用来确认某个目录自己就是仓库根，而不是别的仓库里的子目录）
export function toplevel(repoPath) {
  const r = git(repoPath, ['rev-parse', '--show-toplevel'], { allowFail: true });
  return r.ok ? path.resolve(r.out.trim()) : null;
}

export function resolveCommit(repoPath, rev) {
  if (String(rev).startsWith('-')) throw new GitError(T(`分支名不合法：${rev}`, `Invalid branch name: ${rev}`));
  const r = git(repoPath, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFail: true });
  if (!r.ok) throw new GitError(T(`找不到分支或提交：${rev}`, `Branch or commit not found: ${rev}`));
  return r.out.trim();
}

export function currentBranch(repoPath) {
  const r = git(repoPath, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true });
  return r.ok ? r.out.trim() : 'HEAD';
}

export function branchExists(repoPath, branch) {
  return git(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true }).ok;
}

// 列出某个提交里的文件（可限定目录），最多 limit 个
export function listFiles(repoPath, rev, dir = '', limit = 2000) {
  const d = cleanPath(dir);
  const out = git(repoPath, ['ls-tree', '-r', '-z', '--name-only', rev, '--', ...(d ? [d] : [])]);
  const all = out.split('\0').filter(Boolean);
  return { files: all.slice(0, limit), total: all.length };
}

// 读某个提交里的一个文件
export function readFile(repoPath, rev, file) {
  const f = cleanPath(file);
  if (!f) throw new GitError(T('path 不能为空。', 'path must not be empty.'));
  const r = git(repoPath, ['show', `${rev}:${f}`], { allowFail: true });
  if (!r.ok) throw new GitError(T(`读不到 ${f}：${(r.err || '').trim() || '文件不存在'}`, `Cannot read ${f}: ${(r.err || '').trim() || 'file not found'}`));
  return r.out;
}

// a...b 的 diff（从两者的分叉点算起）
export function diff(repoPath, a, b, { stat = false } = {}) {
  return git(repoPath, ['diff', '--no-color', '--no-ext-diff', ...(stat ? ['--stat'] : []), `${a}...${b}`]);
}

// 新建 worktree 和分支
export function addWorktree(repoPath, dir, branch, from) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(repoPath, ['worktree', 'add', '-b', branch, dir, from]);
}

export function removeWorktree(repoPath, dir) {
  if (!dir) return;
  git(repoPath, ['worktree', 'remove', '--force', dir], { allowFail: true });
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  git(repoPath, ['worktree', 'prune'], { allowFail: true });
}

export function deleteBranch(repoPath, branch) {
  git(repoPath, ['branch', '-D', branch], { allowFail: true });
}

// worktree 里有没有没提交的改动（返回改动列表）
export function dirty(dir) {
  return git(dir, ['status', '--porcelain']).split('\n').filter(Boolean);
}

// from 上有、into 上没有的提交数
export function aheadCount(repoPath, into, from) {
  return Number(git(repoPath, ['rev-list', '--count', `${into}..${from}`]).trim());
}

// 在集成 worktree 里把 branch 合进来；冲突时放弃合并并返回冲突文件
export function mergeInto(integrationDir, branch, message) {
  const id = ['-c', 'user.name=swarmit', '-c', 'user.email=swarmit@localhost'];
  const r = git(integrationDir, [...id, 'merge', '--no-ff', '--no-edit', '-m', message, branch], { allowFail: true });
  if (r.ok) return { ok: true, commit: git(integrationDir, ['rev-parse', 'HEAD']).trim() };
  const conflicts = git(integrationDir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true }).out?.split('\n').filter(Boolean) || [];
  git(integrationDir, ['merge', '--abort'], { allowFail: true });
  return { ok: false, conflicts, error: (r.err || r.out || '').trim() };
}
