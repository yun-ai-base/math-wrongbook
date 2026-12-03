/**
 * 应用锁定（可选）
 *
 * 重要：这是「界面锁」，不是数据加密。
 * 它挡住的是别人顺手打开你浏览器看内容；挡不住会开 F12 的人——
 * IndexedDB 里的数据仍然是明文。别拿它当保险柜用。
 */
const Lock = (() => {
  const KEY = 'app_lock';
  const PROBE = 'math-wrongbook-lock-v1';

  function cfg() {
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
  }

  function isEnabled() {
    const c = cfg();
    return !!(c && c.enabled && c.salt && c.iv && c.verifier);
  }

  /** 设口令：拿口令派生密钥，用它加密一段固定文本当校验值 */
  async function setPassword(pw) {
    if (!Vault.supported) throw new Error('当前环境不支持加密');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await Vault._derive(pw, salt);
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv }, key, new TextEncoder().encode(PROBE)
    );
    localStorage.setItem(KEY, JSON.stringify({
      enabled: true,
      salt: Vault._b64(salt),
      iv: Vault._b64(iv),
      verifier: Vault._b64(ct),
      setAt: new Date().toISOString()
    }));
  }

  /** 校验口令：能解开校验值就算过 */
  async function verify(pw) {
    const c = cfg();
    if (!c) return true;
    try {
      const key = await Vault._derive(pw, Vault._unb64(c.salt));
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: Vault._unb64(c.iv) }, key, Vault._unb64(c.verifier)
      );
      return new TextDecoder().decode(pt) === PROBE;
    } catch (e) {
      return false;
    }
  }

  function disable() {
    localStorage.removeItem(KEY);
  }

  return { isEnabled, setPassword, verify, disable };
})();
