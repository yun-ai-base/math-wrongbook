/**
 * 缓存修复版（临时）
 *
 * 背景：部分用户的旧 Service Worker 缓存会导致页面空白，普通强刷也绕不过去。
 * 这一版不做任何缓存，只在激活时：
 *   1. 清掉本域名下的所有旧缓存
 *   2. 卸载自己
 *   3. 让已打开的页面重新导航一次（此时已经不再受 SW 控制）
 *
 * index.html 同时移除了注册代码，所以修复完成后不会再次装上 SW。
 * 等页面稳定后，再考虑用更保守的策略重新上离线缓存。
 */
self.addEventListener('install', (e) => {
  e.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
    try { await self.registration.unregister(); } catch (err) { /* 已经卸了就忽略 */ }

    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    await Promise.all(clients.map(async (client) => {
      try { await client.navigate(client.url); } catch (err) { /* 页面已经关了 */ }
    }));
  })());
});

// 不拦截任何请求，全部走网络
self.addEventListener('fetch', () => {});
