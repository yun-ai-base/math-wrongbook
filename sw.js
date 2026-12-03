/**
 * 离线缓存
 *
 * 这是一个纯本地应用：数据在 IndexedDB 里，代码在缓存里，断网也应该能继续录题和复习。
 * 教室里网络不稳，加到主屏后如果断网就白屏，那「本地存储」这个卖点就没了。
 *
 * 策略：
 *   - 页面导航走 network-first：每次打开都先要最新的 index.html，
 *     断网才退回缓存，避免用户一直看到旧版本。
 *   - 同源静态资源走 stale-while-revalidate：先给缓存做到秒开，后台再更新。
 *     部署脚本会给 js/css 加 ?v=xxx，URL 变了自然就是新请求，不会卡在旧代码上。
 *   - 跨域请求（AI 接口）一律不拦，免得干扰真实请求和错误处理。
 */
const CACHE = 'wrongbook-v3';
const CORE = ['./manifest.json', './icon-512.png'];

/** 预缓存：连 index.html 里带版本号的 js/css 一起抓，第一次访问完就能离线用 */
async function precache() {
  const cache = await caches.open(CACHE);
  const abs = u => new URL(u, self.location.href).href;
  const keep = new Set(CORE.map(abs));
  await Promise.all(CORE.map(async u => {
    try { await cache.add(u); } catch (e) { /* 单个资源失败不影响整体 */ }
  }));
  try {
    const res = await fetch('./index.html', { cache: 'reload' });
    if (!res.ok) return;
    await cache.put('./index.html', res.clone());
    keep.add(abs('./index.html'));
    const html = await res.text();
    const urls = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css)(?:\?[^"]*)?)"/g)]
      .map(m => abs(m[1]));
    urls.forEach(u => keep.add(u));
    await Promise.all(urls.map(async u => {
      try {
        const r = await fetch(u);
        if (r && r.ok) await cache.put(u, r);
      } catch (e) { /* 忽略 */ }
    }));
    // 每次部署 js/css 都会换 ?v=，旧版本留着没用，顺手清掉免得缓存无限长大
    const all = await cache.keys();
    await Promise.all(all.filter(r => !keep.has(r.url)).map(r => cache.delete(r)));
  } catch (e) { /* 首次安装时网络不通，下次访问会补 */ }
}

self.addEventListener('install', (e) => {
  e.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const sameOrigin = url => {
  try { return new URL(url).origin === self.location.origin; } catch (e) { return false; }
};

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  if (!sameOrigin(req.url)) return;
  // 接口数据不能缓存：收件箱清空后如果还读旧缓存，就会把已经收过的题再收一遍
  if (new URL(req.url).pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then(res => {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then(r => r || caches.match('./index.html')))
    );
    return;
  }

  e.respondWith(
    caches.match(req).then(hit => {
      const updating = fetch(req).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => hit);
      return hit || updating;
    })
  );
});
