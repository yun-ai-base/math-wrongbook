/**
 * 本地服务器（零依赖）
 * 用途：
 *   1. IndexedDB 在 file:// 协议下会被浏览器限制，走 http://localhost 才稳
 *   2. 手机拍完把题直接传到电脑（电脑端要跑这个才能收）
 * 启动：node serve.js   然后电脑访问 http://localhost:5178
 *      手机访问 http://<电脑局域网IP>:5178（启动时会打印出来）
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 5178;
const INBOX = path.join(ROOT, '.inbox.json');
const MAX_BODY = 64 * 1024 * 1024;   // 一批题的裁图加起来不能超过这个

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

/**
 * 本机对外的局域网地址。
 * 一台电脑常常有好几张网卡（WiFi、有线、热点共享、虚拟机），
 * 哪个才是手机能连上的取决于当时怎么联网的，所以全部列出来让老师自己试，
 * 只挑一个猜错了反而更麻烦。
 */
function lanList() {
  const nets = os.networkInterfaces();
  const VIRTUAL = /vmware|virtualbox|vethernet|hyper-v|tap-|loopback|docker|wsl|bluetooth/i;
  const out = [];
  for (const name of Object.keys(nets)) {
    if (VIRTUAL.test(name)) continue;
    for (const n of nets[name] || []) {
      if (n.family !== 'IPv4' || n.internal) continue;
      if (/^169\.254\./.test(n.address)) continue;   // APIPA：网线没插好自动分配的，连不通
      out.push({ name, ip: n.address });
    }
  }
  // 常见家用网段排前面，跳着网段的放后面
  const rank = ip => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  out.sort((a, b) => rank(a.ip) - rank(b.ip));
  return out;
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readInbox() {
  try {
    const d = JSON.parse(fs.readFileSync(INBOX, 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch (e) { return []; }
}

/** 先写临时文件再改名：中途断电不会留下半个 JSON 把收件箱读坏 */
function writeInbox(list) {
  const tmp = INBOX + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list), 'utf8');
  fs.renameSync(tmp, INBOX);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('内容太大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

http.createServer(async (req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';

  /* ---------- 接口 ---------- */
  if (p === '/api/lan') {
    const list = lanList();
    return sendJSON(res, 200, { ip: list[0] ? list[0].ip : '127.0.0.1', all: list, port: PORT });
  }

  if (p === '/api/inbox') {
    // 手机传上来
    if (req.method === 'POST') {
      try {
        const raw = await readBody(req);
        const data = JSON.parse(raw);
        const items = Array.isArray(data) ? data : (data && data.items) || [];
        if (!items.length) return sendJSON(res, 400, { ok: false, error: '没有内容' });
        const list = readInbox();
        if (list.length >= 20) {
          return sendJSON(res, 429, { ok: false, error: '收件箱满了（20 批），请先到电脑上收取再传' });
        }
        list.push({ at: Date.now(), items });
        writeInbox(list);
        return sendJSON(res, 200, { ok: true, batches: list.length, count: items.length });
      } catch (e) {
        return sendJSON(res, 400, { ok: false, error: e.message });
      }
    }
    // 电脑来取
    if (req.method === 'GET') {
      const list = readInbox();
      const items = list.flatMap(b => b.items || []);
      return sendJSON(res, 200, { batches: list.length, items });
    }
    // 取完清空
    if (req.method === 'DELETE') {
      writeInbox([]);
      return sendJSON(res, 200, { ok: true });
    }
    return sendJSON(res, 405, { ok: false, error: '不支持的方法' });
  }

  /* ---------- 静态文件 ---------- */
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405); return res.end('method not allowed');
  }
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(buf);
  });
}).listen(PORT, () => {
  const list = lanList();
  console.log('错题本已启动');
  console.log(`  电脑：http://localhost:${PORT}`);
  if (!list.length) {
    console.log('  手机：没找到局域网地址，检查一下 WiFi 是否连着');
  } else {
    console.log('  手机（同一个 WiFi 下，哪个能打开用哪个）：');
    list.forEach(x => console.log(`    http://${x.ip}:${PORT}    ${x.name}`));
  }
});
