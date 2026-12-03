/**
 * 加密仓库
 * AES-256-GCM + PBKDF2(200k)，全部在浏览器本地完成，密钥不离开这台设备。
 * 产出的是一个自包含的加密文件，可以丢网盘、私有仓库、微信文件传输助手。
 * 服务端（如果有）只能看到密文。
 */
const Vault = (() => {
  const ITER = 200000;

  const b64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let s = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(s);
  };

  const unb64 = (str) => {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };

  async function deriveKey(password, salt) {
    const base = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
  }

  /** 明文对象 → 加密包 */
  async function seal(obj, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt);
    const plain = new TextEncoder().encode(JSON.stringify(obj));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
    return {
      format: 'math-wrongbook-vault',
      v: 1,
      algo: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      iter: ITER,
      createdAt: new Date().toISOString(),
      salt: b64(salt),
      iv: b64(iv),
      data: b64(ct)
    };
  }

  /** 加密包 → 明文对象；口令错会抛错（GCM 校验失败） */
  async function open(payload, password) {
    if (!payload || payload.format !== 'math-wrongbook-vault') throw new Error('这不是本系统的加密备份文件');
    const salt = unb64(payload.salt);
    const iv = unb64(payload.iv);
    const key = await deriveKey(password, salt);
    try {
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, unb64(payload.data));
      return JSON.parse(new TextDecoder().decode(pt));
    } catch (e) {
      throw new Error('口令不对，或者文件损坏');
    }
  }

  /** 口令强度粗判：返回 0-3 */
  function strength(pw) {
    if (!pw) return 0;
    let s = 0;
    if (pw.length >= 8) s++;
    if (pw.length >= 12) s++;
    if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) s++;
    if (/\d/.test(pw) && /[^\w]/.test(pw)) s++;
    return Math.min(3, s);
  }

  return { seal, open, strength, supported: !!(window.crypto && window.crypto.subtle), _derive: deriveKey, _b64: b64, _unb64: unb64 };
})();
