// 预览用：独立端口 + 临时数据目录，不碰正在用的 data/
import os from 'node:os';
import path from 'node:path';
if (process.argv.includes('lan')) { // 本机也要登录，模拟局域网用户
  process.env.PORT ||= '8883';
  process.env.LOCAL_LOGIN = '1';
  process.env.DATA_DIR ||= path.join(os.tmpdir(), 'roundtable-preview-lan');
}
process.env.PORT ||= '8882';
process.env.DATA_DIR ||= path.join(os.tmpdir(), 'roundtable-preview');
process.env.ROUNDTABLE_PASSWORD ||= 'preview';
process.env.GAP_MS ||= '15000';
await import('../server.js');
