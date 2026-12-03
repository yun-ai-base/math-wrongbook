/**
 * IndexedDB 极简封装（零依赖）
 *
 * 表：
 *   students 学生
 *   questions 错题（只存单题裁图和 paperId，不存整卷图）
 *   papers   整卷原图（一张卷只存一份，同卷的多道题共用）
 *   meta      配置与备份记录（暂未使用）
 *
 * v1 → v2：整卷图从「每题存一份」拆到 papers 表。老数据里的 fullImage 仍然能读，
 * 只是不再往新记录里写，避免一张卷 15 道题把整卷图重复存 15 份。
 */
const DB = (() => {
  const NAME = 'math-wrongbook';
  const VERSION = 2;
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
          q.createIndex('paperId', 'paperId');
        } else {
          // 老库升级：补上 paperId 索引
          const q = e.target.transaction.objectStore('questions');
          if (!q.indexNames.contains('paperId')) q.createIndex('paperId', 'paperId');
        }
        if (!db.objectStoreNames.contains('papers')) {
          db.createObjectStore('papers', { keyPath: 'id' });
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

  function put(store, obj, opt = {}) {
    // 数据迁移这类不算用户修改的写操作传 { stamp: false }，否则迁移完
    // 所有题的 updatedAt 都变成「刚刚」，下次增量导出会把全库当成新数据
    if (opt.stamp !== false) stamp(store, obj);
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

  /** 批量删除：一个事务搞定，比逐条 del 快一个数量级 */
  function bulkDel(store, ids) {
    if (!ids || !ids.length) return Promise.resolve(0);
    return open().then(db => new Promise((res, rej) => {
      const t = db.transaction(store, 'readwrite');
      const s = t.objectStore(store);
      ids.forEach(id => s.delete(id));
      t.oncomplete = () => res(ids.length);
      t.onerror = () => rej(t.error);
    }));
  }

  /** 清掉没有任何错题引用的整卷图（删题、删学生、清空之后调用） */
  async function gcPapers() {
    const [papers, qs] = await Promise.all([all('papers'), all('questions')]);
    const used = new Set(qs.map(q => q.paperId).filter(Boolean));
    const dead = papers.filter(p => !used.has(p.id)).map(p => p.id);
    if (dead.length) await bulkDel('papers', dead);
    return dead.length;
  }

  return { open, all, get, put, del, clear, bulk, bulkDel, gcPapers };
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
  /**
   * 下一个指定星期几的日期。周日记 0。
   * 今天正好是这天时给 7 天后——老师通常是上完课才录题，
   * 排到「今天」等于这节课要复习刚录的题，没意义。
   */
  nextWeekday(wd) {
    if (wd == null || wd < 0) return this.addDays(1);
    const d = new Date();
    let diff = (Number(wd) - d.getDay() + 7) % 7;
    if (diff === 0) diff = 7;
    d.setDate(d.getDate() + diff);
    return this.dateStr(d);
  },
  /** 星期几的中文简称，0=周日 */
  weekdayName(wd) {
    return ['日', '一', '二', '三', '四', '五', '六'][Number(wd)] || '';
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
