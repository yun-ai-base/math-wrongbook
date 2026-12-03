/**
 * IndexedDB 极简封装（零依赖）
 * 库里三张表：students 学生 / questions 错题 / meta 配置与备份记录
 */
const DB = (() => {
  const NAME = 'math-wrongbook';
  const VERSION = 1;
  let _db = null;

  function open() {
    if (_db) return Promise.resolve(_db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('students')) {
          const s = db.createObjectStore('students', { keyPath: 'id' });
          s.createIndex('name', 'name');
          s.createIndex('grade', 'grade');
        }
        if (!db.objectStoreNames.contains('questions')) {
          const q = db.createObjectStore('questions', { keyPath: 'id' });
          q.createIndex('studentId', 'studentId');
          q.createIndex('kpId', 'kpId');
          q.createIndex('status', 'status');
          q.createIndex('date', 'date');
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => { _db = req.result; resolve(_db); };
      req.onerror = () => reject(req.error);
    });
  }

  function tx(store, mode) {
    return open().then(db => db.transaction(store, mode).objectStore(store));
  }

  function all(store) {
    return tx(store, 'readonly').then(s => new Promise((res, rej) => {
      const r = s.getAll();
      r.onsuccess = () => res(r.result || []);
      r.onerror = () => rej(r.error);
    }));
  }

  function get(store, id) {
    return tx(store, 'readonly').then(s => new Promise((res, rej) => {
      const r = s.get(id);
      r.onsuccess = () => res(r.result || null);
      r.onerror = () => rej(r.error);
    }));
  }

  /**
   * 写入时统一盖时间戳，多设备合并靠它判断谁更新。
   * 只有 students / questions 需要，meta 是配置不算数据。
   */
  function stamp(store, obj) {
    if (store !== 'students' && store !== 'questions') return obj;
    if (!obj || typeof obj !== 'object') return obj;
    obj.updatedAt = Date.now();
    if (!obj.createdAt) obj.createdAt = obj.updatedAt;
    return obj;
  }

  function put(store, obj) {
    stamp(store, obj);
    return tx(store, 'readwrite').then(s => new Promise((res, rej) => {
      const r = s.put(obj);
      r.onsuccess = () => res(obj);
      r.onerror = () => rej(r.error);
    }));
  }

  function del(store, id) {
    return tx(store, 'readwrite').then(s => new Promise((res, rej) => {
      const r = s.delete(id);
      r.onsuccess = () => res(true);
      r.onerror = () => rej(r.error);
    }));
  }

  function clear(store) {
    return tx(store, 'readwrite').then(s => new Promise((res, rej) => {
      const r = s.clear();
      r.onsuccess = () => res(true);
      r.onerror = () => rej(r.error);
    }));
  }

  function bulk(store, list) {
    return open().then(db => new Promise((res, rej) => {
      const t = db.transaction(store, 'readwrite');
      const s = t.objectStore(store);
      list.forEach(o => s.put(o));
      t.oncomplete = () => res(list.length);
      t.onerror = () => rej(t.error);
    }));
  }

  return { open, all, get, put, del, clear, bulk };
})();

/** 通用工具 */
const U = {
  uid(prefix = '') {
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  },
  /** 本地日期字符串 YYYY-MM-DD。不要用 toISOString()，那是 UTC，东八区凌晨会差一天 */
  dateStr(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  },
  today() {
    return this.dateStr();
  },
  /** 今天 +n 天（本地日期），n 可为负 */
  addDays(n = 0) {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return this.dateStr(d);
  },
  fmtDate(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-');
    return `${+m}月${+d}日`;
  },
  daysBetween(a, b) {
    return Math.round((new Date(b) - new Date(a)) / 86400000);
  },
  esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },
  toast(msg, type = 'ok') {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'toast show ' + type;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.className = 'toast'; }, 2200);
  },
  /** 图片压缩：长边限制 + JPEG 质量，控制存储体积 */
  compressImage(file, maxSide = 1400, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        let { width: w, height: h } = img;
        const scale = Math.min(1, maxSide / Math.max(w, h));
        w = Math.round(w * scale); h = Math.round(h * scale);
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        const ctx = cv.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(cv.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
      img.src = url;
    });
  }
};
