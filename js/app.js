/**
 * 错题系统 · 数学版 v1.3（深圳 · 北师大初中 + 人教A高中）
 * 纯前端 + IndexedDB，数据全部留在本机
 */
const REVIEW_GAPS = [1, 3, 7, 15, 30];   // 艾宾浩斯复习间隔（天）

const App = {
  state: {
    view: 'home',
    students: [],
    questions: [],
    shots: [],
    results: [],
    parsing: false,
    bankFilter: { studentId: '', status: '', kpId: '', q: '' },
    bankLimit: 30,
    paperSel: new Set(),
    paperStudentId: '',
    reviewQueue: null,
    reviewIdx: 0,
    reviewDone: 0,
    report: { studentId: '', days: 7, data: null, loading: false },
    note: { studentId: '', days: 7, data: null, loading: false },
    variantLoading: false,
    statsScope: 'pending',   // pending 只看待攻克 / all 含已掌握
    cleanPrint: true,        // 打印重做卷时淡化红笔/蓝笔批改痕迹
    printAnswer: true,       // 重做卷是否附答案与关键步骤页
    paperCount: 10,          // 一键组卷默认题量
    captureStudentId: '',    // 拍照前指定的学生：决定 AI 只喂哪个年级的考点
    scheduleOffset: 0,       // 上课表前后翻页，每次 7 天
    scheduleDay: 0,          // 课表当前选中的是窗口里第几天（0=今天）
  },

  /* ---------- 应用锁定 ---------- */
  showLockScreen() {
    document.getElementById('root').innerHTML = `
      <div class="lockwrap">
        <div class="lockcard">
          <div class="locklogo">∑</div>
          <h2>错题本</h2>
          <p class="locksub">输入口令解锁</p>
          <input class="input" type="password" id="lockpw" autocomplete="off" placeholder="口令" style="margin-bottom:12px">
          <button class="btn primary lg block" onclick="App.tryUnlock()">解锁</button>
          <p class="locknote">忘了口令数据不会丢，但进不来。可以清掉浏览器数据，再从加密备份导入。</p>
        </div>
      </div>`;
    setTimeout(() => {
      const el = document.getElementById('lockpw');
      if (el) {
        el.focus();
        el.onkeydown = (e) => { if (e.key === 'Enter') App.tryUnlock(); };
      }
    }, 50);
  },

  async tryUnlock() {
    const el = document.getElementById('lockpw');
    const pw = el ? el.value : '';
    if (!pw) return;
    const ok = await Lock.verify(pw);
    if (!ok) {
      U.toast('口令不对', 'err');
      if (el) { el.value = ''; el.focus(); }
      return;
    }
    await App.init();
  },

  openLockOn() {
    if (!Vault.supported) { U.toast('当前环境不支持加密', 'err'); return; }
    this.modal(`
      <h3>开启应用锁定</h3>
      <p class="sheet-sub">以后每次打开这个网页，要先输口令才能进</p>
      <div class="field"><label>口令</label><input class="input" type="password" id="lp1" autocomplete="new-password"></div>
      <div class="field"><label>再输一次</label><input class="input" type="password" id="lp2" autocomplete="new-password"></div>
      <div style="display:flex;gap:10px;margin-top:18px">
        <button class="btn" style="flex:1" onclick="App.closeModal()">取消</button>
        <button class="btn primary" style="flex:1" onclick="App.doLockOn()">开启</button>
      </div>`);
  },

  async doLockOn() {
    const p1 = document.getElementById('lp1').value;
    const p2 = document.getElementById('lp2').value;
    if (p1.length < 4) { U.toast('口令至少 4 位', 'err'); return; }
    if (p1 !== p2) { U.toast('两次输入不一致', 'err'); return; }
    try {
      await Lock.setPassword(p1);
      this.closeModal();
      this.render();
      U.toast('已开启，下次打开要输口令');
    } catch (err) { U.toast(err.message, 'err'); }
  },

  openLockOff() {
    this.modal(`
      <h3>关闭锁定</h3>
      <p class="sheet-sub">输一下当前口令确认是你本人</p>
      <div class="field"><label>口令</label><input class="input" type="password" id="lp0" autocomplete="off"></div>
      <div style="display:flex;gap:10px;margin-top:18px">
        <button class="btn" style="flex:1" onclick="App.closeModal()">取消</button>
        <button class="btn danger" style="flex:1" onclick="App.doLockOff()">关闭锁定</button>
      </div>`);
  },

  async doLockOff() {
    const pw = document.getElementById('lp0').value;
    const ok = await Lock.verify(pw);
    if (!ok) { U.toast('口令不对', 'err'); return; }
    Lock.disable();
    this.closeModal();
    this.render();
    U.toast('已关闭锁定');
  },

  /* ---------- 启动 ---------- */
  async init() {
    await DB.open();
    // 数据只在这台机器上，先申请持久化，尽量别让浏览器在空间紧张时回收 IndexedDB
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    await this.migrateKP();
    await this.reload();
    try { this.state.cleanPrint = localStorage.getItem('print_clean') !== '0'; } catch (e) { /* 隐私模式读不到就用默认值 */ }
    const hv = location.hash.replace('#', '');
    if (hv) this.state.view = hv;
    this.render();
    window.addEventListener('hashchange', () => {
      const v = location.hash.replace('#', '') || 'home';
      if (v !== this.state.view) { this.state.view = v; this.render(); }
    });
  },

  /**
   * 知识点树换版本（人教版 → 北师大版）后的数据校正。
   * 旧记录的 kpId 是按旧树下标生成的，换树后会指向完全不同的考点，
   * 统计会串组。这里按「章节+考点名」重新校验，对不上就清空 kpId，
   * 让它退回按考点名分组，宁可不分类也不能分错类。
   */
  async migrateKP() {
    const KEY = 'kp_tree_ver';
    const VER = 'bsd2024-sz-1';
    if (localStorage.getItem(KEY) === VER) return;
    let qs;
    try { qs = await DB.all('questions'); } catch (e) { return; }
    let fixed = 0, dropped = 0;
    for (const q of qs) {
      if (!q.kpId) continue;
      const kp = kpById(q.kpId);
      const same = kp && kp.name === q.kpName && kp.chapter === q.chapter;
      if (same) continue;
      const re = findKP(q.kpName || '');
      if (re) {
        q.kpId = re.id; q.kpName = re.name; q.chapter = re.chapter;
        fixed++;
      } else {
        q.kpId = '';
        dropped++;
      }
      await DB.put('questions', q, { stamp: false });
    }
    localStorage.setItem(KEY, VER);
    if (fixed || dropped) {
      console.log(`[知识点迁移] 重新归位 ${fixed} 道，降级为未分类 ${dropped} 道`);
    }
  },

  async reload() {
    this.state.students = (await DB.all('students')).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    const qs = await DB.all('questions');
    qs.forEach(q => {
      if (!q.reviewLog) q.reviewLog = [];
      if (typeof q.stage !== 'number') q.stage = 0;
      // 时间戳是后加的字段，老记录没有。用创建时间兜底，最差也要给 1，
      // 否则增量导出会把「从没同步过」的老数据当成「没有变化」全部漏掉。
      if (!q.updatedAt) q.updatedAt = Number(q.createdAt) || 1;
      if (!q.nextReview) {
        // 老记录没有排期：配了课表的按下次课排，没配的才退回固定间隔
        const stu = this.state.students.find(s => s.id === q.studentId);
        q.nextReview = this._nextReviewFor(stu, q.stage || 0);
      }
    });
    this.state.questions = qs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  },

  go(view) {
    this.state.view = view;
    location.hash = view;
    window.scrollTo(0, 0);
    this.render();
  },

  render() {
    const v = this.state.view;
    const body = ({
      home: () => this.viewHome(),
      capture: () => this.viewCapture(),
      students: () => this.viewStudents(),
      bank: () => this.viewBank(),
      paper: () => this.viewPaper(),
      stats: () => this.viewStats(),
      settings: () => this.viewSettings(),
      guide: () => this.viewGuide(),
      manual: () => this.viewManual(),
      review: () => this.viewReview(),
      report: () => this.viewReport(),
      note: () => this.viewNote(),
      schedule: () => this.viewSchedule()
    }[v] || (() => this.viewHome()))();

    const titles = {
      home: ['错题本', '数学 · 数据本地存储'],
      capture: ['拍卷录题', '拍一整卷，AI 拆题'],
      students: ['学生', this.state.students.length + ' 人'],
      bank: ['错题库', this.state.questions.length + ' 道'],
      paper: ['组卷打印', '选题 → A4 留白'],
      stats: ['学情', '谁卡在哪个考点'],
      settings: ['设置', 'AI 与数据'],
      guide: ['使用说明', '3 分钟上手'],
      manual: ['使用手册', '完整版 · 分章节'],
      review: ['今日复习', '按遗忘曲线排的'],
      report: ['家长周报', '生成 → 转发微信'],
      note: ['课后反馈', '一条能直接发的微信'],
      schedule: ['上课表', '按真实日期排课']
    };
    const [t, s] = titles[v] || titles.home;
    const backView = { review: 'home', report: 'stats', note: 'students', students: 'home', settings: 'home', guide: 'settings', manual: 'guide' }[v];
    // 底部只留每天都要用的 5 个；设置做成右上角齿轮，任何页面都能一步进去
    const acts = v === 'schedule'
      ? '<button class="btn ghost" onclick="App.openScheduleStudentPicker()">排课</button>'
      : v === 'home'
        ? '<button class="btn ghost" onclick="App.go(\'students\')">学生</button>'
        : ['capture', 'review', 'report', 'students', 'settings', 'guide', 'manual'].includes(v) ? ''
          : '<button class="btn ghost" onclick="App.go(\'capture\')">拍卷</button>';
    const gearBtn = v === 'settings' ? '' : `<button class="iconbtn" onclick="App.go('settings')" title="设置" aria-label="设置">
      <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H10a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V10a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>
    </button>`;
    const topActs = acts + gearBtn;

    document.getElementById('root').innerHTML = `
      <div class="app">
        <div class="topbar">
          <div style="display:flex;align-items:center;gap:10px;min-width:0">
            ${backView ? `<button class="backbtn" onclick="App.go('${backView}')">‹</button>` : ''}
            <div style="min-width:0">
              <h1>${U.esc(t)}</h1>
              <div class="sub">${U.esc(s)}</div>
            </div>
          </div>
          <div class="acts">${topActs}</div>
        </div>
        <div class="wrap">${body}</div>
        ${this.tabbar()}
      </div>`;
  },

  tabbar() {
    const items = [
      ['home', '首页', '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>'],
      ['capture', '录题', '<rect x="3" y="6" width="18" height="14" rx="2"/><circle cx="12" cy="13" r="3.5"/><path d="M8 6l1.5-2h5L16 6"/>'],
      ['schedule', '课表', '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/>'],
      ['bank', '错题', '<path d="M4 5h11l5 5v9H4z"/><path d="M8 12h8M8 16h5"/>'],
      ['paper', '组卷', '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/>']
    ];
    return `<nav class="tabbar">${items.map(([k, label, path]) => `
      <button class="${this.state.view === k ? 'on' : ''}" onclick="App.go('${k}')">
        <span class="ic"><svg viewBox="0 0 24 24">${path}</svg></span>${label}
      </button>`).join('')}</nav>`;
  },

  /* ---------- 首页 ---------- */
  dueList() {
    const today = U.today();
    return this.state.questions.filter(q => q.status !== 'mastered' && (q.nextReview || '') <= today);
  },

  /**
   * 上课前扫一眼用的速览数据。
   * 老师真实场景是学生马上进门，要的是「今天复习几道 + 他最弱的三块是什么 + 上次动到哪」，
   * 而不是点进错题库筛学生再翻列表。
   */
  _brief(stu) {
    const qs = this.state.questions.filter(q => q.studentId === stu.id);
    const pend = qs.filter(q => q.status !== 'mastered');
    const today = U.today();
    const due = pend.filter(q => (q.nextReview || '') <= today);
    const weak = this.aggByKP(pend).slice(0, 3);
    let lastReview = '';
    qs.forEach(q => (q.reviewLog || []).forEach(l => { if (l.date > lastReview) lastReview = l.date; }));
    const lastAdd = qs.reduce((m, q) => ((q.date || '') > m ? q.date : m), '');
    return { due, pend, weak, lastReview, lastAdd, repeated: weak.filter(w => w.count >= 2) };
  },

  /** 距离上次备份多少天；从没备份过返回 null */
  _backupDays() {
    try {
      const at = Number(localStorage.getItem('backup_at') || 0);
      if (!at) return null;
      return Math.floor((Date.now() - at) / 86400000);
    } catch (e) { return null; }
  },

  /** 首页顶部的备份提醒。没数据时不打扰，7 天内备份过也不出现 */
  _backupBanner() {
    if (!this.state.students.length || !this.state.questions.length) return '';
    try {
      if (Date.now() < Number(localStorage.getItem('backup_snooze_until') || 0)) return '';
    } catch (e) { return ''; }
    const days = this._backupDays();
    if (days !== null && days < 7) return '';
    const title = days === null ? '还没备份过' : `已经 ${days} 天没备份了`;
    return `<div class="backupbar" onclick="App.go('settings')">
      <div class="bb-text"><b>${title}</b><span>数据只在这台浏览器里，清缓存就没了</span></div>
      <div class="bb-act">
        <button class="btn ghost" onclick="event.stopPropagation();App.snoozeBackup()">3 天后再提醒</button>
        <span class="bb-go">去备份 ›</span>
      </div>
    </div>`;
  },

  snoozeBackup() {
    try { localStorage.setItem('backup_snooze_until', String(Date.now() + 3 * 86400000)); } catch (e) { /* 隐私模式就让它一直提醒 */ }
    U.toast('3 天后再提醒');
    this.render();
  },

  viewHome() {
    const qs = this.state.questions;
    const month = U.today().slice(0, 7);
    const thisMonth = qs.filter(q => (q.date || '').startsWith(month));
    const mastered = qs.filter(q => q.status === 'mastered');
    const due = this.dueList();

    if (!this.state.students.length) {
      return `
      <div class="empty">
        <div class="big">◔</div>
        <p>先建一个学生，然后就能拍卷录题了</p>
        <button class="btn primary lg" onclick="App.openStudentForm()">添加第一个学生</button>
        <button class="btn ghost" style="margin-top:10px" onclick="App.go('guide')">第一次用？先看 3 分钟说明</button>
      </div>`;
    }

    const recent = qs.slice(0, 4);
    const today = new Date();
    const todayWd = today.getDay();
    const todayStu = this.state.students.filter(s => this._lessonEvents(s, 0).some(e => !e.skipped));
    const briefRows = todayStu.map(s => {
      const b = this._brief(s);
      const ev = this._lessonEvents(s, 0).find(e => !e.skipped);
      const top = b.weak[0];
      const left = this._lessonLeft(s);
      const leftTxt = left !== null && left <= 2 ? ` · <span class="lowlesson">${this._lessonLeftText(s)}</span>` : '';
      return `<div class="row" onclick="App.viewStudent('${s.id}')">
        <div class="avatar">${U.esc(s.name.slice(-2))}</div>
        <div class="main">
          <div class="t">${U.esc(s.name)}<em class="when">${ev ? U.esc(this._timeRange(ev.startTime, ev.endTime)) : ''}</em></div>
          <div class="s">复习 ${b.due.length} 道${top ? ' · 最弱 ' + U.esc(top.name) : ' · 暂无弱项'}${leftTxt}</div>
        </div>
        <div class="arrow">›</div>
      </div>`;
    }).join('');

    return `
      ${this._backupBanner()}

      ${todayStu.length ? `
      <div class="section-t">今天要见 · 周${U.weekdayName(todayWd)}</div>
      <div class="card" style="margin-bottom:12px">${briefRows}</div>` : ''}

      ${due.length ? `
      <div class="duecard" onclick="App.startReview()">
        <div>
          <div class="due-num">${due.length}</div>
          <div class="due-t">道错题今天该复习了</div>
        </div>
        <div class="due-go">开始 ›</div>
      </div>` : ''}

      <div class="grid3" style="margin-bottom:12px">
        <div class="metric"><b>${qs.filter(q => q.status !== 'mastered').length}</b><span>待攻克</span></div>
        <div class="metric"><b>${thisMonth.length}</b><span>本月新增</span></div>
        <div class="metric"><b>${mastered.length}</b><span>已掌握</span></div>
      </div>

      <button class="btn primary lg block" style="margin-bottom:10px" onclick="App.go('capture')">拍一整卷，开始识别</button>
      <div class="grid2" style="margin-bottom:10px">
        <button class="btn block" onclick="App.go('stats')">学情看板</button>
        <button class="btn block" onclick="App.go('report')">家长周报</button>
      </div>

      <div class="section-t">最近录的错题</div>
      <div class="card">
        ${recent.length ? recent.map(q => this.wqItem(q)).join('') : '<p style="color:var(--sub);font-size:13px;margin:0">还没有错题，去拍一张卷子</p>'}
      </div>`;
  },

  /* ---------- 录题 ---------- */
  viewCapture() {
    const s = this.state;
    if (s.parsing) {
      return `<div class="loading">
        <div class="spin"></div>
        <div>AI 正在拆卷…<br><span style="font-size:12px">认卷头 · 切题目 · 判对错 · 对考点 · 定位坐标</span></div>
        <div id="parsingNote" style="font-size:13px;color:var(--primary);margin-top:10px;min-height:18px">${U.esc(s.parsingNote || '')}</div>
        <button class="btn" style="margin-top:16px" onclick="App.cancelRecognizeRun()">取消</button>
        <p style="font-size:12px;color:var(--sub);margin-top:10px;max-width:260px;line-height:1.6">网络卡住可以点取消，已经认完的几张会保留</p>
      </div>`;
    }
    if (s.results.length) return this.viewConfirm();

    return `
      ${!s.students.length ? `
      <div class="warnbar">
        <div style="flex:1">
          <div style="font-size:14px;font-weight:500">还没有学生</div>
          <div style="font-size:12px;color:var(--sub);margin-top:2px">识别出来的错题要挂到学生名下，先建一个</div>
        </div>
        <button class="btn primary" style="padding:8px 14px;font-size:14px" onclick="App.openStudentForm()">添加</button>
      </div>` : ''}
      ${s.students.length ? this._captureStudentPicker() : ''}
      <div class="dropzone" onclick="App.pickImages()">
        <div style="font-size:30px;opacity:.4;margin-bottom:8px">＋</div>
        <div style="font-size:15px;color:var(--text);font-weight:500">拍照或选图</div>
        <div style="font-size:12px;margin-top:4px">一页一张，平铺别压阴影，能连选多张</div>
      </div>
      <input type="file" id="fileInput" accept="image/*" multiple style="display:none" onchange="App.onFiles(event)">

      ${s.shots.length ? `
        <div class="section-t">已选 ${s.shots.length} 张</div>
        <div class="shots">
          ${s.shots.map((d, i) => `<div class="shot"><img src="${d}"><div class="x" onclick="App.removeShot(${i})">×</div></div>`).join('')}
        </div>
        <div style="margin-top:14px">
          <button class="btn primary lg block" onclick="App.runRecognize()">开始识别（${s.shots.length} 张）</button>
        </div>` : ''}

      <div class="card" style="margin-top:16px">
        <p class="card-t">识别能力</p>
        <p style="font-size:13px;color:var(--sub);margin:0">${AI.ready()
          ? '已接入 <span class="tag ok">' + U.esc(AI.cfg().model) + '</span>，会同时给出每题的位置框，入库存的就是单题裁图'
          : '未接入模型，识别返回示例数据。到<a href="#settings" onclick="App.go(\'settings\')">设置</a>里填一个 API Key 就能自动拆卷、自动裁图。'}</p>
      </div>`;
  },

  /** 拍照前先选学生：知道年级就能只喂该年级 40~50 个考点，比整个学段 231 个准得多 */
  _captureStudentPicker() {
    const s = this.state;
    const sel = s.captureStudentId;
    const stu = s.students.find(x => x.id === sel);
    const junior = s.students.filter(x => !GRADES_SENIOR.includes(x.grade));
    const senior = s.students.filter(x => GRADES_SENIOR.includes(x.grade));
    const opt = arr => arr.map(x => `<option value="${x.id}" ${sel === x.id ? 'selected' : ''}>${U.esc(x.name)} · ${U.esc(x.grade)}</option>`).join('');
    const poolSize = stu ? kpByGrade(stu.grade).length : 0;
    return `
      <div class="card" style="padding:12px;margin-bottom:12px">
        <div style="font-size:12px;color:var(--sub);margin-bottom:7px">这张卷是谁的</div>
        <select class="input" onchange="App.setCaptureStudent(this.value)">
          <option value="">— 不指定，按全班学段猜 —</option>
          ${junior.length ? `<optgroup label="初中">${opt(junior)}</optgroup>` : ''}
          ${senior.length ? `<optgroup label="高中">${opt(senior)}</optgroup>` : ''}
        </select>
        <p style="font-size:12px;color:var(--sub);margin:8px 0 0;line-height:1.55">${stu
          ? `已选 <b style="color:var(--text)">${U.esc(stu.name)}</b>（${U.esc(stu.grade)}），只喂这 ${poolSize} 个考点`
          : '不选也能认，但候选考点是整个学段（初中 231 个），标签容易打偏'}</p>
      </div>`;
  },

  setCaptureStudent(v) {
    this.state.captureStudentId = v;
    this.render();
  },

  pickImages() { document.getElementById('fileInput').click(); },

  async onFiles(e) {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    try {
      for (const f of files) this.state.shots.push(await U.compressImage(f));
      this.render();
    } catch (err) { U.toast(err.message, 'err'); }
  },

  removeShot(i) { this.state.shots.splice(i, 1); this.render(); },

  /** 一张卷子最终算给哪个学生：手动选的 > 卷头姓名匹配 > 卷头没读出名字且库里只有一个人时默认他 */
  _resolvedSid(r) {
    if (r._studentId) return r._studentId;
    const m = r.studentName ? this.matchStudent(r.studentName) : null;
    if (m && m.id) return m.id;
    // 卷头明明读出了名字、但名单里对不上，就不猜了——归错学生比让老师多点一下糟糕得多
    if (!r.studentName && this.state.students.length === 1) return this.state.students[0].id;
    return '';
  },

  /** 识别结果的一句话说明 */
  _countLine(qs) {
    if (!qs.length) return '识别出 0 道题';
    const right = qs.filter(q => q._aiRight).length;
    return `识别出 ${qs.length} 道题` + (right ? `（其中 ${right} 道 AI 判为做对）` : '');
  },

  /** 单个学生属于哪个学段：'j' / 's' */
  _stageOf(stu) {
    return (stu && GRADES_SENIOR.includes(stu.grade)) ? 's' : 'j';
  },

  /** 全班学段：学生都同段就给该段，混着不同学段就返回 null（交给 AI 自己判） */
  _classStage() {
    const gs = this.state.students.map(s => s.grade).filter(Boolean);
    if (!gs.length) return null;
    const hasJ = gs.some(g => !GRADES_SENIOR.includes(g));
    const hasS = gs.some(g => GRADES_SENIOR.includes(g));
    if (hasJ && hasS) return null;
    return hasS ? 's' : 'j';
  },

  /**
   * 排课模式：dates=按具体日期，weekly=每周固定，none=不固定。
   * 老数据没有 lessonMode 时，根据 lessons / lessonWeekday 自动兼容。
   */
  _lessonMode(stu) {
    if (!stu) return 'none';
    if (['dates', 'weekly', 'none'].includes(stu.lessonMode)) return stu.lessonMode;
    if (Array.isArray(stu.lessons) && stu.lessons.length) return 'dates';
    return typeof stu.lessonWeekday === 'number' && stu.lessonWeekday >= 0 ? 'weekly' : 'none';
  },

  _normalizeLessons(lessons) {
    const map = new Map();
    (Array.isArray(lessons) ? lessons : []).forEach(item => {
      const date = String(item?.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      const [y, m, d] = date.split('-').map(Number);
      const parsed = new Date(y, m - 1, d);
      if (U.dateStr(parsed) !== date) return;
      const startTime = String(item?.startTime || item?.time || '');
      const endTime = String(item?.endTime || '');
      map.set(date, { date, startTime, endTime, time: startTime });
    });
    return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  },

  _timeRange(start, end) {
    if (start && end) return `${start}–${end}`;
    if (start) return start;
    if (end) return `结束 ${end}`;
    return '时间未定';
  },

  /** 返回 fromDate 起 days 天内的真实上课日；默认从今天开始，days=0 只返回当天 */
  _lessonEvents(stu, days = 30, fromDate = null) {
    if (!stu || this._lessonMode(stu) === 'none') return [];
    const start = fromDate ? new Date(fromDate) : new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + days);
    const startStr = U.dateStr(start);
    const endStr = U.dateStr(end);
    const out = [];

    if (this._lessonMode(stu) === 'dates') {
      this._normalizeLessons(stu.lessons).forEach(l => {
        if (l.date < startStr || l.date > endStr) return;
        const mark = this._lessonMark(stu, l.date);
        out.push({ ...l, source: '单次', mark, skipped: mark === 'skip' });
      });
      return out.sort((a, b) => (a.startTime || '99:99').localeCompare(b.startTime || '99:99') || a.date.localeCompare(b.date));
    }

    const wd = Number(stu.lessonWeekday);
    if (!Number.isInteger(wd) || wd < 0) return [];
    for (let i = 0; i <= days; i++) {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      if (d.getDay() !== wd) continue;
      const dateStr = U.dateStr(d);
      const mark = this._lessonMark(stu, dateStr);
      out.push({
        date: dateStr,
        startTime: stu.lessonTime || '',
        endTime: stu.lessonEndTime || '',
        time: stu.lessonTime || '',
        source: '每周',
        mark,
        skipped: mark === 'skip'
      });
    }
    return out;
  },

  _hasFutureLesson(stu) {
    const mode = this._lessonMode(stu);
    if (mode === 'weekly') {
      const wd = stu?.lessonWeekday;
      return wd != null && wd !== '' && Number.isInteger(Number(wd)) && Number(wd) >= 0;
    }
    if (mode === 'dates') {
      return this._normalizeLessons(stu?.lessons).some(l => l.date > U.today() && this._lessonMark(stu, l.date) !== 'skip');
    }
    return false;
  },

  /** 到某一天为止，这个学生有几道题该复习（含逾期没做的）。课表上每节课显示的是这一天的数 */
  _dueOn(stu, dateStr) {
    return this.state.questions.filter(q =>
      q.studentId === stu.id && q.status !== 'mastered' && (q.nextReview || '') <= dateStr
    ).length;
  },

  /** 某天这节课的考勤：done 已上 / skip 请假 / '' 还没处理 */
  _lessonMark(stu, date) {
    const m = stu && stu.lessonMarks;
    return m && typeof m === 'object' ? (m[date] || '') : '';
  },

  /** 课时余量。没设总课时返回 null，调用方据此决定要不要显示 */
  _lessonLeft(stu) {
    const total = Number(stu?.lessonTotal) || 0;
    if (total <= 0) return null;
    const used = Math.max(0, Number(stu?.lessonUsed) || 0);
    return total - used;
  },

  _lessonLeftText(stu) {
    const left = this._lessonLeft(stu);
    if (left === null) return '';
    if (left > 0) return `剩 ${left} 次`;
    if (left === 0) return '课时用完';
    return `超 ${-left} 次`;
  },

  /** 课时扣减/请假：同一节课再点一次就是取消。已上的次数按 lessonUsed 走，marks 只负责状态显示 */
  async markLesson(stuId, date, mark) {
    const stu = this.state.students.find(s => s.id === stuId);
    if (!stu) return;
    const marks = Object.assign({}, stu.lessonMarks || {});
    const cur = marks[date] || '';
    let used = Math.max(0, Number(stu.lessonUsed) || 0);
    if (cur === 'done') used = Math.max(0, used - 1);
    if (cur === mark) {
      delete marks[date];
    } else {
      marks[date] = mark;
      if (mark === 'done') used++;
    }
    stu.lessonMarks = marks;
    stu.lessonUsed = used;
    await DB.put('students', stu);
    this.render();
    const left = this._lessonLeft(stu);
    if (cur === mark) U.toast('已取消');
    else if (mark === 'done') U.toast(left !== null ? (left > 0 ? `已记一次，还剩 ${left} 次` : '已记一次，课时用完了') : '已记一次');
    else U.toast('已标为这次不上，复习顺延到下次课');
  },

  tapMark(ev, stuId, date, mark) {
    if (ev) ev.stopPropagation();
    this.markLesson(stuId, date, mark);
  },

  tapReview(ev, stuId) {
    if (ev) ev.stopPropagation();
    this.reviewFor(stuId);
  },


  _dueLine(n, isToday) {
    if (!n) return '没有到期的复习题';
    return isToday ? `今天到期 ${n} 道` : `当天到期 ${n} 道`;
  },

  _scheduleText(stu) {
    const mode = this._lessonMode(stu);
    if (mode === 'weekly') {
      const wd = Number(stu.lessonWeekday);
      if (!Number.isInteger(wd) || wd < 0) return '未设上课时间';
      return `每周${U.weekdayName(wd)}上课 ${this._timeRange(stu.lessonTime, stu.lessonEndTime)}`;
    }
    const next = this._normalizeLessons(stu?.lessons).find(l => l.date > U.today() && this._lessonMark(stu, l.date) !== 'skip');
    if (next) return `下次 ${U.fmtDate(next.date)} ${this._timeRange(next.startTime, next.endTime)}`;
    return mode === 'dates' ? '未排后续上课日' : '未设上课时间';
  },

  /**
   * 下次复习日期：优先排到学生下一次真实上课日。
   * 具体日期模式取未来第一个日期；每周固定模式取下一个星期几。
   * 没有后续课表时才退回 1/3/7/15/30 天。
   */
  _nextReviewFor(stu, stage = 0) {
    const mode = this._lessonMode(stu);
    if (mode === 'dates') {
      const next = this._normalizeLessons(stu.lessons).find(l => l.date > U.today() && this._lessonMark(stu, l.date) !== 'skip');
      if (next) return next.date;
    } else if (mode === 'weekly') {
      const wd = Number(stu.lessonWeekday);
      if (Number.isInteger(wd) && wd >= 0) {
        let next = U.nextWeekday(wd);
        // 学生请假那次不上，就顺延到再下一次同一天
        for (let i = 0; i < 8 && this._lessonMark(stu, next) === 'skip'; i++) {
          const [y, m, d] = next.split('-').map(Number);
          next = U.dateStr(new Date(y, m - 1, d + 7));
        }
        return next;
      }
    }
    return U.addDays(REVIEW_GAPS[Math.min(stage, REVIEW_GAPS.length - 1)]);
  },

  async runRecognize() {
    const shots = this.state.shots.slice();
    if (!shots.length) return;
    this._abort = new AbortController();
    const signal = this._abort.signal;
    this.state.parsing = true;
    this.state.parsingNote = '';
    this.render();
    const names = this.state.students.map(s => s.name);
    // 拍照前指定了学生，就按他的年级喂考点；没指定才退回全班学段
    const capStu = this.state.students.find(s => s.id === this.state.captureStudentId) || null;
    const stage = capStu ? this._stageOf(capStu) : this._classStage();
    const grade = capStu ? capStu.grade : null;
    const fallbackGrade = capStu?.grade || this.state.students[0]?.grade || '八上';
    const out = new Array(shots.length).fill(null);
    let finished = 0;
    let cancelled = false;
    try {
      // 串行认 20 张要等一分多钟。3 路并发压到三分之一，
      // 再往上会被浏览器的同域名连接数限制卡住，反而更慢。
      const LIMIT = Math.min(3, shots.length);
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          if (signal.aborted) return;
          const i = cursor++;
          if (i >= shots.length) return;
          const img = shots[i];
          let r;
          try {
            r = await AI.recognize(img, { stage, studentNames: names, grade, signal });
          } catch (err) {
            if (err.cancelled) return;
            r = { studentName: '', questions: [], _error: err.message };
          }
          // 逐题裁图
          const qs = (r.questions || []);
          await Promise.all(qs.map(async q => {
            q._crop = q.bbox ? await Crop.byBox(img, q.bbox) : null;
          }));
          // 手动选的优先，其次看卷头姓名能不能对上，省得老师逐张选
          const matched = r.studentName ? this.matchStudent(r.studentName) : null;
          const bind = capStu || matched;
          out[i] = Object.assign(
            { image: img, grade: bind?.grade || fallbackGrade, _studentId: bind?.id || '' },
            r
          );
          finished++;
          this._setParsingNote(`已完成 ${finished} / ${shots.length} 张`);
        }
      };
      await Promise.all(Array.from({ length: LIMIT }, worker));
      this.state.results = out.filter(Boolean);
      cancelled = signal.aborted;
    } finally {
      this.state.parsing = false;
      this._abort = null;
      this.state.parsingNote = '';
      if (cancelled) {
        const n = (this.state.results || []).length;
        U.toast(n
          ? `已取消，前面 ${n} 张的识别结果留着，可以直接确认入库`
          : '已取消，这次没有识别结果', n ? 'ok' : '');
      }
      this.render();
    }
  },

  /** 只改进度文字，不整页重绘，避免识别过程中闪烁 */
  _setParsingNote(text) {
    const el = document.getElementById('parsingNote');
    if (el) el.textContent = text;
  },

  cancelRecognizeRun() {
    if (this._abort) this._abort.abort();
  },

  viewConfirm() {
    const st = this.state;
    const rows = st.results.map((r, ri) => {
      const matched = this.matchStudent(r.studentName);
      const sid = r._studentId || matched?.id || '';
      const stu = st.students.find(s => s.id === sid);
      const grade = stu?.grade || r.grade;
      // 带着原始下标一起筛。原来用筛选后的下标去改错因，
      // 一旦剔除过一道题，后面所有题的下标就整体错位，点 A 改到 B 上。
      const list = (r.questions || [])
        .map((q, oi) => ({ q, oi }))
        .filter(x => x.q.wrong !== false);
      const junior = st.students.filter(s => !GRADES_SENIOR.includes(s.grade));
      const senior = st.students.filter(s => GRADES_SENIOR.includes(s.grade));
      const err = r._error ? `<div class="tag red" style="margin-bottom:8px;display:inline-block">识别失败：${U.esc(r._error)}</div>` : '';

      return `
      <div class="card" data-ri="${ri}">
        <div style="display:flex;gap:10px;margin-bottom:12px;align-items:center">
          <img src="${r.image}" style="width:44px;height:56px;object-fit:cover;border-radius:6px;border:1px solid var(--line);flex:none">
          <div style="flex:1;min-width:0">
            ${err}
            ${st.students.length ? `
            <select class="input" style="padding:9px 10px" onchange="App.setResultStudent(${ri}, this.value)">
              <option value="">— 这张是谁的 —</option>
              ${junior.length ? `<optgroup label="初中">${junior.map(s => `<option value="${s.id}" ${sid === s.id ? 'selected' : ''}>${U.esc(s.name)} · ${U.esc(s.grade)}</option>`).join('')}</optgroup>` : ''}
              ${senior.length ? `<optgroup label="高中">${senior.map(s => `<option value="${s.id}" ${sid === s.id ? 'selected' : ''}>${U.esc(s.name)} · ${U.esc(s.grade)}</option>`).join('')}</optgroup>` : ''}
            </select>`
            : `<button class="btn primary block" onclick="App.openStudentForm()">还没有学生，先添加一个 →</button>`}
          </div>
        </div>
        <div style="font-size:12px;color:var(--sub);margin-bottom:10px">
          ${r._mock ? '<span class="tag warn">示例数据</span> ' : ''}${this._countLine(list.map(x => x.q))}
          ${r.studentName && !matched ? ` · 卷头写着「${U.esc(r.studentName)}」` : ''}
        </div>

        ${list.length ? list.map(({ q, oi }) => {
          const kp = q._kp || findKP(q.kp);
          return `
          <div class="qcard" id="qc-${ri}-${oi}">
            <div class="croprow">
              <div class="cropbox ${q._crop ? 'cropped' : ''}" onclick="App.reframe(${ri},${oi})">
                ${q._crop ? `<img src="${q._crop}">` : '<span>识别没给位置，点这里手动框选</span>'}
              </div>
              <div class="cropinfo">
                <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">
                  <span class="no">第 ${U.esc(q.no || '?')} 题</span>
                  <span class="tag red">错</span>
                  ${q._aiRight ? '<span class="tag">AI 判为做对</span>' : ''}
                </div>
                <div class="stem">${U.esc(q.stem || '（无摘要）')}</div>
              </div>
            </div>
            <select class="input" style="font-size:13px;padding:8px 10px;margin:8px 0" onchange="App.setKP(${ri},${oi},this.value)">
              <option value="">— 选考点 —</option>
              ${this.kpOptions(kp?.id, grade)}
            </select>
            <div class="qops">
              <details class="reasonbox">
                <summary>${q.reason ? `错因：${U.esc(q.reason)}` : '选错因'}</summary>
                <div class="ops">
                  ${AI.REASONS.map(x => `<button class="chip ${q.reason === x ? 'on red' : ''}" data-reason="${x}" onclick="App.setReason(${ri},${oi},'${x}')">${x}</button>`).join('')}
                </div>
              </details>
              <button class="chip" onclick="App.dropQuestion(${ri},${oi})">不是错题</button>
            </div>
          </div>`;
        }).join('') : `
          <div class="emptymini">
            <p style="margin:0 0 4px;font-size:14px;color:var(--text)">这张没识别出错题</p>
            <p style="margin:0 0 12px;font-size:12px;color:var(--sub);line-height:1.6">${r._error ? U.esc(r._error) : 'AI 没在卷面上找到红叉、扣分或未作答的痕迹。这张卷子如果确实全对，就不用录；想把整张的题都收进来，点下面那个。'}</p>
            <div style="display:flex;gap:8px;margin-bottom:8px">
              <button class="btn" style="flex:1" onclick="App.retryOne(${ri})">重新识别</button>
              <button class="btn" style="flex:1" onclick="App.manualAdd(${ri})">手动加一道</button>
            </div>
            <button class="btn primary block" onclick="App.recognizeAll(${ri})">整卷录进来 · 不看红叉，把每道题都列出来</button>
          </div>`}
      </div>`;
    }).join('');

    return `
      ${rows}
      <div id="confirmFooter">${this._confirmFooter()}</div>
      <p style="font-size:12px;color:var(--sub);text-align:center;margin-top:12px">点题目小图可以重新框选。AI 只给建议，考点和错因随时能改</p>`;
  },

  /** 确认台底部的入库按钮，单独抽出来是为了局部刷新时不用重建整页 */
  _confirmFooter() {
    const st = this.state;
    const totalQ = st.results.reduce((n, r) => n + ((r.questions || []).filter(q => q.wrong !== false).length), 0);
    const noStudent = st.results.some(r => !this._resolvedSid(r));
    return `
      <div style="display:flex;gap:10px;margin-top:4px">
        <button class="btn" style="flex:1" onclick="App.cancelRecognize()">重来</button>
        ${totalQ
          ? `<button class="btn primary" style="flex:2" onclick="App.saveResults()">确认入库 ${totalQ} 道</button>`
          : `<button class="btn primary" style="flex:2;opacity:.45" disabled>没有可入库的题</button>`}
      </div>
      ${totalQ && noStudent ? '<p style="font-size:12px;color:var(--danger,#d33);text-align:center;margin-top:8px">还有卷子没选学生，点上面的下拉框选一下</p>' : ''}
      ${totalQ ? '<button class="btn ghost block" style="margin-top:8px;font-size:13px" onclick="App.pushToDesktop()">手机拍的在电脑上收 · 传到电脑</button>' : ''}`;
  },

  _refreshConfirmFooter() {
    const box = document.getElementById('confirmFooter');
    if (box) box.innerHTML = this._confirmFooter();
  },

  kpOptions(selectedId, grade) {
    let pool = grade ? kpByGrade(grade) : KP_LIST;
    if (grade && grade !== '高三') {
      // 同年级优先，另外附上同学段其它年级，防止跨册用错
      const stage = gradeStage(grade);
      const others = KP_LIST.filter(k => (k.stage === 's') === (stage === 'senior') && k.grade !== grade);
      pool = pool.concat(others);
    }
    let html = '', lastChapter = '';
    pool.forEach(k => {
      if (k.chapter !== lastChapter) {
        if (lastChapter) html += '</optgroup>';
        html += `<optgroup label="${U.esc(k.grade)} · ${U.esc(k.chapter)}">`;
        lastChapter = k.chapter;
      }
      html += `<option value="${k.id}" ${k.id === selectedId ? 'selected' : ''}>${U.esc(k.name)}</option>`;
    });
    return html + (lastChapter ? '</optgroup>' : '');
  },

  matchStudent(name) {
    if (!name) return null;
    const n = String(name).replace(/\s/g, '');
    let hit = this.state.students.find(s => s.name === n);
    if (hit) return hit;
    hit = this.state.students.find(s => n.includes(s.name) || s.name.includes(n));
    return hit || null;
  },

  setResultStudent(ri, sid) {
    this.state.results[ri]._studentId = sid;
    const stu = this.state.students.find(s => s.id === sid);
    if (stu) this.state.results[ri].grade = stu.grade;
    this.render();
  },

  setKP(ri, qi, kpId) {
    this.state.results[ri].questions[qi]._kp = kpById(kpId);
  },

  setReason(ri, oi, reason) {
    const q = this.state.results[ri].questions[oi];
    if (!q) return;
    q.reason = q.reason === reason ? '' : reason;
    // 只翻这一题按钮的样式。整页重绘会把二十张裁图全部重建、重新解码，明显卡一下
    const card = document.getElementById(`qc-${ri}-${oi}`);
    if (!card) return this.render();
    card.querySelectorAll('.chip[data-reason]').forEach(b => {
      const on = b.dataset.reason === q.reason;
      b.classList.toggle('on', on);
      b.classList.toggle('red', on);
    });
    // 折叠着的时候让标题直接显示选了什么，不用展开也能看
    const sum = card.querySelector('.reasonbox summary');
    if (sum) sum.textContent = q.reason ? `错因：${q.reason}` : '选错因';
  },

  dropQuestion(ri, oi) {
    const r = this.state.results[ri];
    if (!r || !r.questions[oi]) return;
    r.questions[oi].wrong = false;
    const card = document.getElementById(`qc-${ri}-${oi}`);
    if (card) card.remove();
    // 这张卷的题全剔掉了，得走一次整页重绘才能显示「这张没识别出错题」的空态
    if (!(r.questions || []).some(x => x.wrong !== false)) return this.render();
    this._refreshConfirmFooter();
  },

  /** 重新框选单题 */
  reframe(ri, qi) {
    const r = this.state.results[ri];
    Crop.manual(r.image, (cropped) => {
      r.questions[qi]._crop = cropped;
      this.render();
    });
  },

  /** 单张重识别 */
  async retryOne(ri) {
    const r = this.state.results[ri];
    if (!r) return;
    this.state.parsing = true;
    this.render();
    try {
      const stu = this.state.students.find(s => s.id === r._studentId)
        || this.state.students.find(s => s.id === this.state.captureStudentId);
      const res = await AI.recognize(r.image, {
        stage: stu ? this._stageOf(stu) : this._classStage(),
        grade: stu ? stu.grade : null,
        studentNames: this.state.students.map(s => s.name)
      });
      const qs = res.questions || [];
      await Promise.all(qs.map(async q => {
        q._crop = q.bbox ? await Crop.byBox(r.image, q.bbox) : null;
      }));
      this.state.results[ri] = Object.assign({}, r, res, {
        image: r.image, _studentId: r._studentId, questions: qs
      });
      U.toast(qs.length ? `识别出 ${qs.length} 道` : '还是没认出来，可以手动加');
    } catch (e) {
      U.toast(e.message, 'err');
    } finally {
      this.state.parsing = false;
      this.render();
    }
  },

  /** 整卷录入：不管有没有红叉，把卷面上每道题都列出来（用于整份作业都要收的情况） */
  async recognizeAll(ri) {
    const r = this.state.results[ri];
    if (!r) return;
    this.state.parsing = true;
    this.render();
    try {
      const stu = this.state.students.find(s => s.id === r._studentId)
        || this.state.students.find(s => s.id === this.state.captureStudentId);
      const res = await AI.recognize(r.image, {
        stage: stu ? this._stageOf(stu) : this._classStage(),
        grade: stu ? stu.grade : null,
        studentNames: this.state.students.map(s => s.name),
        all: true
      });
      const qs = res.questions || [];
      await Promise.all(qs.map(async q => {
        q._crop = q.bbox ? await Crop.byBox(r.image, q.bbox) : null;
      }));
      // 整卷模式下 AI 判为做对的题也先收进来，标个角标，老师可以逐题剔除
      qs.forEach(q => {
        if (q.wrong === false) { q._aiRight = true; q.wrong = true; }
      });
      this.state.results[ri] = Object.assign({}, r, res, {
        image: r.image, _studentId: r._studentId, questions: qs
      });
      U.toast(qs.length ? `列出 ${qs.length} 道题，可以逐题剔除` : '整卷也没认出来，只能手动加', qs.length ? 'ok' : 'err');
    } catch (e) {
      U.toast(e.message, 'err');
    } finally {
      this.state.parsing = false;
      this.render();
    }
  },

  /** 手动加一道（AI 认不出来时的兜底） */
  manualAdd(ri) {
    const r = this.state.results[ri];
    if (!r) return;
    this._pendingCrop = null;
    this._pendingReason = '';
    this.modal(`
      <h3>手动加一道</h3>
      <p class="sheet-sub">AI 认不出来的，你自己框一道，照样入库</p>
      <div class="field"><label>题号</label>
        <input class="input" id="mq-no" placeholder="比如 7" inputmode="numeric"></div>
      <div class="field"><label>题目图</label>
        <div class="cropbox" id="mq-box" style="height:110px" onclick="App.pickFromPaper(${ri})">
          <span>点这里，从卷子上框出这道题</span>
        </div>
      </div>
      <div class="field"><label>考点</label>
        <select class="input" id="mq-kp">${this.kpOptions(null, r.grade)}</select></div>
      <div class="field"><label>错因</label>
        <div class="ops" id="mq-reasons">
          ${AI.REASONS.map(x => `<button class="chip" data-r="${x}" onclick="App.pickReason(this)">${x}</button>`).join('')}
        </div>
      </div>
      <div style="display:flex;gap:10px;margin-top:18px">
        <button class="btn" style="flex:1" onclick="App.closeModal()">取消</button>
        <button class="btn primary" style="flex:1" onclick="App.doManualAdd(${ri})">加进去</button>
      </div>`);
  },

  pickFromPaper(ri) {
    const r = this.state.results[ri];
    Crop.manual(r.image, (cropped) => {
      this._pendingCrop = cropped;
      const box = document.getElementById('mq-box');
      if (box) {
        box.className = 'cropbox cropped';
        box.innerHTML = `<img src="${cropped}">`;
      }
    });
  },

  pickReason(el) {
    const all = el.parentElement.querySelectorAll('.chip');
    all.forEach(c => c.classList.remove('on', 'red'));
    if (this._pendingReason === el.dataset.r) {
      this._pendingReason = '';
    } else {
      this._pendingReason = el.dataset.r;
      el.classList.add('on', 'red');
    }
  },

  doManualAdd(ri) {
    const no = document.getElementById('mq-no').value.trim();
    const kpId = document.getElementById('mq-kp').value;
    if (!no) { U.toast('填个题号', 'err'); return; }
    if (!kpId) { U.toast('选个考点', 'err'); return; }
    const kp = kpById(kpId);
    const r = this.state.results[ri];
    if (!r.questions) r.questions = [];
    r.questions.push({
      no, wrong: true, kp: kp.name, reason: this._pendingReason,
      stem: '手动录入', _crop: this._pendingCrop, _kp: kp
    });
    this.closeModal();
    this.render();
    U.toast('已加入，选好学生后一起入库');
  },

  cancelRecognize() {
    this.state.results = [];
    this.state.shots = [];
    this.render();
  },

  async saveResults() {
    const st = this.state;
    let saved = 0, skipped = 0;
    const batch = [];
    const papers = [];

    for (const r of st.results) {
      const sid = this._resolvedSid(r);
      const stu = st.students.find(s => s.id === sid);
      const qs = (r.questions || []).filter(q => q.wrong !== false);
      if (!stu || !qs.length) { skipped += qs.length; continue; }
      // 整卷原图一张卷只存一份，同卷的题共用 paperId。
      // 原来每题都复制一份 fullImage，一张卷 15 题就把整卷图存 15 遍。
      const paperId = r.image ? U.uid('p') : '';
      if (paperId) papers.push({ id: paperId, image: r.image, createdAt: Date.now() });
      for (const q of qs) {
        const kp = q._kp || findKP(q.kp);
        batch.push({
          id: U.uid('q'),
          studentId: stu.id, studentName: stu.name, grade: stu.grade,
          kpId: kp?.id || '', kpName: kp?.name || (q.kp || '未分类'), chapter: kp?.chapter || '',
          image: q._crop || r.image,
          paperId,
          no: q.no || '', stem: q.stem || '',
          // 完整题干与答案：变式题、重做卷答案页、家长反馈都靠它，
          // 只存 40 字摘要的话下游全是残的
          stemFull: q.stemFull || '', answer: q.answer || '',
          solution: q.solution || '', difficulty: Number(q.difficulty) || 0,
          reason: q.reason || '',
          status: 'new', wrongCount: 1, source: '作业',
          stage: 0, nextReview: this._nextReviewFor(stu, 0),
          date: U.today(), createdAt: Date.now(),
          reviewLog: [], variants: []
        });
        saved++;
      }
    }
    if (!batch.length) {
      const noQ = st.results.every(r => !(r.questions || []).filter(q => q.wrong !== false).length);
      const noStu = st.results.some(r => !this._resolvedSid(r));
      U.toast(
        noQ ? '这张卷子还没有可入库的题，先点「整卷录进来」或「手动加一道」'
          : noStu ? '请先给这张卷子选一个学生'
          : '没有可入库的题',
        'err'
      );
      return;
    }
    if (papers.length) await DB.bulk('papers', papers);
    await DB.bulk('questions', batch);
    await this.reload();
    st.results = []; st.shots = [];
    U.toast(`已入库 ${saved} 道错题` + (skipped ? `，跳过 ${skipped} 道` : ''));
    this.go('home');
  },

  /* ---------- 手机 → 电脑直传 ----------
   * 依赖 serve.js 接收端。线上 GitHub Pages 没有后端，这两个动作会失败并提示，
   * 手机上想搬数据仍然走「加密仓库」那条路。
   */
  async pushToDesktop() {
    const st = this.state;
    const items = [];
    for (const r of st.results) {
      const sid = this._resolvedSid(r);
      const stu = st.students.find(s => s.id === sid);
      const qs = (r.questions || []).filter(q => q.wrong !== false);
      for (const q of qs) {
        const kp = q._kp || findKP(q.kp);
        items.push({
          id: U.uid('t'),
          studentId: stu?.id || '', studentName: stu?.name || r.studentName || '',
          grade: stu?.grade || r.grade || '',
          kpId: kp?.id || '', kpName: kp?.name || (q.kp || '未分类'), chapter: kp?.chapter || '',
          image: q._crop || '', paperImage: r.image || '',
          no: q.no || '', stem: q.stem || '', stemFull: q.stemFull || '',
          answer: q.answer || '', solution: q.solution || '',
          difficulty: Number(q.difficulty) || 0, reason: q.reason || ''
        });
      }
    }
    if (!items.length) { U.toast('没有可传的题', 'err'); return; }
    try {
      const res = await fetch('/api/inbox', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const out = await res.json();
      if (!out.ok) throw new Error(out.error || '服务端拒绝');
      U.toast(`已传到电脑，${items.length} 道。去电脑上点「收取」`);
    } catch (e) {
      U.toast('传不过去：电脑上的 serve.js 没在跑，或者手机不在同一个 WiFi', 'err');
    }
  },

  async pullFromPhone() {
    let data;
    try {
      const res = await fetch('/api/inbox', { headers: { 'Accept': 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      data = await res.json();
    } catch (e) {
      U.toast('连不上本机服务。先在电脑上跑 serve.js 再打开本页', 'err');
      return;
    }
    const items = (data && data.items) || [];
    if (!items.length) { U.toast('还没有手机传来的题'); return; }

    const st = this.state;
    const batch = [];
    const papers = [];
    const paperMap = new Map();
    let lost = 0, duplicate = 0;
    // 清收件箱那一下万一失败，下次再点「收取」也不能把同一道题塞两遍
    const seenTransfer = new Set(st.questions.map(q => q.transferId).filter(Boolean));

    for (const it of items) {
      if (it.id && seenTransfer.has(it.id)) { duplicate++; continue; }
      let stu = it.studentId ? st.students.find(s => s.id === it.studentId) : null;
      if (!stu && it.studentName) stu = this.matchStudent(it.studentName);
      if (!stu) { lost++; continue; }

      // 同一张卷的多道题共用一份整卷图
      let paperId = '';
      if (it.paperImage) {
        if (paperMap.has(it.paperImage)) paperId = paperMap.get(it.paperImage);
        else {
          paperId = U.uid('p');
          paperMap.set(it.paperImage, paperId);
          papers.push({ id: paperId, image: it.paperImage, createdAt: Date.now() });
        }
      }

      batch.push({
        id: U.uid('q'),
        transferId: it.id || '',
        studentId: stu.id, studentName: stu.name, grade: stu.grade,
        kpId: it.kpId || '', kpName: it.kpName || '未分类', chapter: it.chapter || '',
        image: it.image || it.paperImage || '', paperId,
        no: it.no || '', stem: it.stem || '', stemFull: it.stemFull || '',
        answer: it.answer || '', solution: it.solution || '',
        difficulty: Number(it.difficulty) || 0, reason: it.reason || '',
        status: 'new', wrongCount: 1, source: '手机',
        stage: 0, nextReview: this._nextReviewFor(stu, 0),
        date: U.today(), createdAt: Date.now(),
        reviewLog: [], variants: []
      });
      if (it.id) seenTransfer.add(it.id);
    }

    if (!batch.length) {
      if (duplicate) {
        try { await fetch('/api/inbox', { method: 'DELETE' }); } catch (e) { /* 下次再收仍然会去重 */ }
        U.toast('这些题已经收过了，没有重复入库');
        return;
      }
      U.toast(`收到 ${items.length} 道，但电脑上找不到对应学生（先建学生再收）`, 'err');
      return;
    }
    if (papers.length) await DB.bulk('papers', papers);
    await DB.bulk('questions', batch);
    try { await fetch('/api/inbox', { method: 'DELETE' }); } catch (e) { /* 清不掉下次重复收，靠 id 去重兜不住，提示一下 */ }
    await this.reload();
    U.toast(`收取 ${batch.length} 道`
      + (lost ? `，${lost} 道因找不到学生跳过` : '')
      + (duplicate ? `，${duplicate} 道已收过自动跳过` : ''));
    this.render();
  },

  /* ---------- 学生 ---------- */
  viewStudents() {
    const list = this.state.students;
    const junior = list.filter(s => !GRADES_SENIOR.includes(s.grade));
    const senior = list.filter(s => GRADES_SENIOR.includes(s.grade));
    const group = (title, arr) => arr.length ? `
      <div class="section-t">${title} · ${arr.length} 人</div>
      <div class="card">${arr.map(s => {
        const qs = this.state.questions.filter(q => q.studentId === s.id);
        const pend = qs.filter(q => q.status !== 'mastered').length;
        return `<div class="row" onclick="App.viewStudent('${s.id}')">
          <div class="avatar">${U.esc(s.name.slice(-2))}</div>
          <div class="main">
            <div class="t">${U.esc(s.name)}</div>
            <div class="s">${U.esc(s.grade)} · 错题 ${qs.length} · 待攻克 ${pend}</div>
          </div>
          <div class="arrow">›</div>
        </div>`;
      }).join('')}</div>` : '';

    return `
      <button class="btn primary block" style="margin-bottom:4px" onclick="App.openStudentForm()">添加学生</button>
      ${list.length ? group('初中', junior) + group('高中', senior)
        : '<div class="empty"><p>还没有学生</p></div>'}`;
  },

  /* ---------- 上课表 ---------- */
  /**
   * 按真实日期显示上课表，每次翻 7 天。
   * 具体日期和每周固定两种模式都汇入同一条时间线，临时加课无需改整个星期模板。
   */
  viewSchedule() {
    const st = this.state;
    if (!st.students.length) {
      return `<div class="empty"><div class="big">▦</div><p>先添加学生，再给他们排上课时间</p><button class="btn primary" onclick="App.openStudentForm()">添加学生</button></div>`;
    }

    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() + st.scheduleOffset * 7);
    const todayStr = U.today();
    const labels = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const dayIdx = Math.min(6, Math.max(0, Number(st.scheduleDay) || 0));
    const days = Array.from({ length: 7 }, (_, i) => {
      const date = new Date(start);
      date.setDate(start.getDate() + i);
      const dateStr = U.dateStr(date);
      const list = [];
      st.students.forEach(s => {
        const events = this._lessonEvents(s, 0, date).filter(e => e.date === dateStr);
        if (!events.length) return;
        const due = this._dueOn(s, dateStr);
        events.forEach(e => list.push({ stu: s, due, ...e }));
      });
      list.sort((a, b) => (a.startTime || '99:99').localeCompare(b.startTime || '99:99') || a.stu.name.localeCompare(b.stu.name, 'zh'));
      return { date, dateStr, label: labels[date.getDay()], isToday: dateStr === todayStr, list };
    });

    const unscheduled = st.students.filter(s => !this._hasFutureLesson(s));
    const lowLessons = st.students.filter(s => { const left = this._lessonLeft(s); return left !== null && left <= 2; });
    const total = st.students.length - unscheduled.length;
    const todayCount = st.students.filter(s => this._lessonEvents(s, 0).some(e => !e.skipped)).length;
    const rangeText = `${start.getMonth() + 1}/${start.getDate()} – ${days[6].date.getMonth() + 1}/${days[6].date.getDate()}`;
    const day = days[dayIdx];

    return `
      <div class="schedule-sum">
        <div><b>${total}</b><span>人已排课</span></div>
        <div><b>${unscheduled.length}</b><span>人未排后续课</span></div>
        <div><b>${todayCount}</b><span>今天要来</span></div>
      </div>
      <div class="schedule-tools">
        <button class="btn ghost" onclick="App.shiftSchedule(-1)">‹ 前 7 天</button>
        <b class="range-jump" onclick="App.shiftSchedule(${-st.scheduleOffset})" title="点一下回到本周">${rangeText}${st.scheduleOffset ? ' · 回本周' : ''}</b>
        <button class="btn ghost" onclick="App.shiftSchedule(1)">后 7 天 ›</button>
      </div>
      <div class="weekstrip">
        ${days.map((d, i) => `
          <button class="wsday ${i === dayIdx ? 'on' : ''} ${d.isToday ? 'today' : ''}" onclick="App.selectScheduleDay(${i})">
            <b>${d.isToday ? '今天' : d.label}</b>
            <span>${d.date.getMonth() + 1}/${d.date.getDate()}</span>
            <i class="${d.list.some(e => !e.skipped) ? 'has' : ''}"></i>
          </button>`).join('')}
      </div>
      <p class="hintline">点某天看当天安排；<b>✓</b> 记一次已上（扣课时），<b>⊘</b> 请假或停课，复习会顺延到下次。</p>

      <div class="daycard ${day.isToday ? 'today' : ''}">
        <div class="dayhead">
          <b>${day.isToday ? '今天' : day.label}</b>
          <span>${day.date.getMonth() + 1}/${day.date.getDate()}</span>
          <span class="src-tag">${day.list.length ? `${day.list.length} 人` : '无课'}</span>
        </div>
        ${day.list.length ? day.list.map(e => this._lessonRow(e, day)).join('') : '<div class="dayempty">这天没课</div>'}
      </div>

      ${lowLessons.length ? `
        <div class="section-t">该续费了 · ${lowLessons.length} 人</div>
        <div class="card">${lowLessons.map(s => `
          <div class="row" onclick="App.viewStudent('${s.id}')">
            <div class="avatar">${U.esc(s.name.slice(-2))}</div>
            <div class="main"><div class="t">${U.esc(s.name)}</div><div class="s">${U.esc(s.grade)} · ${this._lessonLeftText(s)}</div></div>
            <div class="arrow">›</div>
          </div>`).join('')}</div>` : ''}

      ${unscheduled.length ? `
        <div class="section-t">还没排后续课 · ${unscheduled.length} 人</div>
        <div class="card">${unscheduled.map(s => `
          <div class="row" onclick="App.openStudentForm('${s.id}')">
            <div class="avatar">${U.esc(s.name.slice(-2))}</div>
            <div class="main"><div class="t">${U.esc(s.name)}</div><div class="s">${U.esc(s.grade)} · ${this._lessonEvents(s, 0).length ? '今天有课，之后没排' : '点一下添加上课日'}</div></div>
            <div class="arrow">›</div>
          </div>`).join('')}</div>` : ''}
    `;
  },

  /** 课表里的一节课：左边时间，中间名字+到期数+课时，右边两个动作 */
  _lessonRow(e, day) {
    const s = e.stu;
    const mark = e.mark || '';
    const left = this._lessonLeft(s);
    const leftHtml = left === null ? '' : ` · <span class="${left <= 2 ? 'lowlesson' : ''}">${this._lessonLeftText(s)}</span>`;
    const dueHtml = mark === 'skip'
      ? '<span class="skipnote">这次不上，复习顺延到下次课</span>'
      : e.due
        ? `<span class="due-link" onclick="App.tapReview(event,'${s.id}')" title="点一下开始复习">${this._dueLine(e.due, day.isToday)}</span>`
        : this._dueLine(0, day.isToday);
    const status = mark === 'done' ? '<span class="tag ok">已上</span>'
      : mark === 'skip' ? '<span class="tag warn">这次不上</span>' : '';
    return `<div class="lessonrow ${mark === 'skip' ? 'off' : ''}" onclick="App.viewStudent('${s.id}')">
      <div class="ltime">${U.esc(this._timeRange(e.startTime, e.endTime))}</div>
      <div class="lmain">
        <div class="lname">${U.esc(s.name)}<span>${U.esc(s.grade)}</span><em class="src-tag">${e.source}</em>${status}</div>
        <div class="lsub">${dueHtml}${leftHtml}</div>
      </div>
      <div class="lacts">
        <button class="ckbtn ${mark === 'done' ? 'on' : ''}" onclick="App.tapMark(event,'${s.id}','${day.dateStr}','done')" title="上完了，扣一次课时" aria-label="标记已上">✓</button>
        <button class="ckbtn skip ${mark === 'skip' ? 'on' : ''}" onclick="App.tapMark(event,'${s.id}','${day.dateStr}','skip')" title="请假或停课，复习顺延" aria-label="这次不上">⊘</button>
      </div>
    </div>`;
  },

  selectScheduleDay(i) {
    this.state.scheduleDay = Math.min(6, Math.max(0, Number(i) || 0));
    this.render();
  },

  shiftSchedule(delta) {
    this.state.scheduleOffset += Number(delta) || 0;
    this.state.scheduleDay = 0;
    this.render();
  },

  openScheduleStudentPicker() {
    this.modal(`
      <h3>给学生排课</h3>
      <p class="sheet-sub">选择学生后，按具体日期添加上课日</p>
      <div class="card">${this.state.students.map(s => `
        <div class="row" onclick="App.openStudentForm('${s.id}')">
          <div class="avatar">${U.esc(s.name.slice(-2))}</div>
          <div class="main"><div class="t">${U.esc(s.name)}</div><div class="s">${U.esc(s.grade)} · ${U.esc(this._scheduleText(s))}</div></div>
          <div class="arrow">›</div>
        </div>`).join('')}</div>`);
  },

  openStudentForm(id) {
    const s = id ? this.state.students.find(x => x.id === id) : null;
    const mode = s ? this._lessonMode(s) : 'dates';
    this._draftLessons = this._normalizeLessons(s?.lessons);
    this.modal(`
      <h3>${s ? '编辑学生' : '添加学生'}</h3>
      <p class="sheet-sub">年级决定 AI 的候选考点范围，填准</p>
      <div class="field"><label>姓名</label><input class="input" id="f-name" value="${U.esc(s?.name || '')}" placeholder="李思远"></div>
      <div class="field"><label>年级</label><select class="input" id="f-grade">
        <optgroup label="初中">${GRADES_JUNIOR.map(g => `<option ${s?.grade === g ? 'selected' : ''}>${g}</option>`).join('')}</optgroup>
        <optgroup label="高中">${GRADES_SENIOR.map(g => `<option ${s?.grade === g ? 'selected' : ''}>${g}</option>`).join('')}</optgroup>
      </select></div>
      <div class="field"><label>排课方式</label><select class="input" id="f-lessonmode" onchange="App.toggleLessonMode()">
        <option value="dates" ${mode === 'dates' ? 'selected' : ''}>按具体日期（推荐）</option>
        <option value="weekly" ${mode === 'weekly' ? 'selected' : ''}>每周固定一天</option>
        <option value="none" ${mode === 'none' ? 'selected' : ''}>暂不固定</option>
      </select>
      <p style="font-size:12px;color:var(--sub);margin:6px 0 0;line-height:1.55">有不固定上课日就选「按具体日期」。错题会排到下一次真实上课日，不再假设每周同一天。</p></div>

      <div id="f-datesbox" style="display:${mode === 'dates' ? 'block' : 'none'}">
        <div class="field"><label>已添加上课日</label><div id="draftLessonList"></div></div>
        <div class="lessonadd">
          <input class="input" type="date" id="f-lessondate" aria-label="上课日期">
          <input class="input" type="time" id="f-lessonstart" aria-label="开始时间">
          <input class="input" type="time" id="f-lessonend" aria-label="结束时间">
          <button class="btn primary" onclick="App.addDraftLesson()">添加</button>
        </div>
      </div>

      <div id="f-weeklybox" style="display:${mode === 'weekly' ? 'block' : 'none'}">
        <div class="field"><label>每周哪天上课</label><select class="input" id="f-weekday">
          <option value="-1" ${s?.lessonWeekday == null || s.lessonWeekday < 0 ? 'selected' : ''}>请选择</option>
          ${[1, 2, 3, 4, 5, 6, 0].map(d => `<option value="${d}" ${Number(s?.lessonWeekday) === d ? 'selected' : ''}>每周${U.weekdayName(d)}</option>`).join('')}
        </select></div>
        <div class="field"><label>上课时间（可不填）</label><div class="timerange">
          <input class="input" type="time" id="f-lessontime" value="${U.esc(s?.lessonTime || '')}" aria-label="开始时间">
          <span>至</span>
          <input class="input" type="time" id="f-lessonendtime" value="${U.esc(s?.lessonEndTime || '')}" aria-label="结束时间">
        </div></div>
      </div>

      <div class="field"><label>备注（可不填）</label><input class="input" id="f-note" value="${U.esc(s?.note || '')}" placeholder="基础较弱 / 每次 90 分钟"></div>

      <div class="field"><label>课时包（可不填）</label>
        <div class="lessonpack">
          <div><span>总课时</span><input class="input" type="number" min="0" step="1" inputmode="numeric" id="f-lessontotal" value="${Number(s?.lessonTotal) > 0 ? Number(s.lessonTotal) : ''}" placeholder="如 20"></div>
          <div><span>已上</span><input class="input" type="number" min="0" step="1" inputmode="numeric" id="f-lessonused" value="${Math.max(0, Number(s?.lessonUsed) || 0)}"></div>
        </div>
        <p style="font-size:12px;color:var(--sub);margin:6px 0 0;line-height:1.55">填了总课时，课表上每节课点 ✓ 自动扣一次，剩 2 次会提醒续费。不填就不统计。</p>
      </div>

      <div style="display:flex;gap:10px;margin-top:18px">
        ${s ? `<button class="btn danger" onclick="App.delStudent('${s.id}')">删除</button>` : ''}
        <button class="btn" style="flex:1" onclick="App.closeModal()">取消</button>
        <button class="btn primary" style="flex:1" onclick="App.saveStudent('${s?.id || ''}')">保存</button>
      </div>`);
    this.renderDraftLessons();
  },

  toggleLessonMode() {
    const mode = document.getElementById('f-lessonmode')?.value || 'none';
    const datesBox = document.getElementById('f-datesbox');
    const weeklyBox = document.getElementById('f-weeklybox');
    if (datesBox) datesBox.style.display = mode === 'dates' ? 'block' : 'none';
    if (weeklyBox) weeklyBox.style.display = mode === 'weekly' ? 'block' : 'none';
  },

  renderDraftLessons() {
    const box = document.getElementById('draftLessonList');
    if (!box) return;
    box.innerHTML = this._draftLessons.length ? this._draftLessons.map((l, i) => `
      <div class="lessondraft">
        <b>${U.fmtDate(l.date)}</b><span>${U.esc(this._timeRange(l.startTime, l.endTime))}</span>
        <button class="btn ghost" onclick="App.removeDraftLesson(${i})">删除</button>
      </div>`).join('') : '<div class="dayempty">还没有具体上课日，先在下面添加</div>';
  },

  addDraftLesson() {
    const date = document.getElementById('f-lessondate')?.value || '';
    const startTime = document.getElementById('f-lessonstart')?.value || '';
    const endTime = document.getElementById('f-lessonend')?.value || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { U.toast('先选上课日期', 'err'); return; }
    if (startTime && endTime && endTime <= startTime) { U.toast('结束时间要晚于开始时间', 'err'); return; }
    const replaced = this._draftLessons.some(l => l.date === date);
    this._draftLessons = this._normalizeLessons([...this._draftLessons, { date, startTime, endTime }]);
    this.renderDraftLessons();
    if (replaced) U.toast('这天原来就有一节课，已换成新的时间');
    ['f-lessondate', 'f-lessonstart', 'f-lessonend'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
  },

  removeDraftLesson(index) {
    this._draftLessons = this._draftLessons.filter((_, i) => i !== index);
    this.renderDraftLessons();
  },

  async saveStudent(id) {
    const name = document.getElementById('f-name').value.trim();
    const grade = document.getElementById('f-grade').value;
    const note = document.getElementById('f-note').value.trim();
    const lessonMode = document.getElementById('f-lessonmode')?.value || 'none';
    const wdEl = document.getElementById('f-weekday');
    const lessonWeekday = lessonMode === 'weekly' && wdEl ? Number(wdEl.value) : -1;
    const timeEl = document.getElementById('f-lessontime');
    const endTimeEl = document.getElementById('f-lessonendtime');
    const lessonTime = lessonMode === 'weekly' && timeEl ? timeEl.value : '';
    const lessonEndTime = lessonMode === 'weekly' && endTimeEl ? endTimeEl.value : '';
    const lessons = this._normalizeLessons(this._draftLessons);
    const totalEl = document.getElementById('f-lessontotal');
    const usedEl = document.getElementById('f-lessonused');
    const lessonTotal = Math.max(0, Math.floor(Number(totalEl?.value) || 0));
    const lessonUsed = Math.max(0, Math.floor(Number(usedEl?.value) || 0));
    if (!name) { U.toast('姓名不能空', 'err'); return; }
    if (lessonMode === 'weekly' && lessonWeekday < 0) { U.toast('选择每周上课日', 'err'); return; }
    if (lessonTime && lessonEndTime && lessonEndTime <= lessonTime) { U.toast('结束时间要晚于开始时间', 'err'); return; }
    if (lessonTotal > 0 && lessonUsed > lessonTotal && !confirm(`已上 ${lessonUsed} 次，超过总课时 ${lessonTotal} 次。照样保存？`)) return;
    const badLesson = lessons.find(l => l.startTime && l.endTime && l.endTime <= l.startTime);
    if (badLesson) { U.toast(`${U.fmtDate(badLesson.date)} 的结束时间要晚于开始时间`, 'err'); return; }

    const old = id ? this.state.students.find(s => s.id === id) : null;
    const obj = id
      ? Object.assign({}, old, { name, grade, note, lessonMode, lessonWeekday, lessonTime, lessonEndTime, lessons, lessonTotal, lessonUsed })
      : { id: U.uid('s'), name, grade, note, lessonMode, lessonWeekday, lessonTime, lessonEndTime, lessons, lessonTotal, lessonUsed, lessonMarks: {}, subject: '数学', createdAt: Date.now() };
    const scheduleKey = x => JSON.stringify({
      mode: this._lessonMode(x),
      weekday: x.lessonWeekday,
      time: x.lessonTime || '',
      endTime: x.lessonEndTime || '',
      lessons: this._normalizeLessons(x.lessons)
    });
    const scheduleChanged = old && scheduleKey(old) !== scheduleKey(obj);
    await DB.put('students', obj);

    // 课表变了，之前按旧课表排的题也要一起重排，不然一半按旧日子一半按新日子
    let rescheduled = 0;
    if (scheduleChanged) {
      const qs = await DB.all('questions');
      for (const q of qs) {
        if (q.studentId !== obj.id || q.status === 'mastered') continue;
        const next = this._nextReviewFor(obj, q.stage || 0);
        if (next !== q.nextReview) {
          q.nextReview = next;
          await DB.put('questions', q);
          rescheduled++;
        }
      }
    }
    await this.reload();
    this.closeModal();
    this.render();
    U.toast((id ? '已更新' : '已添加') + (rescheduled ? `，${rescheduled} 道题已按新课表重排` : ''));
  },

  async delStudent(id) {
    const n = this.state.questions.filter(q => q.studentId === id).length;
    if (!confirm(`删掉这个学生，连同他的 ${n} 道错题一起删，确定？`)) return;
    await DB.del('students', id);
    const ids = this.state.questions.filter(q => q.studentId === id).map(q => q.id);
    if (ids.length) await DB.bulkDel('questions', ids);
    await DB.gcPapers();
    await this.reload();
    this.closeModal();
    this.go('students');
    U.toast('已删除');
  },

  viewStudent(id) {
    const s = this.state.students.find(x => x.id === id);
    if (!s) return this.go('students');
    const qs = this.state.questions.filter(q => q.studentId === id);
    const pend = qs.filter(q => q.status !== 'mastered');
    const kpStat = this.aggByKP(pend).slice(0, 5);
    const b = this._brief(s);

    document.getElementById('root').innerHTML = `
      <div class="app">
        <div class="topbar">
          <div style="display:flex;align-items:center;gap:10px">
            <button class="backbtn" onclick="App.go('students')">‹</button>
            <div><h1>${U.esc(s.name)}</h1><div class="sub">${U.esc(s.grade)} · 数学${s.note ? ' · ' + U.esc(s.note) : ''}</div></div>
          </div>
          <div class="acts"><button class="btn ghost" onclick="App.openStudentForm('${s.id}')">编辑</button></div>
        </div>
        <div class="wrap">
          <div class="briefcard">
            <div class="bc-h">
              <div>
                <b>今天该复习 ${b.due.length} 道</b>
                <span class="bc-when">${U.esc(this._scheduleText(s))}</span>
              </div>
              ${b.due.length ? `<button class="btn primary" style="padding:7px 14px;font-size:13px" onclick="App.reviewFor('${s.id}')">开始复习</button>` : ''}
            </div>
            <div class="bc-line"><span class="bc-k">最弱三块</span>
              <span class="bc-v">${b.weak.length
                ? b.weak.map(w => `<span class="tag ${w.count >= 2 ? 'red' : 'warn'}">${U.esc(w.name)} ${w.count}</span>`).join('')
                : '<span style="color:var(--sub)">暂无</span>'}</span>
            </div>
            ${(() => {
              const left = this._lessonLeft(s);
              if (left === null) return '';
              const used = Math.max(0, Number(s.lessonUsed) || 0);
              return `<div class="bc-line"><span class="bc-k">课时</span>
                <span class="bc-v ${left <= 2 ? 'lowlesson' : ''}">已上 ${used} / 共 ${Number(s.lessonTotal)} 次 · ${this._lessonLeftText(s)}</span></div>`;
            })()}
            <div class="bc-line"><span class="bc-k">最近录入</span><span class="bc-v">${b.lastAdd ? U.fmtDate(b.lastAdd) : '—'}</span></div>
            <div class="bc-line"><span class="bc-k">上次复习</span><span class="bc-v">${b.lastReview ? U.fmtDate(b.lastReview) : '还没复习过'}</span></div>
          </div>

          <div class="grid3" style="margin-bottom:12px">
            <div class="metric"><b>${pend.length}</b><span>待攻克</span></div>
            <div class="metric"><b>${qs.length - pend.length}</b><span>已掌握</span></div>
            <div class="metric"><b>${new Set(qs.map(q => q.kpId).filter(Boolean)).size}</b><span>涉及考点</span></div>
          </div>
          <div class="grid2" style="margin-bottom:10px">
            <button class="btn" onclick="App.reportFor('${s.id}')">生成周报</button>
            <button class="btn" onclick="App.paperFor('${s.id}')">给他组卷</button>
          </div>
          <button class="btn block" style="margin-bottom:12px" onclick="App.noteFor('${s.id}')">课后发条微信给家长</button>
          ${kpStat.length ? `<div class="card"><p class="card-t">薄弱考点</p>${kpStat.map(k => `
            <div style="margin-bottom:10px">
              <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:5px">
                <span>${U.esc(k.name)}</span><span style="color:var(--sub)">${k.count} 题</span>
              </div>
              <div class="bar"><i style="width:${Math.min(100, k.count / kpStat[0].count * 100)}%;background:${k.count >= 3 ? 'var(--danger)' : 'var(--warn)'}"></i></div>
            </div>`).join('')}</div>` : ''}
          <div class="section-t">错题 ${qs.length}</div>
          <div class="card">${qs.length ? qs.map(q => this.wqItem(q, true)).join('') : '<p style="font-size:13px;color:var(--sub);margin:0">还没有错题</p>'}</div>
        </div>
        ${this.tabbar()}
      </div>`;
  },

  reportFor(id) { this.state.report.studentId = id; this.go('report'); },
  paperFor(id) { this.state.paperStudentId = id; this.state.paperSel.clear(); this.go('paper'); },

  aggByKP(qs) {
    const m = new Map();
    qs.forEach(q => {
      const key = q.kpId || q.kpName || '未分类';
      const cur = m.get(key) || { name: q.kpName || '未分类', count: 0, kpId: q.kpId };
      cur.count++;
      m.set(key, cur);
    });
    return [...m.values()].sort((a, b) => b.count - a.count);
  },

  /* ---------- 错题库 ---------- */
  viewBank() {
    const f = this.state.bankFilter;
    return `
      <div class="card" style="padding:12px">
        <input class="input" id="bankQuery" style="margin-bottom:8px" placeholder="搜学生、考点、章节、题干"
          value="${U.esc(f.q || '')}" oninput="App.onBankQuery(this.value)">
        <div class="grid2" style="gap:8px">
          <select class="input" onchange="App.setBankFilter('studentId', this.value)">
            <option value="">全部学生</option>
            ${this.state.students.map(s => `<option value="${s.id}" ${f.studentId === s.id ? 'selected' : ''}>${U.esc(s.name)}</option>`).join('')}
          </select>
          <select class="input" onchange="App.setBankFilter('status', this.value)">
            <option value="">全部状态</option>
            <option value="pending" ${f.status === 'pending' ? 'selected' : ''}>待攻克</option>
            <option value="mastered" ${f.status === 'mastered' ? 'selected' : ''}>已掌握</option>
          </select>
        </div>
      </div>
      <div id="bankList">${this.bankList()}</div>`;
  },

  _bankFiltered() {
    const f = this.state.bankFilter;
    let list = this.state.questions;
    if (f.studentId) list = list.filter(q => q.studentId === f.studentId);
    if (f.status) list = list.filter(q => f.status === 'pending' ? q.status !== 'mastered' : q.status === 'mastered');
    if (f.kpId) list = list.filter(q => q.kpId === f.kpId);
    const kw = (f.q || '').trim().toLowerCase();
    if (kw) {
      list = list.filter(q =>
        (q.studentName || '').toLowerCase().includes(kw) ||
        (q.kpName || '').toLowerCase().includes(kw) ||
        (q.chapter || '').toLowerCase().includes(kw) ||
        (q.stem || '').toLowerCase().includes(kw) ||
        String(q.no || '').toLowerCase().includes(kw)
      );
    }
    return list;
  },

  /**
   * 只渲染列表容器，不整体重绘。
   * 搜索框用 oninput 触发，如果整页重绘，输入框会被重建、光标直接丢失。
   */
  bankList() {
    const list = this._bankFiltered();
    const limit = this.state.bankLimit || 30;
    if (!list.length) {
      const searching = (this.state.bankFilter.q || '').trim();
      return `<div class="card"><div class="empty" style="padding:30px 0"><p>${searching ? '没搜到匹配的错题' : '这个条件下没有错题'}</p></div></div>`;
    }
    const shown = list.slice(0, limit);
    return `
      <div class="card">${shown.map(q => this.wqItem(q, true)).join('')}</div>
      ${list.length > limit
        ? `<button class="btn block" style="margin-top:10px" onclick="App.bankMore()">加载更多（还有 ${list.length - limit} 道）</button>`
        : `<p style="text-align:center;font-size:12px;color:var(--sub);margin-top:10px">共 ${list.length} 道</p>`}`;
  },

  onBankQuery(v) {
    this.state.bankFilter.q = v;
    this.state.bankLimit = 30;
    const box = document.getElementById('bankList');
    if (box) box.innerHTML = this.bankList();
    else this.render();
  },

  bankMore() {
    this.state.bankLimit = (this.state.bankLimit || 30) + 30;
    const box = document.getElementById('bankList');
    if (box) box.innerHTML = this.bankList();
    else this.render();
  },

  setBankFilter(k, v) {
    this.state.bankFilter[k] = v;
    this.state.bankLimit = 30;
    this.render();
  },

  setStatsScope(v) { this.state.statsScope = v; this.render(); },

  toggleCleanPrint() {
    this.state.cleanPrint = this.state.cleanPrint === false;
    try { localStorage.setItem('print_clean', this.state.cleanPrint ? '1' : '0'); } catch (e) {}
    this.render();
  },

  wqItem(q, showStu) {
    const today = U.today();
    const due = q.status !== 'mastered' && (q.nextReview || '') <= today;
    return `<div class="wq" onclick="App.openQuestion('${q.id}')">
      ${q.image ? `<img class="thumb" src="${q.image}">` : '<div class="thumb ph">无图</div>'}
      <div class="body">
        <div class="kp">${U.esc(q.kpName)}</div>
        <div class="meta">
          ${showStu ? `<span>${U.esc(q.studentName)}</span>` : ''}
          <span>${U.fmtDate(q.date)}</span>
          ${q.reason ? `<span class="tag ${q.status === 'mastered' ? 'ok' : 'warn'}">${U.esc(q.reason)}</span>` : ''}
          ${q.status === 'mastered' ? '<span class="tag ok">已掌握</span>' : due ? '<span class="tag red">待复习</span>' : `<span class="tag">${U.fmtDate(q.nextReview)}复习</span>`}
        </div>
        <div class="stem">${U.esc(q.stem || '第 ' + q.no + ' 题')}</div>
      </div>
    </div>`;
  },

  openQuestion(id) {
    const q = this.state.questions.find(x => x.id === id);
    if (!q) return;
    const imgs = [];
    if (q.image) imgs.push(`<img src="${q.image}" class="detailimg">
      <button class="btn ghost block" style="font-size:12px;padding:8px;margin:-4px 0 14px" onclick="App.reframeQuestion('${q.id}')">裁得不对？重新框一下</button>`);
    this.modal(`
      <h3>${U.esc(q.studentName)} · 第 ${U.esc(q.no || '?')} 题</h3>
      <p class="sheet-sub">${U.esc(q.chapter)} · ${U.esc(q.kpName)}　${U.fmtDate(q.date)}　错 ${q.wrongCount} 次</p>
      ${imgs.join('')}
      ${q.stem ? `<div class="card" style="margin-bottom:14px"><p class="card-t">题干摘要</p><p style="font-size:14px;margin:0">${U.esc(q.stem)}</p></div>` : ''}

      <div class="field"><label>错因</label>
        <div class="ops">${AI.REASONS.map(r => `<button class="chip ${q.reason === r ? 'on red' : ''}" onclick="App.setQReason('${q.id}','${r}')">${r}</button>`).join('')}</div>
      </div>
      <div class="field"><label>换考点</label>
        <select class="input" onchange="App.setQKP('${q.id}', this.value)">
          <option value="">— 当前：${U.esc(q.kpName)} —</option>
          ${this.kpOptions(q.kpId, q.grade)}
        </select>
      </div>

      <div class="card" style="margin:4px 0 14px">
        <p class="card-t">举一反三</p>
        ${(q.variants && q.variants.length) ? q.variants.map((v, i) => `
          <div style="padding:9px 0;border-bottom:1px solid var(--line)">
            <div style="font-size:13px;line-height:1.6">${i + 1}. ${U.esc(v.stem)}</div>
            ${v.hint
              ? `<div style="font-size:12px;color:var(--sub);margin-top:4px">提示：${U.esc(v.hint)}</div>`
              : v.answer ? `<div style="font-size:12px;color:var(--sub);margin-top:4px">思路：${U.esc(v.answer)}</div>` : ''}
          </div>`).join('') + `
          <div style="display:flex;gap:8px;margin-top:10px">
            <button class="btn" style="flex:1;font-size:13px;padding:9px" onclick="App.regenVariants('${q.id}')">换一组</button>
            <button class="btn primary" style="flex:1;font-size:13px;padding:9px" onclick="App.printVariantSet('${q.id}')">打印这组</button>
          </div>`
        : `<button class="btn block" style="font-size:13px" onclick="App.regenVariants('${q.id}')">${this.state.variantLoading ? '正在出题…' : '生成 3 道同类题'}</button>`}
      </div>

      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
        <button class="btn danger" onclick="App.delQuestion('${q.id}')">删除</button>
        <button class="btn" style="flex:1" onclick="App.toggleMastered('${q.id}')">${q.status === 'mastered' ? '退回待攻克' : '标记已掌握'}</button>
        <button class="btn primary" style="flex:1" onclick="App.closeModal()">关闭</button>
      </div>`);
  },

  /** 取整卷原图：新数据在 papers 表里，老数据直接存在 fullImage 上 */
  async paperImage(q) {
    if (!q) return '';
    if (q.paperId) {
      const p = await DB.get('papers', q.paperId);
      if (p && p.image) return p.image;
    }
    return q.fullImage || q.image || '';
  },

  /** 详情里重新框选，是基于整卷原图重新裁 */
  async reframeQuestion(id) {
    const q = this.state.questions.find(x => x.id === id);
    if (!q) return;
    const src = await this.paperImage(q);
    if (!src) { U.toast('这道题没有整卷原图，只能重新拍', 'err'); return; }
    Crop.manual(src, async (cropped) => {
      q.image = cropped;
      await DB.put('questions', q);
      await this.reload();
      this.openQuestion(id);
      U.toast('已重新裁切');
    });
  },

  async setQReason(id, r) {    const q = this.state.questions.find(x => x.id === id);
    q.reason = q.reason === r ? '' : r;
    await DB.put('questions', q);
    this.openQuestion(id);
  },

  async setQKP(id, kpId) {
    if (!kpId) return;
    const kp = kpById(kpId);
    const q = this.state.questions.find(x => x.id === id);
    q.kpId = kp.id; q.kpName = kp.name; q.chapter = kp.chapter;
    await DB.put('questions', q);
    await this.reload();
    this.openQuestion(id);
  },

  async toggleMastered(id) {
    const q = this.state.questions.find(x => x.id === id);
    if (!q) return;
    q.status = q.status === 'mastered' ? 'new' : 'mastered';
    if (q.status === 'mastered') {
      q.masteredAt = U.today();
    } else {
      // 退回待攻克要立刻可复习，不能还挂着上次的 30 天后
      q.stage = 0;
      q.nextReview = U.today();
      delete q.masteredAt;
    }
    await DB.put('questions', q);
    await this.reload();
    this.closeModal();
    this.render();
    U.toast(q.status === 'mastered' ? '已标记掌握' : '已退回待攻克');
  },

  async delQuestion(id) {
    if (!confirm('删除这道错题？')) return;
    await DB.del('questions', id);
    await DB.gcPapers();
    await this.reload();
    this.closeModal();
    this.render();
    U.toast('已删除');
  },

  /* ---------- 变式题 ---------- */
  async regenVariants(id) {
    const q = this.state.questions.find(x => x.id === id);
    if (!q) return;
    this.state.variantLoading = true;
    this.openQuestion(id);
    try {
      const items = await AI.generateVariants(q, 3);
      q.variants = items;
      await DB.put('questions', q);
      await this.reload();
      this.openQuestion(id);
      U.toast(AI.ready() ? '已生成 3 道' : '这是示例题，接上模型才会按你的考点出');
    } catch (err) {
      U.toast(err.message, 'err');
    } finally {
      this.state.variantLoading = false;
    }
  },

  async printVariantSet(id) {
    const q = this.state.questions.find(x => x.id === id);
    if (!q || !q.variants?.length) return;
    if (this.isMobile() && !confirm('手机上打印容易排版错位。建议在电脑上操作。\n要继续吗？')) return;
    let img = q.image || '';
    if (img && this.state.cleanPrint !== false) {
      U.toast('正在淡化批改痕迹…');
      img = await Crop.cleanMarks(img);
    }
    document.getElementById('printArea').innerHTML = `
      <div class="print-sheet">
        <h2>错题重做 · ${U.esc(q.kpName)}</h2>
        <div class="meta">姓名 __________　日期 ____________</div>
        <div class="print-q">
          <div class="t">原题（第 ${U.esc(q.no || '?')} 题）</div>
          ${img ? `<img src="${img}">` : `<div class="stem">${U.esc(q.stemFull || q.stem)}</div>`}
          <div class="blank"></div>
        </div>
        ${q.variants.map((v, i) => `
          <div class="print-q">
            <div class="t">变式 ${i + 1}</div>
            <div class="stem">${U.esc(v.stem)}</div>
            <div class="blank"></div>
          </div>`).join('')}
      </div>`;
    window.print();
  },

  /* ---------- 复习 ---------- */
  startReview() { this._startReview(''); },

  /** 只复习某个学生今天到期的题——他一进门就该只看他的 */
  reviewFor(sid) { this._startReview(sid); },

  _startReview(sid) {
    const list = sid ? this.dueList().filter(q => q.studentId === sid) : this.dueList();
    if (sid && !list.length) { U.toast('这个学生今天没有到期的题'); return; }
    this.state.reviewQueue = list.map(q => q.id);
    this.state.reviewIdx = 0;
    this.state.reviewDone = 0;
    this.go('review');
  },

  viewReview() {
    const st = this.state;
    // 刷新页面、或者直接从 #review 进来时队列还没建，这里补建一次
    if (!Array.isArray(st.reviewQueue)) {
      st.reviewQueue = this.dueList().map(q => q.id);
      st.reviewIdx = 0;
      st.reviewDone = 0;
    }
    const queue = st.reviewQueue;
    if (!queue.length) {
      return `<div class="empty"><div class="big">✓</div><p>今天没有要复习的错题</p>
        <button class="btn" onclick="App.go('home')">回首页</button></div>`;
    }
    if (st.reviewIdx >= queue.length) {
      return `<div class="empty">
        <div class="big">✓</div>
        <p>复习完了，${queue.length} 道里做对 ${st.reviewDone} 道</p>
        <p style="font-size:13px;color:var(--sub);margin-top:-8px">做对的往后推一档，做错的退回一档；配了上课时间的学生会直接排到下一次课</p>
        <button class="btn primary" onclick="App.go('home')">回首页</button>
      </div>`;
    }
    const q = this.state.questions.find(x => x.id === queue[st.reviewIdx]);
    if (!q) {
      // 题目在中途被删了，跳过而不是整页空白
      setTimeout(() => { st.reviewIdx++; this.render(); }, 0);
      return '<div class="loading"><div>跳过一道已删除的题…</div></div>';
    }
    return `
      <div class="reviewbar">
        <span>${st.reviewIdx + 1} / ${queue.length}</span>
        <div class="bar" style="flex:1"><i style="width:${(st.reviewIdx / queue.length * 100)}%"></i></div>
      </div>
      <div class="card">
        <div class="meta" style="margin-bottom:10px">
          <span class="tag">${U.esc(q.studentName)}</span>
          <span class="tag blue">${U.esc(q.kpName)}</span>
          ${q.reason ? `<span class="tag warn">${U.esc(q.reason)}</span>` : ''}
        </div>
        ${q.image ? `<img src="${q.image}" class="detailimg">` : `<div style="font-size:14px;line-height:1.7">${U.esc(q.stem)}</div>`}
        ${q.stem && q.image ? `<p style="font-size:13px;color:var(--sub);margin:10px 0 0">${U.esc(q.stem)}</p>` : ''}
      </div>
      <div class="grid2">
        <button class="btn danger lg" onclick="App.answerReview(false)">还是错</button>
        <button class="btn primary lg" onclick="App.answerReview(true)">做对了</button>
      </div>
      <p style="font-size:12px;color:var(--sub);text-align:center;margin-top:12px">让他先重做一遍，再点结果</p>`;
  },

  async answerReview(ok) {
    const st = this.state;
    // 队列里只存 id：中途改过考点/重新裁图，内存里的对象会被换掉，存引用会写回旧数据
    const qid = st.reviewQueue[st.reviewIdx];
    const q = this.state.questions.find(x => x.id === qid);
    if (!q) { st.reviewIdx++; this.render(); return; }
    const today = U.today();
    q.reviewLog = q.reviewLog || [];
    if (ok) {
      q.stage = (q.stage || 0) + 1;
      q.reviewLog.push({ date: today, ok: true });
      st.reviewDone++;
      // 要真正走完 1/3/7/15/30 五档才算掌握。原来 stage 封顶在 4，
      // 一到 30 天档就判掌握，那次 30 天的复习永远不会发生。
      if (q.stage > REVIEW_GAPS.length - 1) {
        q.status = 'mastered';
        q.masteredAt = today;
      }
    } else {
      q.stage = Math.max(0, (q.stage || 0) - 1);
      q.wrongCount = (q.wrongCount || 1) + 1;
      q.reviewLog.push({ date: today, ok: false });
    }
    if (q.status !== 'mastered') {
      const stu = this.state.students.find(s => s.id === q.studentId);
      q.nextReview = this._nextReviewFor(stu, q.stage);
    }
    await DB.put('questions', q);
    st.reviewIdx++;
    this.render();
  },

  /* ---------- 组卷 ---------- */
  viewPaper() {
    const sid = this.state.paperStudentId;
    const pool = (sid
      ? this.state.questions.filter(q => q.studentId === sid)
      : this.state.questions).filter(q => q.status !== 'mastered');
    const selCount = this.state.paperSel.size;

    return `
      <div class="card" style="padding:12px">
        <select class="input" onchange="App.setPaperStudent(this.value)">
          <option value="">全部学生的待攻克错题（${this.state.questions.filter(q => q.status !== 'mastered').length}）</option>
          ${this.state.students.map(s => `<option value="${s.id}" ${sid === s.id ? 'selected' : ''}>${U.esc(s.name)} · ${U.esc(s.grade)}</option>`).join('')}
        </select>
        <div class="autoq" style="margin-top:10px">
          <select class="input" onchange="App.setPaperCount(this.value)">
            ${[6, 10, 15, 20].map(n => `<option value="${n}" ${this.state.paperCount === n ? 'selected' : ''}>${n} 题</option>`).join('')}
          </select>
          <button class="btn" onclick="App.autoPick()">一键出卷</button>
          <button class="btn ghost" onclick="App.clearSel()" ${selCount ? '' : 'disabled'}>清空</button>
        </div>
        <label style="display:flex;align-items:center;gap:7px;font-size:13px;color:var(--sub);margin-top:4px">
          <input type="checkbox" ${this.state.printAnswer ? 'checked' : ''} onchange="App.togglePrintAnswer(this.checked)">
          附答案与关键步骤页
        </label>
      </div>
      <div class="card">
        ${pool.length ? pool.map(q => `
          <div class="wq" id="ps-${q.id}" style="cursor:pointer" onclick="App.toggleSel('${q.id}')">
            <div style="width:24px;flex:none;display:flex;align-items:center">
              <span class="cbox ${this.state.paperSel.has(q.id) ? 'on' : ''}">${this.state.paperSel.has(q.id) ? '✓' : ''}</span>
            </div>
            <div class="body">
              <div class="kp">${U.esc(q.kpName)}</div>
              <div class="meta"><span>${U.esc(q.studentName)}</span><span>第 ${U.esc(q.no || '?')} 题</span><span>${U.fmtDate(q.date)}</span></div>
            </div>
          </div>`).join('') : '<div class="empty" style="padding:30px 0"><p>没有待攻克的错题</p></div>'}
      </div>
      <div id="paperBar" style="position:sticky;bottom:84px;background:var(--bg);padding:10px 0">
        <button class="btn primary lg block" onclick="App.doPrint()" ${selCount ? '' : 'disabled'}>
          ${selCount ? `生成重做卷（${selCount} 题）` : '先勾选错题'}
        </button>
      </div>`;
  },

  setPaperStudent(v) {
    this.state.paperStudentId = v;
    this.state.paperSel.clear();
    this.render();
  },

  setPaperCount(v) { this.state.paperCount = Number(v) || 10; },
  togglePrintAnswer(v) { this.state.printAnswer = !!v; },
  clearSel() { this.state.paperSel.clear(); this.render(); },

  /**
   * 一键出卷：到期优先 → 差点多的优先 → 同考点最多 2 道保证覆盖面。
   * 老师每次课前的固定动作是「带一张卷」，不是勾 20 次。
   */
  autoPick() {
    const st = this.state;
    const today = U.today();
    const pool = (st.paperStudentId
      ? st.questions.filter(q => q.studentId === st.paperStudentId)
      : st.questions).filter(q => q.status !== 'mastered');

    if (!pool.length) { U.toast('没有待攻克的错题', 'err'); return; }

    const want = Number(st.paperCount) || 10;
    const scored = pool.map(q => {
      let score = 0;
      if ((q.nextReview || '') <= today) score += 100;   // 今天到期的最该做
      score += Math.min(q.wrongCount || 1, 5) * 4;       // 反复错的往前排
      if ((q.stage || 0) >= 2) score -= 8;               // 已经连对过就别占位置
      return { q, score };
    }).sort((a, b) => b.score - a.score);

    const picked = [];
    const kpUsed = new Map();
    for (const { q } of scored) {
      if (picked.length >= want) break;
      const key = q.kpId || q.kpName || '未分类';
      const used = kpUsed.get(key) || 0;
      if (used >= 2) continue;                           // 同考点最多 2 道
      kpUsed.set(key, used + 1);
      picked.push(q);
    }
    // 考点上限卡住没凑够（比如学生总共就错一个考点），按分数补齐
    if (picked.length < want) {
      const have = new Set(picked.map(q => q.id));
      for (const { q } of scored) {
        if (picked.length >= want) break;
        if (!have.has(q.id)) { picked.push(q); have.add(q.id); }
      }
    }

    st.paperSel = new Set(picked.map(q => q.id));
    this.render();
    U.toast(`已选 ${picked.length} 道，可以直接生成`);
  },

  /** 只翻这一行的勾，不重绘整个列表——几百道题时每次勾选都重建列表会很卡 */
  toggleSel(id) {
    const s = this.state.paperSel;
    s.has(id) ? s.delete(id) : s.add(id);
    const on = s.has(id);
    const row = document.getElementById(`ps-${id}`);
    if (row) {
      const box = row.querySelector('.cbox');
      if (box) {
        box.classList.toggle('on', on);
        box.textContent = on ? '✓' : '';
      }
    }
    const btn = document.querySelector('#paperBar button');
    if (btn) {
      btn.disabled = !s.size;
      btn.textContent = s.size ? `生成重做卷（${s.size} 题）` : '先勾选错题';
    } else {
      this.render();
    }
  },

  isMobile() {
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  },

  async doPrint() {
    const qs = [...this.state.paperSel].map(id => this.state.questions.find(q => q.id === id)).filter(Boolean);
    if (!qs.length) return;
    if (this.isMobile() && !confirm('手机上打印容易排版错位、也可能存不了 PDF。\n\n更稳的做法是在电脑上打开这个页面组卷。\n要继续吗？')) return;
    const stu = this.state.students.find(s => s.id === this.state.paperStudentId);
    const title = stu ? `${stu.name} · 错题重做` : '错题重做卷';

    // 重做卷要让学生重新做，不能把他自己的错解和老师的红叉一起印上去
    let imgs = qs.map(q => q.image || '');
    if (this.state.cleanPrint !== false && qs.some(q => q.image)) {
      U.toast('正在淡化批改痕迹…');
      imgs = await Promise.all(qs.map(q => q.image ? Crop.cleanMarks(q.image) : Promise.resolve('')));
    }

    document.getElementById('printArea').innerHTML = `
      <div class="print-sheet">
        <h2>${U.esc(title)}</h2>
        <div class="meta">姓名 __________　日期 ____________　共 ${qs.length} 题</div>
        ${qs.map((q, i) => `
          <div class="print-q">
            <div class="t">${i + 1}. ${U.esc(q.kpName)}</div>
            ${imgs[i] ? `<img src="${imgs[i]}">` : `<div class="stem">${U.esc(q.stemFull || q.stem)}</div>`}
            <div class="blank"></div>
          </div>`).join('')}
      </div>
      ${this.state.printAnswer ? `
      <div class="print-sheet print-ans">
        <h2>${U.esc(title)} · 答案与关键步骤</h2>
        <div class="meta">老师自用，学生做完再对</div>
        ${qs.map((q, i) => `
          <div class="ans-q">
            <b>${i + 1}. ${U.esc(q.kpName)}${q.no ? `（原卷第 ${U.esc(q.no)} 题）` : ''}</b>
            <div>答案：${q.answer ? U.esc(q.answer) : '识别时没算出来，需要手写'}</div>
            ${q.solution ? `<div class="sol">关键步骤：${U.esc(q.solution)}</div>` : ''}
          </div>`).join('')}
      </div>` : ''}`;
    window.print();
  },

  /* ---------- 学情 ---------- */
  viewStats() {
    const all = this.state.questions;
    if (!all.length) return '<div class="empty"><p>还没有数据</p></div>';
    const scope = this.state.statsScope || 'pending';
    const qs = scope === 'pending' ? all.filter(q => q.status !== 'mastered') : all;
    const pendCount = all.filter(q => q.status !== 'mastered').length;

    const scoper = `
      <div class="ops" style="margin-bottom:12px">
        <button class="chip ${scope === 'pending' ? 'on' : ''}" onclick="App.setStatsScope('pending')">只看待攻克 ${pendCount}</button>
        <button class="chip ${scope === 'all' ? 'on' : ''}" onclick="App.setStatsScope('all')">含已掌握 ${all.length}</button>
      </div>`;

    // 已攻克的题还留在统计里，会让「薄弱考点」永远停在老问题上，误导下周的教学安排
    if (!qs.length) {
      return scoper + '<div class="empty"><p>待攻克的错题已经清空了，切到「含已掌握」看历史分布</p></div>';
    }

    const byKP = this.aggByKP(qs);
    const max = byKP[0]?.count || 1;
    const byChapter = (() => {
      const m = new Map();
      qs.forEach(q => { const k = q.chapter || '未分类'; m.set(k, (m.get(k) || 0) + 1); });
      return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    })();
    const byReason = (() => {
      const m = new Map();
      qs.forEach(q => { if (q.reason) m.set(q.reason, (m.get(q.reason) || 0) + 1); });
      return [...m.entries()].sort((a, b) => b[1] - a[1]);
    })();

    return `
      ${scoper}
      <button class="btn primary block" style="margin-bottom:12px" onclick="App.go('report')">生成家长周报</button>
      <div class="card">
        <p class="card-t">高频错点 TOP 10${scope === 'pending' ? '（未掌握）' : '（全部）'}</p>
        ${byKP.slice(0, 10).map((k, i) => `
          <div style="margin-bottom:11px">
            <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:5px">
              <span>${i + 1}. ${U.esc(k.name)}</span><span style="color:var(--sub)">${k.count} 题</span>
            </div>
            <div class="bar"><i style="width:${k.count / max * 100}%"></i></div>
          </div>`).join('')}
      </div>
      <div class="card">
        <p class="card-t">错得最多的章节</p>
        ${byChapter.map(([c, n]) => `<div class="row"><div class="main"><div class="t">${U.esc(c)}</div></div><span class="tag">${n} 题</span></div>`).join('')}
      </div>
      <div class="card">
        <p class="card-t">错因分布</p>
        ${byReason.length ? byReason.map(([r, n]) => `
          <div style="margin-bottom:10px">
            <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:5px">
              <span>${U.esc(r)}</span><span style="color:var(--sub)">${n}</span>
            </div>
            <div class="bar"><i style="width:${n / byReason[0][1] * 100}%;background:var(--warn)"></i></div>
          </div>`).join('') : '<p style="font-size:13px;color:var(--sub);margin:0">录题时标了错因才看得到</p>'}
      </div>`;
  },

  /* ---------- 家长周报 ---------- */
  viewReport() {
    const st = this.state;
    const r = st.report;
    const stu = st.students.find(s => s.id === r.studentId);

    const picker = `
      <div class="card" style="padding:12px">
        <div class="grid2" style="gap:8px;margin-bottom:8px">
          <select class="input" onchange="App.setReportStu(this.value)">
            <option value="">— 选学生 —</option>
            ${st.students.map(s => `<option value="${s.id}" ${r.studentId === s.id ? 'selected' : ''}>${U.esc(s.name)}</option>`).join('')}
          </select>
          <select class="input" onchange="App.setReportDays(this.value)">
            <option value="7" ${r.days === 7 ? 'selected' : ''}>最近 7 天</option>
            <option value="14" ${r.days === 14 ? 'selected' : ''}>最近 14 天</option>
            <option value="30" ${r.days === 30 ? 'selected' : ''}>最近 30 天</option>
          </select>
        </div>
        <button class="btn primary block" onclick="App.makeReport()" ${r.studentId && !r.loading ? '' : 'disabled'}>
          ${r.loading ? '正在生成…' : '生成周报'}
        </button>
      </div>`;

    if (!stu) return picker + '<div class="empty"><p>先选一个学生</p></div>';
    if (!r.data) return picker;

    const d = r.data;
    return `
      ${picker}
      <div class="reportcard" id="reportCard">
        <div class="rc-head">
          <div class="rc-name">${U.esc(stu.name)}</div>
          <div class="rc-meta">${U.esc(stu.grade)} · ${U.esc(d.period)}</div>
        </div>
        <div class="rc-nums">
          <div><b>${d.added}</b><span>新增错题</span></div>
          <div><b>${d.mastered}</b><span>已攻克</span></div>
          <div><b>${d.pending}</b><span>待攻克</span></div>
        </div>
        <div class="rc-summary">${U.esc(d.summary)}</div>
        <div class="rc-block"><span class="rc-k">进步</span><p>${U.esc(d.progress)}</p></div>
        <div class="rc-block"><span class="rc-k">重点</span><p>${U.esc(d.focus)}</p></div>
        <div class="rc-block"><span class="rc-k">建议</span><p>${U.esc(d.advice)}</p></div>
        <div class="rc-foot">数学 · ${U.esc(d.period)}</div>
      </div>
      <div class="grid2" style="margin-top:12px">
        <button class="btn" onclick="App.copyReport()">复制文字</button>
        <button class="btn" onclick="App.saveReportImage()">存成图片</button>
      </div>
      <button class="btn ghost block" style="margin-top:8px" onclick="App.makeReport()">换个说法重新生成</button>`;
  },

  setReportStu(v) { this.state.report.studentId = v; this.state.report.data = null; this.render(); },
  setReportDays(v) { this.state.report.days = +v; this.state.report.data = null; this.render(); },

  async makeReport() {
    const st = this.state;
    const r = st.report;
    const stu = st.students.find(s => s.id === r.studentId);
    if (!stu) return;
    r.loading = true;
    this.render();

    const from = U.addDays(-r.days + 1);
    const qs = st.questions.filter(q => q.studentId === stu.id);
    const inRange = qs.filter(q => (q.date || '') >= from);
    const masteredInRange = qs.filter(q => (q.masteredAt || '') >= from);
    const reviewOk = qs.reduce((n, q) => n + (q.reviewLog || []).filter(l => l.ok && l.date >= from).length, 0);
    // 薄弱点只看还没攻克的。已掌握的也算进去，周报会一直在说「下周攻 X」，而 X 早就过了
    const weak = this.aggByKP(qs.filter(q => q.status !== 'mastered')).slice(0, 3);

    const reasonMap = new Map();
    inRange.forEach(q => { if (q.reason) reasonMap.set(q.reason, (reasonMap.get(q.reason) || 0) + 1); });
    const reasons = [...reasonMap.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);

    const period = r.days === 7 ? '最近一周' : r.days === 14 ? '最近两周' : '最近一个月';
    const payload = {
      student: stu, period,
      added: inRange.length,
      // 原来取 max(区间掌握数, 区间复习通过次数)，两个不同量纲混在一起，攻克数会虚高
      mastered: masteredInRange.length,
      reviewOk,
      pending: qs.filter(q => q.status !== 'mastered').length,
      weakPoints: weak, reasons
    };

    try {
      const text = await AI.generateReport(payload);
      r.data = Object.assign({}, payload, text);
    } catch (err) {
      U.toast(err.message, 'err');
      r.data = null;
    } finally {
      r.loading = false;
      this.render();
    }
  },

  copyReport() {
    const d = this.state.report.data;
    if (!d) return;
    const stu = this.state.students.find(s => s.id === this.state.report.studentId);
    const text = [
      `【${stu.name} · ${d.period}学情】`,
      d.summary,
      ``,
      `新增错题 ${d.added} 道，攻克 ${d.mastered} 道，待攻克 ${d.pending} 道。`,
      ``,
      `进步：${d.progress}`,
      ``,
      `下周重点：${d.focus}`,
      ``,
      `建议：${d.advice}`
    ].join('\n');
    navigator.clipboard.writeText(text)
      .then(() => U.toast('已复制，可以直接粘到微信'))
      .catch(() => U.toast('复制失败，手动选一下吧', 'err'));
  },

  /* ---------- 课后一条微信 ---------- */
  noteFor(id) {
    this.state.note.studentId = id;
    this.state.note.data = null;
    this.go('note');
  },

  setNoteStu(v) { this.state.note.studentId = v; this.state.note.data = null; this.render(); },
  setNoteDays(v) { this.state.note.days = +v; this.state.note.data = null; this.render(); },

  viewNote() {
    const st = this.state, n = st.note;
    const stu = st.students.find(s => s.id === n.studentId);
    const picker = `
      <div class="card" style="padding:12px">
        <div class="grid2" style="gap:8px;margin-bottom:8px">
          <select class="input" onchange="App.setNoteStu(this.value)">
            <option value="">— 选学生 —</option>
            ${st.students.map(s => `<option value="${s.id}" ${n.studentId === s.id ? 'selected' : ''}>${U.esc(s.name)}</option>`).join('')}
          </select>
          <select class="input" onchange="App.setNoteDays(this.value)">
            <option value="1" ${n.days === 1 ? 'selected' : ''}>今天这节课</option>
            <option value="3" ${n.days === 3 ? 'selected' : ''}>最近 3 天</option>
            <option value="7" ${n.days === 7 ? 'selected' : ''}>最近一周</option>
          </select>
        </div>
        <button class="btn primary block" onclick="App.makeNote()" ${n.studentId && !n.loading ? '' : 'disabled'}>
          ${n.loading ? '正在写…' : '生成一条'}
        </button>
      </div>`;

    if (!stu) return picker + '<div class="empty"><p>先选一个学生</p></div>';
    if (!n.data) return picker + '<div class="empty"><p>点上面生成，出来直接复制就能发</p></div>';

    return picker + `
      <div class="notecard">
        <div class="nc-text" id="noteText">${U.esc(n.data.text)}</div>
        <p class="nc-hint">${n.data._template
          ? '这是模板文字（没接模型或生成失败时兜底）。接上模型后会更贴这个学生的实际情况。'
          : '内容都来自系统里的真实记录，没有编造。发之前顺手改成你平时的语气更好。'}</p>
      </div>
      <div class="grid2" style="margin-top:12px">
        <button class="btn primary" onclick="App.copyNote()">复制去微信</button>
        <button class="btn" onclick="App.makeNote()">换个说法</button>
      </div>`;
  },

  async makeNote() {
    const st = this.state, n = st.note;
    const stu = st.students.find(s => s.id === n.studentId);
    if (!stu) return;
    n.loading = true;
    this.render();

    const qs = st.questions.filter(q => q.studentId === stu.id);
    const from = U.addDays(-n.days + 1);
    const taught = qs
      .filter(q => (q.date || '') >= from)
      .slice(0, 5)
      .map(q => ({ kpName: q.kpName, reason: q.reason }));

    // 只取最近那一天的复习记录，混进更早的会把「这次做对了」说错
    let lastDay = '';
    qs.forEach(q => (q.reviewLog || []).forEach(l => { if (l.date > lastDay) lastDay = l.date; }));
    let reviewOk = 0, reviewBad = 0;
    if (lastDay) {
      qs.forEach(q => (q.reviewLog || []).forEach(l => {
        if (l.date !== lastDay) return;
        if (l.ok) reviewOk++; else reviewBad++;
      }));
    }
    const focus = this.aggByKP(qs.filter(q => q.status !== 'mastered'))[0]?.name || '';

    try {
      n.data = await AI.generateLessonNote({ student: stu, taught, reviewOk, reviewBad, focus });
    } catch (err) {
      U.toast(err.message, 'err');
      n.data = null;
    } finally {
      n.loading = false;
      this.render();
    }
  },

  copyNote() {
    const t = this.state.note.data?.text;
    if (!t) return;
    navigator.clipboard.writeText(t)
      .then(() => U.toast('已复制，粘到微信直接发'))
      .catch(() => U.toast('复制失败，长按文字自己选一下', 'err'));
  },

  /** 用 canvas 画一张 750 宽的卡片（先试画一遍量高度，再正式画） */
  _reportCanvas() {
    const d = this.state.report.data;
    if (!d) return null;
    const stu = this.state.students.find(s => s.id === this.state.report.studentId);
    const W = 750, PAD = 48, CW = W - PAD * 2;
    const F = '"PingFang SC","Microsoft YaHei",sans-serif';
    const NO_START = '。，、；：？！）》」』”';

    const probe = document.createElement('canvas').getContext('2d');
    const wrap = (text, font, maxW) => {
      probe.font = font;
      const lines = [];
      let line = '';
      [...String(text || '')].forEach(ch => {
        const t = line + ch;
        if (probe.measureText(t).width > maxW && line) {
          if (NO_START.includes(ch)) { lines.push(t); line = ''; }
          else { lines.push(line); line = ch; }
        } else line = t;
      });
      if (line) lines.push(line);
      return lines;
    };

    const fName = `600 44px ${F}`, fMeta = `26px ${F}`, fNum = `600 52px ${F}`;
    const fLabel = `24px ${F}`, fSum = `500 30px ${F}`, fK = `500 26px ${F}`, fBody = `26px ${F}`, fFoot = `24px ${F}`;
    const LH_SUM = 46, LH_BODY = 40;

    const sumLines = wrap(d.summary, fSum, CW);
    const blocks = [
      { k: '进步', t: d.progress },
      { k: '重点', t: d.focus },
      { k: '建议', t: d.advice }
    ].map(b => ({ ...b, lines: wrap(b.t, fBody, CW) }));

    const draw = (c) => {
      c.fillStyle = '#ffffff';
      c.fillRect(0, 0, W, 3000);
      c.fillStyle = '#2563eb';
      c.fillRect(0, 0, W, 5);

      let y = 52;
      c.fillStyle = '#16181d';
      c.font = fName;
      c.fillText(stu.name, PAD, y + 42);
      y += 60;
      c.fillStyle = '#6b7280';
      c.font = fMeta;
      c.fillText(`${stu.grade} · ${d.period}`, PAD, y + 22);
      y += 44;

      const nums = [[d.added, '新增错题'], [d.mastered, '已攻克'], [d.pending, '待攻克']];
      const colW = CW / 3;
      nums.forEach(([n, label], i) => {
        const x = PAD + i * colW;
        c.fillStyle = '#16181d';
        c.font = fNum;
        c.fillText(String(n), x, y + 50);
        c.fillStyle = '#6b7280';
        c.font = fLabel;
        c.fillText(label, x, y + 86);
      });
      y += 108;

      c.strokeStyle = '#e6e8eb';
      c.lineWidth = 1;
      c.beginPath(); c.moveTo(PAD, y); c.lineTo(W - PAD, y); c.stroke();
      y += 46;

      c.fillStyle = '#16181d';
      c.font = fSum;
      sumLines.forEach(l => { c.fillText(l, PAD, y + 22); y += LH_SUM; });
      y += 22;

      blocks.forEach(b => {
        c.fillStyle = '#2563eb';
        c.font = fK;
        c.fillText(b.k, PAD, y + 20);
        y += 38;
        c.fillStyle = '#3f444c';
        c.font = fBody;
        b.lines.forEach(l => { c.fillText(l, PAD, y + 16); y += LH_BODY; });
        y += 20;
      });

      y += 6;
      c.fillStyle = '#9aa0a8';
      c.font = fFoot;
      c.fillText('数学 · 学情简报', PAD, y + 22);
      return y + 22;
    };

    const endY = draw(probe);
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = Math.round(endY + 46);
    draw(cv.getContext('2d'));
    return cv;
  },

  /** 手机上直接调系统分享面板发微信；不支持就退回下载 */
  async saveReportImage() {
    const cv = this._reportCanvas();
    if (!cv) return;
    const stu = this.state.students.find(s => s.id === this.state.report.studentId);
    const blob = await new Promise(resolve => cv.toBlob(resolve, 'image/png'));
    if (!blob) { U.toast('图片生成失败，换个浏览器试试', 'err'); return; }
    const how = await this._saveBlob(blob, `${stu.name}-学情-${U.today()}.png`, '学情图片');
    if (how === 'cancel') return;
    U.toast(how === 'share' ? '已打开分享，选微信发给家长' : '图片已保存');
  },
  /* ---------- 使用说明 ---------- */
  /**
   * 应用内的小手册：只讲「今天要做什么」，不搬运完整文档。
   * 每一步用原生 details 折叠，做到哪步不确定就点哪步，底部能直接跳到对应页面。
   */
  viewGuide() {
    const step = (n, title, body, action = '', open = false) => `
      <details class="gstep" ${open ? 'open' : ''}>
        <summary><span class="n">${n}</span>${title}</summary>
        <div class="gbody">${body}${action}</div>
      </details>`;

    return `
      <div class="card" style="background:var(--primary-soft);border-color:#dbe6ff;margin-bottom:12px">
        <p class="card-t" style="color:var(--primary)">最小可用流程</p>
        <p style="font-size:14px;line-height:1.85;margin:0">
          <b>建学生 → 接 AI → 拍一张卷 → 确认入库 → 明天回来复习</b><br>
          五步就能跑通。下面每一步点开都有细节，做到哪步不确定就看哪步。
        </p>
      </div>

      <button class="btn block" style="margin-bottom:12px" onclick="App.go('manual')">看完整手册 · 按章节查</button>

      ${step(1, '先建一个学生', `
        <p>首页右上角 → <b>学生</b> → 添加学生。</p>
        <ul>
          <li><b>年级一定要填对</b>：AI 只在这个年级的考点里挑，填错等于给它指错方向。</li>
          <li>排课方式选「按具体日期」，把接下来几次课排进去，错题才会自动排到下次课前。</li>
          <li>课时包可选：填总课时和已上次数，之后课表打卡自动扣。</li>
        </ul>`, '<button class="btn primary" onclick="App.openStudentForm()">添加学生</button>', true)}

      ${step(2, '接一个 AI（不接也能用）', `
        <p>右上角齿轮 → <b>AI 识别</b> → 选 DeepSeek → 粘 API Key → 点<b>测试连接</b>。</p>
        <ul>
          <li>测试会先让模型回一句话，再让它读一张写着 742 的图，两条都通过才算通。</li>
          <li>不填 Key 也能手动加题、复习、组卷，只是拍照识别会返回示例数据。</li>
        </ul>`, '<button class="btn" onclick="App.go(\'settings\')">去设置</button>')}

      ${step(3, '拍一整卷', `
        <p>底部「录题」→ 顶部选学生 → 点大方块拍照（可多张）→ 开始识别。</p>
        <ul>
          <li>一页一张、平铺、正着拍、光线均匀，切题会准很多。</li>
          <li>卷子上要有红叉或扣分，AI 靠批改痕迹判断哪道错了。</li>
          <li>识别中途卡住可以取消，<b>已经认完的会保留</b>。</li>
        </ul>`, '<button class="btn primary" onclick="App.go(\'capture\')">去拍卷</button>')}

      ${step(4, '确认台：逐题核对', `
        <p>AI 只是给建议，最终由你确认。重点看四件事：</p>
        <ul>
          <li><b>学生认错了</b>：顶部下拉换成对的人。</li>
          <li><b>图切歪了</b>：点小图重新框选。</li>
          <li><b>考点不对</b>：下拉换一个。错因默认收在「错因」按钮里，点开再选。</li>
          <li><b>多认或漏认</b>：多的点「不是错题」，漏的点「手动加一道」。</li>
        </ul>`)}

      ${step(5, '每天：看课表、打卡', `
        <p>底部「课表」：上面一排 7 天，点哪天看哪天。</p>
        <ul>
          <li>每节课右边的 <b>✓</b> = 上完了，扣一次课时；再点一次取消。</li>
          <li><b>⊘</b> = 请假或停课，这天的错题复习会自动顺延到下次课。</li>
          <li>剩 2 次课时的学生会出现在「该续费了」。</li>
        </ul>`, '<button class="btn primary" onclick="App.go(\'schedule\')">去看课表</button>')}

      ${step(6, '复习：按遗忘曲线', `
        <p>首页红卡「N 道错题今天该复习了」→ 开始。</p>
        <ul>
          <li>一次一道，学生拿纸笔重做，你再点「做对了 / 还是错」。</li>
          <li>做对往后推 1→3→7→15→30 天，走完五档才算掌握；做错退回一档，明天再来。</li>
          <li>排了课的学生，复习优先排到下一次真实上课日。</li>
        </ul>`)}

      ${step(7, '组卷打印（建议电脑）', `
        <p>底部「组卷」→ 选学生 → 勾题或一键选题 → 生成重做卷 → 打印 / 存 PDF。</p>
        <ul>
          <li>默认淡化红笔批注，孩子不能照着自己上次的错解抄。</li>
          <li>手机打印排版容易乱，尽量在电脑上做。</li>
        </ul>`)}

      ${step(8, '发给家长', `
        <p>学生详情 →「生成周报」，可以复制文字，或「存成图片」直接调分享面板发微信。</p>
        <p>课后当晚用「课后发条微信给家长」，是口语化的当天反馈，不用等周末。</p>`)}

      ${step(9, '备份：唯一防丢的手段', `
        <p>右上角齿轮 → <b>加密导出</b> → 设口令（至少 8 位）。</p>
        <ul>
          <li>数据只在你这台浏览器里，<b>清缓存就没了</b>。超过 7 天没备份，首页会提醒。</li>
          <li>口令丢了数据就解不开，没有找回这回事，选一个自己记得住的。</li>
          <li>换设备：老设备导出全部 → 新设备导入 → 合并。</li>
        </ul>`, '<button class="btn" onclick="App.go(\'settings\')">去备份</button>')}

      <div class="card">
        <p class="card-t">几个常见问题</p>
        <p style="font-size:13px;line-height:1.8;margin:0;color:var(--sub)">
          <b>微信里打开看不到学生？</b>微信内置浏览器是独立存储，用系统浏览器打开。<br>
          <b>手机和电脑数据不通？</b>正常，没有云端。用加密备份或「手机传题」搬。<br>
          <b>点测试连接报 401？</b>Key 错了或过期，去服务商后台重新复制。<br>
          <b>打印排版乱？</b>多半是在手机上打印，换电脑。
        </p>
      </div>

      <button class="btn ghost block" style="margin-top:4px" onclick="App.go('settings')">回设置</button>
    `;
  },

  /** 完整手册：正文在 js/manual.js，这里只负责套壳和返回 */
  viewManual() {
    const body = (typeof MANUAL_HTML === 'string' && MANUAL_HTML)
      ? MANUAL_HTML
      : '<div class="card"><p style="margin:0;font-size:13px;color:var(--sub)">手册内容没加载出来，刷新页面再试一次。</p></div>';
    return `
      ${body}
      <button class="btn ghost block" style="margin-top:4px" onclick="App.go('guide')">回使用说明</button>
    `;
  },

  /** 目录跳到某一节：先展开 details 再滚动。不用 hash，避免和单页路由打架 */
  jumpTo(id) {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.tagName === 'DETAILS') el.open = true;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  },

  /* ---------- 设置 ---------- */
  viewSettings() {
    const c = AI.cfg();
    const preset = AI.PRESETS[c.provider] || {};
    const lastExport = Number(localStorage.getItem('last_export_at') || 0);
    const pending = this.state.questions.filter(q => (Number(q.updatedAt) || 0) > lastExport).length;
    return `
      <button class="btn primary block" style="margin-bottom:12px" onclick="App.go('guide')">使用说明 · 3 分钟上手</button>

      <div class="card">
        <p class="card-t">AI 识别</p>
        <div class="field"><label>服务商</label>
          <select class="input" onchange="App.onProviderChange(this.value)">
            ${Object.entries(AI.PRESETS).map(([k, v]) => `<option value="${k}" ${c.provider === k ? 'selected' : ''}>${v.name}</option>`).join('')}
          </select>
          <p style="font-size:12px;color:var(--sub);margin:6px 0 0">${preset.hint || ''}</p>
        </div>
        <div class="field"><label>API Key</label>
          <input class="input" type="password" id="s-key" value="${U.esc(c.apiKey)}" placeholder="sk-..." autocomplete="off">
          <p style="font-size:12px;color:var(--sub);margin:6px 0 0">只存在你这台机器的浏览器里，不上传任何服务器</p>
        </div>
        <div class="grid2" style="gap:10px">
          <div class="field"><label>视觉模型</label><input class="input" id="s-model" value="${U.esc(c.model)}"></div>
          <div class="field"><label>文本模型</label><input class="input" id="s-textmodel" value="${U.esc(c.textModel || '')}"></div>
        </div>
        <div class="grid2" style="gap:10px">
          <button class="btn primary" onclick="App.saveAICfg()">保存</button>
          <button class="btn" onclick="App.runTest()">测试连接</button>
        </div>
        <div id="aitest"></div>
        <p style="font-size:12px;color:var(--sub);margin:12px 0 0;line-height:1.6">测试会先让文本模型回一句话，再发一张写着 742 的图看它能不能读出来。<br>文本通了才会保存，没通的话原来的配置不动。<br>DeepSeek 一个模型全包，一张卷子约一两分钱；通义 VL 拆卷更稳但贵几十倍。</p>
      </div>

      <div class="card">
        <p class="card-t">打印</p>
        <div class="row" style="cursor:pointer" onclick="App.toggleCleanPrint()">
          <div class="main">
            <div class="t">淡化批改痕迹</div>
            <div class="s">重做卷把红笔叉和批注涂淡，孩子不能照着自己的错解抄</div>
          </div>
          <span class="tag ${this.state.cleanPrint !== false ? 'ok' : ''}">${this.state.cleanPrint !== false ? '已开' : '已关'}</span>
        </div>
        <p style="font-size:12px;color:var(--sub);margin:10px 0 0;line-height:1.6">只处理打印输出，库里的原图不动。卷子是黑白印刷时可以关掉，省一点处理时间。</p>
      </div>

      <div class="card">
        <p class="card-t">手机传题</p>
        <p style="font-size:13px;color:var(--sub);margin:0 0 12px;line-height:1.7">
          手机拍完、AI 拆好的题直接传到这台电脑，不用导来导去。<br>
          前提：电脑上跑着 <b>serve.js</b>，手机和电脑连同一个 WiFi。
        </p>
        <button class="btn block" style="margin-bottom:10px" onclick="App.showLanUrl()">查手机该输的地址</button>
        <div id="lanInfo" style="margin-bottom:10px"></div>
        <button class="btn primary block" onclick="App.pullFromPhone()">收取手机传来的题</button>
        <p style="font-size:12px;color:#8a9099;margin:10px 0 0;line-height:1.6">手机传来的题会暂存在电脑项目目录的 <b>.inbox.json</b> 里，电脑收取后自动清空。线上网页版（GitHub Pages）没有这个后端，点了会提示失败；那种情况请用下面的「加密仓库」搬数据。</p>
      </div>

      <div class="card">
        <p class="card-t">数据</p>
        <div class="row"><div class="main"><div class="t">学生 ${this.state.students.length} 人</div><div class="s">错题 ${this.state.questions.length} 道</div></div></div>
        <div style="display:flex;gap:10px;margin-top:12px">
          <button class="btn" style="flex:1" onclick="App.exportData()">导出备份</button>
          <button class="btn" style="flex:1" onclick="App.importData()">导入备份</button>
        </div>
        <button class="btn danger block" style="margin-top:10px" onclick="App.clearAll()">清空全部数据</button>
        <p style="font-size:12px;color:var(--sub);margin:10px 0 0;line-height:1.65">
          数据存在<b>这台设备</b>的浏览器里，和别的手机、电脑互不相通。<br>
          上次导出：${this._fmtWhen(lastExport)}${pending ? `，之后改动 <b>${pending}</b> 道` : '，没有新改动'}
        </p>
      </div>

      <div class="card">
        <p class="card-t">应用锁定</p>
        <p style="font-size:13px;color:var(--sub);margin:0 0 12px;line-height:1.6">
          ${Lock.isEnabled()
            ? '已开启。每次打开这个网页要先输口令。'
            : '没开。开了以后别人打开你的浏览器，得先过口令这一关。'}
        </p>
        ${Lock.isEnabled()
          ? '<button class="btn block" onclick="App.openLockOff()">关闭锁定</button>'
          : '<button class="btn block" onclick="App.openLockOn()">开启锁定</button>'}
        <p style="font-size:12px;color:#8a9099;margin:10px 0 0;line-height:1.6">这是界面锁，数据在浏览器里仍是明文。挡得住顺手点开的人，挡不住会开 F12 的人。</p>
      </div>

      <div class="card">
        <p class="card-t">手机 ⇄ 电脑</p>
        <p style="font-size:13px;color:var(--sub);margin:0 0 12px;line-height:1.65">
          两台设备各存各的。要互通就靠这个加密包搬一次：<b>新的一台先导全量，之后只导变化</b>。合并时按修改时间取新的，不会盖掉你后来改的东西。
        </p>
        <div class="grid2" style="gap:10px">
          <button class="btn primary" onclick="App.openVaultExport()">导出加密包</button>
          <button class="btn" onclick="App.openVaultImport()">导入加密包</button>
        </div>
        <p style="font-size:12px;color:var(--sub);margin:10px 0 0;line-height:1.65">
          手机上点导出会直接弹系统分享，选隔空投送、微信或存到文件都行，不用去文件夹里翻。<br>
          口令丢了数据就解不开，没有找回。
        </p>
        ${Vault.supported ? '' : '<p style="font-size:12px;color:var(--danger);margin:10px 0 0">当前环境不支持 Web Crypto，需要 https 或 localhost</p>'}
      </div>

      <div class="card">
        <p class="card-t">知识点覆盖 · ${CURRICULUM.region}</p>
        <div class="row"><div class="main"><div class="t">初中</div><div class="s">六册 · ${CURRICULUM.junior}</div></div><span class="tag blue">${KP_LIST.filter(k => k.stage === 'j').length} 个考点</span></div>
        <div class="row"><div class="main"><div class="t">高中</div><div class="s">必修 + 选必 · ${CURRICULUM.senior}</div></div><span class="tag blue">${KP_LIST.filter(k => k.stage === 's').length} 个考点</span></div>
        <p style="font-size:12px;color:var(--sub);margin:12px 0 0;line-height:1.6">${CURRICULUM.exam}。章节顺序按北师大版排，跟你手上教材一致。</p>
      </div>

      <div class="card">
        <p class="card-t">演示数据</p>
        <button class="btn block" onclick="App.seedDemo()">灌一批演示学生和错题</button>
      </div>

      <p style="text-align:center;font-size:12px;color:var(--sub);padding:16px 0">错题本 v1.2 · 深圳 · 北师大初中 + 人教A高中 · 数据本地存储</p>`;
  },

  /** 查手机该访问的局域网地址。线上版没有这个接口，会走 catch */
  async showLanUrl() {
    const box = document.getElementById('lanInfo');
    if (!box) return;
    box.innerHTML = '<div class="tag">查询中…</div>';
    try {
      const res = await fetch('/api/lan', { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('no backend');
      const d = await res.json();
      const list = (d.all && d.all.length) ? d.all : [{ ip: d.ip, name: '' }];
      box.innerHTML = `
        <p style="font-size:12px;color:var(--sub);margin:0 0 6px">手机上打开下面任意一条，能打开的那条就是对的：</p>
        ${list.map(x => `<div class="tag ok" style="display:block;padding:8px 11px;font-size:13px;margin-bottom:6px">
          http://${U.esc(x.ip)}:${U.esc(d.port)}${x.name ? ` <span style="opacity:.6;font-weight:400">· ${U.esc(x.name)}</span>` : ''}
        </div>`).join('')}`;
    } catch (e) {
      box.innerHTML = '<div class="tag warn" style="padding:9px 12px;font-size:13px">没连上本机后端。要么你在用线上网页版，要么 serve.js 没启动</div>';
    }
  },

  onProviderChange(p) {    const preset = AI.PRESETS[p];
    AI.save({ provider: p, baseUrl: preset.baseUrl, model: preset.model, textModel: preset.textModel });
    this.render();
  },

  saveAICfg() {
    AI.save({
      apiKey: document.getElementById('s-key').value.trim(),
      model: document.getElementById('s-model').value.trim(),
      textModel: document.getElementById('s-textmodel').value.trim()
    });
    U.toast('已保存');
    this.render();
  },

  /** 连通测试：测的就是你输入框里现在写的东西，不用先点保存 */
  async runTest() {
    const box = document.getElementById('aitest');
    if (!box || this._testing) return;

    const key = document.getElementById('s-key').value.trim();
    const model = document.getElementById('s-model').value.trim();
    const textModel = document.getElementById('s-textmodel').value.trim();

    if (!key) {
      box.innerHTML = '<div class="aitest"><div class="at-row"><span class="at-dot bad">!</span>' +
        '<div class="at-body"><div class="at-top"><span class="at-name">还没填 Key</span></div>' +
        '<div class="at-msg bad">先把 API Key 贴进来，再点测试。</div></div></div></div>';
      return;
    }
    if (!model) {
      box.innerHTML = '<div class="aitest"><div class="at-row"><span class="at-dot bad">!</span>' +
        '<div class="at-body"><div class="at-top"><span class="at-name">还没填视觉模型</span></div>' +
        '<div class="at-msg bad">模型名留空就没法拍照识别。DeepSeek 填 deepseek-flash。</div></div></div></div>';
      return;
    }

    // 只在内存里用输入框的值去测，不写盘。测通了才保存，
    // 免得粘错半截 Key 点一下测试，把原来能用的 Key 覆盖掉。
    this._testing = true;
    const draft = { apiKey: key, model, textModel };
    const c = Object.assign({}, AI.cfg(), draft);
    box.innerHTML = `<div class="aitest">
      <div class="at-head">${this._testHead(c)}<br>${U.esc(c.baseUrl)}</div>
      <div class="at-row"><span class="at-dot wait"></span><div class="at-body"><div class="at-top"><span class="at-name">文本通路</span></div><div class="at-msg">等模型回一句话…</div></div></div>
      <div class="at-row"><span class="at-dot wait"></span><div class="at-body"><div class="at-top"><span class="at-name">视觉通路</span></div><div class="at-msg">排队中</div></div></div>
    </div>`;

    let r;
    try {
      r = await AI.testConnection(draft);
    } catch (e) {
      r = { meta: c, text: { ok: false, ms: 0, error: e.message, hint: '' }, vision: { ok: false, ms: 0, error: '未执行', hint: '' } };
    }
    this._testing = false;

    // 文本通了就说明 Key、地址、模型名都对，这时候才落盘
    const pass = !!(r && r.text && r.text.ok);
    if (pass) AI.save(draft);

    const holder = document.getElementById('aitest');
    if (!holder) return; // 用户中途切走了
    holder.innerHTML = this._testHTML(r, pass);
  },

  _testHead(m) {
    const same = (m.textModel || m.model) === m.model;
    const models = same
      ? `模型 <b>${U.esc(m.model || '')}</b>`
      : `视觉 <b>${U.esc(m.model || '')}</b> · 文本 <b>${U.esc(m.textModel || '')}</b>`;
    return `测试对象 <b>${U.esc(m.provider || '')}</b> · ${models}`;
  },

  _testHTML(r, pass) {
    const row = (name, d) => {
      const ok = d && d.ok;
      const ms = d && d.ms ? (d.ms < 1000 ? `${d.ms}ms` : `${(d.ms / 1000).toFixed(1)}s`) : '';
      const msg = !d ? '未执行'
        : ok ? (d.reply ? `回：${U.esc(d.reply)}` : '通')
        : U.esc(d.error || '失败');
      return `<div class="at-row">
        <span class="at-dot ${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✕'}</span>
        <div class="at-body">
          <div class="at-top"><span class="at-name">${name}</span><span class="at-ms">${ms}</span></div>
          <div class="at-msg ${ok ? '' : 'bad'}">${msg}</div>
          ${d && d.hint ? `<div class="at-hint">${U.esc(d.hint)}</div>` : ''}
        </div>
      </div>`;
    };

    let verdict, bad = false;
    const t = r.text || {}, v = r.vision || {};
    if (!t.ok) {
      bad = true;
      verdict = '文本就不通，问题在 Key、接口地址或网络，跟模型认不认图无关。先把上面这条解决。';
    } else if (v.ok) {
      verdict = '两条通路都通了。可以去拍照试真卷子了。';
    } else if (String(v.error || '').includes('没读对')) {
      verdict = '文本通、也能收图，但读不准图里的数字。拆卷容易切歪，识别完记得逐题核对，或者换通义 VL 再试一次对比。';
    } else {
      bad = true;
      verdict = '文本通，视觉不通。多半是这个模型不支持图片输入，或者模型名写成了纯文本版。';
    }

    return `<div class="aitest">
      <div class="at-head">${this._testHead(r.meta || {})}<br>${U.esc((r.meta || {}).baseUrl || '')}</div>
      ${row('文本通路', r.text)}
      ${row('视觉通路', r.vision)}
      <div class="at-final ${bad ? 'bad' : ''}">${verdict}</div>
      <div class="at-save ${pass ? 'ok' : 'bad'}">${pass
        ? '已保存到本机，可以直接去拍卷了'
        : '这次填的值没有保存，原来的配置还在，改完再测一次'}</div>
    </div>`;
  },

  /* ---------- 加密仓库 ---------- */
  /** 时间戳 → 人话，用于「上次导出」这类的显示 */
  _fmtWhen(ts) {
    if (!ts) return '从未';
    const d = new Date(Number(ts));
    const now = new Date();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    if (d.toDateString() === now.toDateString()) return `今天 ${hm}`;
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  },

  /** 把 Blob 交给系统分享面板；不支持就退回下载 */
  async _saveBlob(blob, filename, title) {
    try {
      const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: title || filename });
        return 'share';
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return 'cancel';
      // 分享通道被拒就退回下载，不让用户卡住
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    return 'download';
  },

  async openVaultExport() {
    if (!Vault.supported) { U.toast('当前环境不支持加密，需 https 或 localhost', 'err'); return; }
    const since = Number(localStorage.getItem('last_export_at') || 0);
    const changed = this.state.questions.filter(q => (Number(q.updatedAt) || 0) > since);
    // 体积按「裁图 + 每卷一份整卷图」算。整卷图现在不跟着题走，同一张卷只算一次
    const paperMap = {};
    (await DB.all('papers')).forEach(p => { paperMap[p.id] = p; });
    const seenPaper = new Set();
    const bytes = changed.reduce((a, q) => {
      let n = a + (q.image ? q.image.length * 0.75 : 0);
      if (q.paperId && !seenPaper.has(q.paperId)) {
        seenPaper.add(q.paperId);
        const p = paperMap[q.paperId];
        if (p && p.image) n += p.image.length * 0.75;
      }
      return n;
    }, 0);
    const sizeTxt = bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(bytes / 1024))}KB`;
    this.modal(`
      <h3>加密导出</h3>
      <p class="sheet-sub">口令丢了数据就解不开，没有找回这回事。想清楚再设。</p>
      <div class="field"><label>设置口令</label>
        <input class="input" type="password" id="vp1" autocomplete="new-password" placeholder="至少 8 位，长一点更好"></div>
      <div class="field"><label>再输一次</label>
        <input class="input" type="password" id="vp2" autocomplete="new-password"></div>
      <div id="vp-hint" style="font-size:12px;color:var(--sub);margin:-4px 0 14px;min-height:18px"></div>
      <div class="grid2" style="gap:10px">
        <button class="btn" onclick="App.doVaultExport('all')">导出全部</button>
        <button class="btn primary" onclick="App.doVaultExport('delta')">仅导变化</button>
      </div>
      <p style="font-size:12px;color:var(--sub);margin:12px 0 4px;line-height:1.65">
        上次导出：${this._fmtWhen(since)}<br>
        之后改动 <b>${changed.length}</b> 道，约 ${changed.length ? sizeTxt : '0KB'}<br>
        另一台设备必须已经导过一次完整数据，否则只导变化会缺东西。
      </p>
      <button class="btn ghost block" style="margin-top:12px" onclick="App.closeModal()">取消</button>`);
    setTimeout(() => {
      const el = document.getElementById('vp1');
      if (!el) return;
      el.focus();
      el.oninput = () => {
        const s = Vault.strength(el.value);
        const txt = ['太短了', '有点弱，再加长些', '可以了', '很强'][s];
        const h = document.getElementById('vp-hint');
        if (h) h.textContent = el.value ? `强度：${txt}` : '';
      };
    }, 40);
  },

  async doVaultExport(scope = 'all') {
    const p1 = document.getElementById('vp1').value;
    const p2 = document.getElementById('vp2').value;
    if (p1.length < 8) { U.toast('口令至少 8 位', 'err'); return; }
    if (p1 !== p2) { U.toast('两次输入不一致', 'err'); return; }
    try {
      const since = Number(localStorage.getItem('last_export_at') || 0);
      let questions = this.state.questions;
      if (scope === 'delta') {
        questions = questions.filter(q => (Number(q.updatedAt) || 0) > since);
        if (!questions.length) { U.toast('自上次导出后没有改动，不用导', 'err'); return; }
      }
      U.toast('正在加密…');
      // 整卷图存在单独的 papers 表里，备份必须带上，否则导到新设备后没法重新框选。
      // 增量包只带被引用到的那些，不把整个 papers 表塞进去。
      const allPapers = await DB.all('papers');
      const usedIds = new Set(questions.map(q => q.paperId).filter(Boolean));
      const papers = scope === 'delta' ? allPapers.filter(p => usedIds.has(p.id)) : allPapers;
      const payload = {
        students: this.state.students,
        questions,
        papers,
        scope,
        since,
        exportedAt: new Date().toISOString(),
        counts: { students: this.state.students.length, questions: questions.length, papers: papers.length }
      };
      const sealed = await Vault.seal(payload, p1);
      const blob = new Blob([JSON.stringify(sealed, null, 2)], { type: 'application/json' });
      const name = `错题-${scope === 'delta' ? '增量' : '全量'}-${U.today()}.vault.json`;
      const how = await this._saveBlob(blob, name, '错题同步包');
      if (how === 'cancel') return;
      localStorage.setItem('last_export_at', String(Date.now()));
      localStorage.setItem('backup_at', String(Date.now()));
      this.closeModal();
      U.toast(how === 'share' ? `已分享 ${questions.length} 道` : `已导出 ${questions.length} 道`);
    } catch (err) {
      U.toast('导出失败：' + err.message, 'err');
    }
  },

  openVaultImport() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const payload = JSON.parse(await f.text());
        if (payload.format !== 'math-wrongbook-vault') throw new Error('这不是加密备份文件');
        this.state._pendingVault = payload;
        this.modal(`
          <h3>导入加密包</h3>
          <p class="sheet-sub">${U.esc(payload.createdAt?.slice(0, 10) || '')} 导出的备份，输入当时设的口令</p>
          <div class="field"><label>口令</label>
            <input class="input" type="password" id="vi1" autocomplete="off"></div>
          <div style="display:flex;gap:10px;margin-top:18px">
            <button class="btn" style="flex:1" onclick="App.closeModal()">取消</button>
            <button class="btn primary" style="flex:1" onclick="App.doVaultImport()">解密导入</button>
          </div>`);
        setTimeout(() => document.getElementById('vi1')?.focus(), 40);
      } catch (err) {
        U.toast('读取失败：' + err.message, 'err');
      }
    };
    inp.click();
  },

  async doVaultImport() {
    const pw = document.getElementById('vi1').value;
    const payload = this.state._pendingVault;
    if (!payload) return;
    try {
      U.toast('正在解密…');
      const data = await Vault.open(payload, pw);
      if (!data.students || !data.questions) throw new Error('内容不完整');
      const merge = await this.askImportMode(data);
      if (!merge) { this.state._pendingVault = null; return; }
      if (merge === 'replace') {
        await DB.clear('students');
        await DB.clear('questions');
        await DB.clear('papers');
        await DB.bulk('students', data.students);
        await DB.bulk('questions', data.questions);
        if (data.papers && data.papers.length) await DB.bulk('papers', data.papers);
        await this.reload();
        this.closeModal();
        this.state._pendingVault = null;
        this.render();
        U.toast(`已替换为 ${data.students.length} 人、${data.questions.length} 道`);
        return;
      }
      // 合并：两台设备各自建的同名学生 id 不同，先按「姓名+年级」归一，
      // 再按 updatedAt 比新旧，避免手机上的修改被电脑的旧版盖掉。
      const { map } = this._mergeStudents(data.students);
      const stRes = this._mergeByTime(this.state.students, data.students, map);
      const qRes = this._mergeByTime(this.state.questions, data.questions, map);
      // 先落整卷图，再落题，避免出现「题在、图不在」的中间状态
      if (data.papers && data.papers.length) await DB.bulk('papers', data.papers);
      await DB.bulk('students', stRes.toWrite);
      await DB.bulk('questions', qRes.toWrite);
      await DB.gcPapers();
      await this.reload();
      this.closeModal();
      this.state._pendingVault = null;
      this.render();
      const parts = [];
      if (qRes.added) parts.push(`新增 ${qRes.added} 道`);
      if (qRes.updated) parts.push(`更新 ${qRes.updated} 道`);
      if (stRes.added) parts.push(`新增 ${stRes.added} 人`);
      U.toast(parts.length ? '已合并：' + parts.join('，') : '没有新内容，本地已是最新');
    } catch (err) {
      U.toast(err.message, 'err');
    }
  },

  /**
   * 按 id + updatedAt 合并：外来记录比本地新才覆盖。
   * 覆盖时保留本地有、外来为空的字段（图片没跟着传过来的情况很常见）。
   */
  _mergeByTime(localList, incomingList, idMap) {
    const byId = {};
    (localList || []).forEach(x => { byId[x.id] = x; });
    const out = { toWrite: [], added: 0, updated: 0, kept: 0 };
    const KEEP = [
      'image', 'paperId', 'fullImage', 'stem', 'stemFull', 'answer', 'solution',
      'difficulty', 'reason', 'note', 'kpId', 'kpName', 'chapter',
      'lessonMode', 'lessonWeekday', 'lessonTime', 'lessonEndTime', 'lessons'
    ];
    (incomingList || []).forEach(raw => {
      if (!raw || !raw.id) return;
      const item = Object.assign({}, raw);
      if (idMap) {
        if (idMap[item.id]) item.id = idMap[item.id];
        if (item.studentId && idMap[item.studentId]) item.studentId = idMap[item.studentId];
      }
      const cur = byId[item.id];
      if (!cur) { out.toWrite.push(item); out.added++; return; }
      const a = Number(item.updatedAt) || 0;
      const b = Number(cur.updatedAt) || 0;
      if (a <= b) { out.kept++; return; }
      const merged = Object.assign({}, cur, item);
      // 只在新值「真的没有」时回填旧值。原来用 !item[k] 判断，会把 0 和 false 也当成空，
      // difficulty=0、lessonWeekday=0（周日）会被旧值覆盖掉。
      KEEP.forEach(k => {
        const v = item[k];
        if ((v === undefined || v === null || v === '') && cur[k] !== undefined) merged[k] = cur[k];
      });
      // 课时是累计值：旧版本导出的包没有这两个字段，或者另一台设备还没记过（0），
      // 不能拿它把本地已经上过的次数冲掉。打卡记录按日期合并，双方各记的各留。
      ['lessonTotal', 'lessonUsed'].forEach(k => {
        const v = item[k];
        if (v === undefined || v === null || v === '' || (Number(v) === 0 && Number(cur[k]) > 0)) merged[k] = cur[k];
      });
      const marks = item.lessonMarks && typeof item.lessonMarks === 'object' ? item.lessonMarks : null;
      merged.lessonMarks = marks
        ? Object.assign({}, cur.lessonMarks || {}, marks)
        : (cur.lessonMarks || {});
      out.toWrite.push(merged);
      out.updated++;
    });
    return out;
  },

  /**
   * 把外来学生并入本地：姓名+年级相同视为同一个人，复用本地 id。
   * 返回 { map: 外来id→本地id, toWrite: 需要写库的学生 }
   */
  _mergeStudents(incoming) {
    const map = {};
    const toWrite = [];
    const local = this.state.students.slice();
    (incoming || []).forEach(s => {
      if (!s || !s.id) return;
      const hit = local.find(x => x.name === s.name && x.grade === s.grade)
        || local.find(x => x.name === s.name);
      if (hit) {
        map[s.id] = hit.id;
        if (!hit.note && s.note) { hit.note = s.note; toWrite.push(hit); }
      } else {
        map[s.id] = s.id;
        local.push(s);
        toWrite.push(s);
      }
    });
    return { map, toWrite };
  },

  askImportMode(data) {
    return new Promise((resolve) => {
      this.modal(`
        <h3>怎么合并</h3>
        <p class="sheet-sub">这个包里有 ${data.students.length} 个学生、${data.questions.length} 道错题</p>
        <button class="btn primary block" style="margin-bottom:10px" onclick="App._resolveImport('merge')">合并到现有数据</button>
        <button class="btn block" style="margin-bottom:10px" onclick="App._resolveImport('replace')">先清空再导入</button>
        <button class="btn ghost block" onclick="App._resolveImport(null)">取消</button>`);
      this._importResolver = resolve;
    });
  },

  _resolveImport(mode) {
    this.closeModal();   // 点取消也得把弹窗关掉，不然停在这没法回去
    if (this._importResolver) { this._importResolver(mode); this._importResolver = null; }
  },

  async exportData() {
    const papers = await DB.all('papers');
    const data = {
      version: 3,
      exportedAt: new Date().toISOString(),
      students: this.state.students,
      questions: this.state.questions,
      papers
    };
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const how = await this._saveBlob(blob, `错题备份-${U.today()}.json`, '错题备份');
    if (how !== 'cancel') {
      try { localStorage.setItem('backup_at', String(Date.now())); } catch (e) { /* 隐私模式忽略 */ }
      U.toast(how === 'share' ? '已分享备份文件' : '已导出备份');
    }
  },

  importData() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json';
    inp.onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        if (!data.students || !data.questions) throw new Error('格式不对');
        if (!confirm(`导入 ${data.students.length} 个学生、${data.questions.length} 道错题？会覆盖同 id 记录`)) return;
        if (data.papers && data.papers.length) await DB.bulk('papers', data.papers);
        await DB.bulk('students', data.students);
        await DB.bulk('questions', data.questions);
        await this.reload();
        this.render();
        U.toast('导入完成');
      } catch (err) { U.toast('导入失败：' + err.message, 'err'); }
    };
    inp.click();
  },

  async clearAll() {
    if (!confirm('清空所有学生和错题？这一步不可撤销，建议先导出备份。')) return;
    if (!confirm('真的确定？数据会全部消失。')) return;
    await DB.clear('students');
    await DB.clear('questions');
    await DB.clear('papers');
    await this.reload();
    this.go('home');
    U.toast('已清空');
  },

  async seedDemo() {
    if (!confirm('会添加几个演示学生和错题，方便你先看效果。继续？')) return;
    const demo = [
      { name: '李思远', grade: '八上' }, { name: '陈雨桐', grade: '八上' },
      { name: '周小雅', grade: '八下' }, { name: '王浩然', grade: '九上' },
      { name: '许嘉禾', grade: '高一' }, { name: '林书言', grade: '高二' }
    ];
    const students = demo.map(d => ({ id: U.uid('s'), name: d.name, grade: d.grade, subject: '数学', note: '', createdAt: Date.now() }));
    await DB.bulk('students', students);
    const reasons = AI.REASONS;
    const qs = [];
    students.forEach((s, si) => {
      const pool = kpByGrade(s.grade);
      const n = 4 + (si % 4);
      for (let i = 0; i < n; i++) {
        const kp = pool[(si * 7 + i * 3) % pool.length];
        const d = new Date(Date.now() - (i * 2 + si) * 86400000);
        const ds = U.dateStr(d);
        qs.push({
          id: U.uid('q'), studentId: s.id, studentName: s.name, grade: s.grade,
          kpId: kp.id, kpName: kp.name, chapter: kp.chapter,
          image: '', fullImage: '', no: String(i * 2 + 3),
          stem: `演示数据：这道题在${kp.name}上出错了`,
          reason: reasons[(si + i) % reasons.length],
          status: 'new', wrongCount: 1 + (i % 3), source: '作业',
          stage: i % 3, nextReview: ds,
          date: ds, createdAt: Date.now() - i * 1000,
          reviewLog: [], variants: []
        });
      }
    });
    await DB.bulk('questions', qs);
    await this.reload();
    this.render();
    U.toast('演示数据已就绪');
  },

  /* ---------- 模态 ---------- */
  modal(html) {
    this.closeModal();
    const m = document.createElement('div');
    m.className = 'mask';
    m.id = 'modal';
    m.innerHTML = `<div class="sheet">${html}</div>`;
    m.onclick = (e) => { if (e.target === m) App.closeModal(); };
    document.body.appendChild(m);
  },

  closeModal() {
    const m = document.getElementById('modal');
    if (m) m.remove();
  }
};

window.App = App;
document.addEventListener('DOMContentLoaded', () => {
  if (typeof Lock !== 'undefined' && Lock.isEnabled()) App.showLockScreen();
  else App.init();
});
