/**
 * AI 层
 * 支持 OpenAI 兼容协议的视觉模型与文本模型（DeepSeek / 通义千问 / 智谱 GLM / 豆包 / 任意自建）
 * 未填 API Key 时全部走 mock，保证界面可以先跑通
 */
const AI = (() => {
  const CFG_KEY = 'ai_config';

  const DEFAULTS = {
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    textModel: 'deepseek-flash',
    apiKey: ''
  };

  const PRESETS = {
    deepseek: {
      name: 'DeepSeek（最便宜）', baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash', textModel: 'deepseek-flash',
      hint: 'V4.1 Flash 原生多模态，一个模型同时干视觉和文本。一张卷子约一两分钱，比通义便宜一个数量级'
    },
    qwen: {
      name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-vl-max-latest', textModel: 'qwen-plus',
      hint: '阿里云百炼申请。视觉 qwen-vl-max 拆卷更稳，一张约 3 分钱，比 DeepSeek 贵一倍多。切题切歪了值得换来对比一次'
    },
    zhipu: {
      name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-4v-plus', textModel: 'glm-4-flash',
      hint: 'bigmodel.cn 申请，glm-4-flash 有免费额度，写周报基本不花钱'
    },
    doubao: {
      name: '豆包', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      model: 'doubao-vision-pro-32k', textModel: 'doubao-pro-32k',
      hint: '火山引擎申请，模型名要填你的接入点 ID'
    }
  };

  // 测试连接时用「输入框里的值」而不写盘，避免测一次就把好 Key 覆盖掉
  let _ovr = null;

  function cfg() {
    let base;
    try {
      base = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CFG_KEY) || '{}'));
    } catch (e) { base = Object.assign({}, DEFAULTS); }
    return _ovr ? Object.assign(base, _ovr) : base;
  }
  function save(partial) {
    const next = Object.assign(cfg(), partial);
    localStorage.setItem(CFG_KEY, JSON.stringify(next));
    return next;
  }
  function ready() { return !!cfg().apiKey; }

  const REASONS = ['概念不清', '计算错误', '审题失误', '步骤遗漏', '无思路'];

  /* ---------------- 通用请求 ---------------- */
  /**
   * @param {object} opt
   *   json       要求模型输出 json
   *   temperature
   *   model
   *   timeout    毫秒，默认 90 秒。弱网/大图时不要让请求无限挂着
   *   signal     AbortSignal，用户点「取消」时中断
   */
  async function chat(messages, opt = {}) {
    const { json = false, temperature = 0.3, model, timeout = 90000, signal } = opt;
    const c = cfg();
    const body = {
      model: model || c.textModel || c.model,
      messages,
      temperature
    };
    if (json) body.response_format = { type: 'json_object' };
    // DeepSeek V4.1 Flash 默认开思考模式。拆卷、出变式这种结构化任务不需要，
    // 开着不仅每张多等二十秒，reasoning token 还按输出价（4~8 元/百万）计费。
    // 其它服务商不认这个字段，只有 deepseek 才加。
    if (c.provider === 'deepseek') body.thinking = { type: 'disabled' };

    const ac = new AbortController();
    let timedOut = false, cancelled = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeout);
    const onAbort = () => { cancelled = true; ac.abort(); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      let res;
      try {
        res = await fetch(c.baseUrl.replace(/\/$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + c.apiKey },
          body: JSON.stringify(body),
          signal: ac.signal
        });
      } catch (e) {
        if (cancelled) { const err = new Error('已取消'); err.cancelled = true; throw err; }
        if (timedOut) throw new Error(`请求超时（${Math.round(timeout / 1000)} 秒没响应）。检查网络，或者把图片拍小一点再试`);
        if (e && e.name === 'AbortError') throw new Error('请求被中断');
        throw new Error('网络请求失败：' + (e && e.message ? e.message : '未知错误'));
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        let detail = errText.slice(0, 200);
        try {
          const j = JSON.parse(errText);
          detail = j?.error?.message || j?.message || j?.error?.code || j?.error || detail;
        } catch (e) { /* 不是 JSON 就保留原文 */ }
        detail = String(detail)
          .replace(/\s*\(request_id:[^)]*\)/ig, '')
          .replace(/\s*\(trace id:[^)]*\)/ig, '')
          .trim();
        throw new Error(`模型返回 ${res.status}：${detail}`);
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      return Array.isArray(content) ? content.map(x => x.text || '').join('') : (content || '');
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  function parseJSON(text) {
    if (!text) return null;
    let t = String(text).trim();
    t = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start >= 0 && end > start) t = t.slice(start, end + 1);
    try { return JSON.parse(t); } catch (e) { return null; }
  }

  /* ---------------- 卷面识别 ---------------- */
  /**
   * 取考点池。
   * 知道年级就只喂这个年级（七上 44 个、八上 46 个），比整个学段 231 个准得多；
   * 不知道年级才退回学段，再不知道就给全库让模型自己判。
   */
  function kpPool(stage, grade) {
    if (typeof KP_LIST === 'undefined') return [];
    if (grade && typeof kpByGrade === 'function') {
      const g = kpByGrade(grade);
      if (g && g.length) return g;
    }
    if (stage === 'j' || stage === 's') return KP_LIST.filter(k => k.stage === stage);
    return KP_LIST.slice();
  }

  function buildPrompt(stage, students, all, grade) {
    const pool = kpPool(stage, grade);
    const kps = pool.map(k => `${k.chapter}/${k.name}`);
    // 指定了年级就不用让模型自己判学段
    const mixed = !grade && (stage !== 'j' && stage !== 's');
    const step2 = all
      ? '2. 列出卷面上每一道小题（选择、填空、解答都要），逐题标注这一题有没有被判错（红叉、红圈、扣分、划掉的答案、未作答都算错）。判对的也要列出来，wrong 填 false。'
      : '2. 切分出每一道小题，逐题判断是否被批改标记为错误（红叉、红圈、扣分、划掉的答案、未作答）。只返回判为错误的题，判对的不要返回。';
    return [
      '你是一位中学数学老师的助教。这是一张学生作业或试卷的照片，请完成五件事：',
      '1. 找到卷头的学生姓名（手写或打印），从老师给出的学生名单中匹配最接近的一个；匹配不到就返回识别到的原文。',
      step2,
      '3. 给出每道小题在图片中的大致位置，用归一化坐标 [x, y, w, h]，取值 0 到 1，以图片左上角为原点。这个坐标用于后续裁图，请尽量贴合题目区域（含题号与选项，不含相邻题目）。',
      '4. 为每道小题从候选考点里挑一个最贴切的' + (all ? '；' : '（只对判错的题）') + '判错的题再给出错因分类。',
      '5. 给出每道题的最终答案 answer；判错的题再给 solution：最关键的一两步怎么走，不超过 100 字，重点说清这类题容易卡在哪里。',
      '   答案必须自己算准。算不准、题干看不清、或者有多个可能答案，answer 就留空字符串，绝对不要猜一个填上去——老师会直接拿去给学生对答案。',
      '',
      grade ? `这张卷子属于${grade}（深圳），只能从这个年级的考点里选。`
        : mixed ? '这张卷子可能来自初中或高中。请先自己判断学段，只能从该学段对应的考点里选。' : '',
      '学生名单：' + (students || []).join('、'),
      '',
      '候选考点（只能从这里选，必须原样返回考点名）：',
      kps.join('；'),
      '',
      '错因只能是这五类之一：' + REASONS.join('、'),
      '',
      '只输出 JSON，不要任何解释和 markdown 代码块，格式：',
      '{"studentName":"","questions":[{"no":"1","wrong":true,"kp":"考点名","stem":"题干摘要不超过40字，公式用文字描述","stemFull":"完整题干，保留所有已知条件和最终提问","answer":"最终答案","solution":"关键步骤方向","difficulty":3,"reason":"错因","bbox":[0.05,0.12,0.9,0.15]}]}',
      'difficulty 取 1 到 5，1 是课本原题水平，5 是压轴题。'
    ].filter(x => x !== '').join('\n');
  }

  async function callVision(imageDataUrl, stage, studentNames, all, signal, grade) {
    const c = cfg();
    const text = await chat([{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: imageDataUrl } },
        { type: 'text', text: buildPrompt(stage, studentNames, all, grade) }
      ]
    }], { temperature: 0.1, model: c.model, signal });
    const parsed = parseJSON(text);
    if (!parsed) throw new Error('模型返回无法解析为 JSON，换张更清晰的图试试');
    return parsed;
  }

  function mock(stage, studentNames = [], all = false, grade = null) {
    const pool = kpPool(stage, grade).slice(0, 60);
    const pick = () => pool[Math.floor(Math.random() * pool.length)];
    const n = all ? 6 : 2 + Math.floor(Math.random() * 2);
    const qs = [];
    for (let i = 0; i < n; i++) {
      const kp = pick();
      const top = 0.08 + i * 0.13;
      qs.push({
        no: String(i + 1),
        wrong: all ? i % 3 !== 2 : true,
        kp: kp ? kp.name : '分式方程及其解法',
        stem: kp ? `这道${kp.name}的题，最后一步算错` : '解方程过程中分母处理有误',
        stemFull: kp ? `【示例】考查${kp.name}，已知条件与提问见原图` : '解方程并检验',
        answer: 'x = 2（示例）',
        solution: '先去分母，常数项也要乘最简公分母，这一步最容易漏',
        difficulty: 2 + (i % 3),
        reason: REASONS[i % REASONS.length],
        bbox: [0.06, Math.min(top, 0.85), 0.88, 0.11]
      });
    }
    const name = studentNames.length ? studentNames[Math.floor(Math.random() * studentNames.length)] : '';
    return { studentName: name, questions: qs, _mock: true };
  }

  async function recognize(imageDataUrl, { stage = null, studentNames = [], all = false, signal, grade = null } = {}) {
    if (!ready()) {
      await new Promise(r => setTimeout(r, 600));
      return mock(stage, studentNames, all, grade);
    }
    // 一张卷子认一次可能要几十秒，偶发网络抖动不该让老师手动重来
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal && signal.aborted) { const e = new Error('已取消'); e.cancelled = true; throw e; }
      try {
        return await callVision(imageDataUrl, stage, studentNames, all, signal, grade);
      } catch (e) {
        if (e.cancelled) throw e;
        lastErr = e;
        // 4xx 是 Key / 模型名 / 额度问题，重试也是同样结果，别浪费老师一分钟
        if (/模型返回 4\d\d/.test(e.message || '')) throw e;
        if (attempt === 0) await new Promise(r => setTimeout(r, 900));
      }
    }
    throw lastErr;
  }

  /* ---------------- 变式题 ---------------- */
  async function generateVariants(q, count = 3) {
    if (!ready()) {
      await new Promise(r => setTimeout(r, 500));
      return Array.from({ length: count }, (_, i) => ({
        stem: `【示例】${q.kpName} 变式题 ${i + 1}：改变已知条件后求同一个量`,
        answer: '示例答案',
        hint: '先找相同的解题步骤，再代入新条件',
        _mock: true
      }));
    }
    const isSenior = (typeof gradeStage === 'function' && q.grade) ? gradeStage(q.grade) === 'senior' : false;
    const cur = (typeof CURRICULUM === 'object') ? CURRICULUM : null;
    const local = isSenior
      ? `这是深圳的高中学生（教材${cur ? cur.senior : '人教 A 版'}），难度对标广东高考。`
      : `这是深圳的初中学生（教材${cur ? cur.junior : '北师大版'}），深圳中考数学满分 100 分，题型和难度按深圳中考来。`;
    const prompt = [
      '你是一位中学数学老师，正在给出错的学生准备变式训练题。',
      local,
      `考点：${q.kpName}（${q.chapter || ''}）`,
      `原题：${q.stemFull || q.stem || '（无题干，请按考点出题）'}`,
      q.answer ? `原题答案：${q.answer}` : '',
      q.solution ? `原题关键步骤：${q.solution}` : '',
      `错因：${q.reason || '未记录'}`,
      '',
      `请出 ${count} 道同考点、同难度的变式题。要求：`,
      '- 考查同一个知识点和同一个解题方法，只改数字、条件或提问角度，不要换题型',
      '- 不超纲，不使用该年级没学过的工具',
      '- 每道题必须给出正确答案 answer（自己算准，算不准就换一道更简单的，不要编）',
      '- 再给一句解题关键提示 hint（不超过 60 字），不要完整推导',
      '',
      '只输出 JSON：{"items":[{"stem":"题干","answer":"正确答案","hint":"关键提示"}]}'
    ].filter(x => x !== '').join('\n');
    const text = await chat([{ role: 'user', content: prompt }], { json: true, temperature: 0.7 });
    const parsed = parseJSON(text);
    const items = parsed?.items || [];
    if (!items.length) throw new Error('模型没给出题目，重试一次');
    return items.slice(0, count);
  }

  /* ---------------- 家长周报 ---------------- */
  async function generateReport(payload) {
    const { student, period, added, mastered, pending, weakPoints, reasons, reviewOk } = payload;
    if (!ready()) {
      await new Promise(r => setTimeout(r, 400));
      return templateReport(payload);
    }
    const isSeniorR = (typeof gradeStage === 'function' && student.grade) ? gradeStage(student.grade) === 'senior' : false;
    const curR = (typeof CURRICULUM === 'object')
      ? `深圳${isSeniorR ? CURRICULUM.senior : CURRICULUM.junior}`
      : '';
    const prompt = [
      '你是一位中学数学老师，要给家长写一段学情反馈。语气要像一个认真负责但不夸张的老师，说事实、给方法。',
      '',
      `学生：${student.name}（${student.grade}）`,
      curR ? `教材：${curR}，考点按这个版本的叫法和进度理解` : '',
      `周期：${period}`,
      `本期新增错题 ${added} 道，已攻克 ${mastered} 道，待攻克 ${pending} 道`,
      reviewOk ? `本期复习环节做对 ${reviewOk} 次` : '',
      `薄弱考点：${weakPoints.map(w => `${w.name}（${w.count}题）`).join('、') || '暂无明显集中'}`,
      `主要错因：${reasons.map(r => `${r.name}(${r.count})`).join('、') || '暂未分类'}`,
      '',
      '请输出 JSON：',
      '{"summary":"一句话总结这周的状态，不超过 30 字",',
      '"progress":"具体进步点，1-2 句，必须引用上面的数据，不要说空话",',
      '"focus":"下周重点攻什么，1-2 句，要具体到知识点",',
      '"advice":"给家长的一条可执行建议，一句话，说怎么做而不是要孩子努力"}',
      '',
      '不要用"加油""继续努力"这类空话。不要提排名和分数。'
    ].join('\n');
    const text = await chat([{ role: 'user', content: prompt }], { json: true, temperature: 0.6 });
    const parsed = parseJSON(text);
    if (!parsed) throw new Error('周报生成失败，重试一次');
    return parsed;
  }

  function templateReport({ student, added, mastered, pending, weakPoints }) {
    const top = weakPoints[0];
    const repeated = top && top.count >= 2;
    return {
      summary: added
        ? `本周新增 ${added} 道，攻克 ${mastered} 道${repeated ? '，' + top.name + '反复出错' : '，错点比较分散'}`
        : '这周没有新增错题，之前的问题还在按计划复习',
      progress: added
        ? `这周一共录了 ${added} 道错题，其中 ${mastered} 道已经重做通过。${repeated ? `${top.name}出现 ${top.count} 次，是这个阶段最集中的卡点。` : '错点还不集中，说明基础题的正确率在往上走。'}`
        : '这周没有新的错题进系统，说明作业和测验的正确率保持住了。',
      focus: top
        ? (repeated
          ? `下周重点攻 ${top.name}，已经累计 ${top.count} 道，先把这一类彻底做顺。`
          : `下周盯着 ${top.name} 再过一遍，目前只有 ${top.count} 道，趁还没形成习惯赶紧补。`)
        : '继续按复习计划推进，保持节奏。',
      advice: top
        ? `让他把 ${top.name} 的错题重做一遍，先别给提示，看他卡在哪一步，那个地方才是真问题。`
        : '每周固定抽 20 分钟，让他把这周的错题口头讲一遍，讲不顺的地方就是要补的地方。',
      _template: true
    };
  }

  /* ---------------- 课后一条微信 ---------------- */
  /**
   * 跟周报不一样：周报是周期聚合的"学情报告"，这个是课后当晚发给家长的一两句话。
   * 老师真实动作是上完课在微信里跟家长说一声，不是生成一份 PDF。
   */
  async function generateLessonNote(payload) {
    const { student, taught, solved, focus, reviewOk, reviewBad } = payload;
    if (!ready()) {
      await new Promise(r => setTimeout(r, 400));
      return templateNote(payload);
    }
    const grade = (typeof gradeStage === 'function' && student.grade) ? gradeStage(student.grade) : 'junior';
    const prompt = [
      '你是一位在深圳带学生的数学老师，刚上完一节课，现在要给家长发一条微信。',
      '',
      `学生：${student.name}（${student.grade}，${grade === 'senior' ? '高中' : '初中'}）`,
      taught && taught.length ? `今天课上处理了：${taught.map(t => t.kpName + (t.reason ? `（${t.reason}）` : '')).join('、')}` : '今天课上没有新增错题',
      reviewOk ? `重做错题做对 ${reviewOk} 道` : '',
      reviewBad ? `重做还有 ${reviewBad} 道没做对` : '',
      focus ? `下次要重点盯：${focus}` : '',
      '',
      '要求：',
      '- 像真人发微信，不要小标题、不要分点、不要用"首先其次"这种书面语',
      '- 3 到 4 句，总共不超过 120 字',
      '- 说清三件事：今天讲了什么、他哪里弄明白了、下次盯什么',
      '- 只使用上面给出的事实，不要编造学生的课堂表现和情绪',
      '- 不要提分数、排名、也不要夸"很聪明"这类空话',
      '- 称呼用"妈妈/爸爸"这种自然的开头可以省略，直接从内容开始',
      '',
      '只输出 JSON：{"text":"整条微信内容"}'
    ].filter(x => x !== '').join('\n');
    const text = await chat([{ role: 'user', content: prompt }], { json: true, temperature: 0.7 });
    const parsed = parseJSON(text);
    if (!parsed || !parsed.text) return templateNote(payload);
    return parsed;
  }

  function templateNote({ student, taught, solved, focus, reviewOk, reviewBad }) {
    const t = (taught || [])[0];
    const parts = [];
    if (t) parts.push(`今天主要是把${t.kpName}这块过了一遍。`);
    else parts.push('今天这节课没有新的错题进来。');
    if (reviewOk) parts.push(`上次的错题重做对了 ${reviewOk} 道，说明方法记住了。`);
    if (reviewBad) parts.push(`还有 ${reviewBad} 道重做还是没通，问题卡在第一步想不出方向。`);
    // 今天讲的和他最弱的是同一个考点时，别再重复一遍名字，换成说下次怎么练
    if (focus && (!t || focus !== t.kpName)) parts.push(`下次我重点盯${focus}，您这边不用额外加题。`);
    else if (focus) parts.push('下次让他把这类题再独立做一遍，确认方法真的稳住了。');
    else parts.push('下次继续按现在的节奏推进。');
    return { text: parts.join(''), _template: true };
  }

  /* ---------------- 连通测试 ---------------- */

  /** 生成一张画着三位数字的测试图，用来验证视觉通路 */
  function makeTestImage() {
    const cv = document.createElement('canvas');
    cv.width = 360;
    cv.height = 140;
    const c = cv.getContext('2d');
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, 360, 140);
    c.fillStyle = '#111111';
    c.font = 'bold 92px "Courier New", monospace';
    c.fillText('742', 66, 106);
    c.strokeStyle = '#e5484d';
    c.lineWidth = 4;
    c.beginPath();
    c.moveTo(270, 40); c.lineTo(312, 86);
    c.moveTo(312, 40); c.lineTo(270, 86);
    c.stroke();
    return cv.toDataURL('image/png');
  }

  /** 把报错翻译成人话 */
  function diagnose(msg) {
    const m = String(msg).toLowerCase();
    if (m.includes('401') || m.includes('unauthorized') || m.includes('invalid api key') || m.includes('authentication')) {
      return 'API Key 不对或已过期，去服务商后台重新复制一个';
    }
    if (m.includes('403') || m.includes('forbidden')) {
      return 'Key 有效但没权限，可能这个模型需要单独开通';
    }
    if (m.includes('404') || m.includes('model_not_found') || m.includes('does not exist') || m.includes('not found')) {
      return '模型名不对，检查「模型」输入框里的名字是不是服务商文档里的原名';
    }
    if (m.includes('429') || m.includes('rate limit') || m.includes('quota') || m.includes('insufficient')) {
      return '额度用完或者请求太频繁，去后台看下余额';
    }
    if (m.includes('400') && (m.includes('image') || m.includes('content') || m.includes('multimodal'))) {
      return '这个模型不接受图片输入，换一个带视觉能力的模型';
    }
    if (m.includes('timeout') || m.includes('failed to fetch') || m.includes('network')) {
      return '连不上服务器，检查网络，或者这个接口在国内需要代理';
    }
    return '';
  }

  /**
   * 连通测试：先测文本，再测视觉（带一张真图）
   * @returns {text:{ok,ms,reply,error,hint}, vision:{ok,ms,reply,error,hint}, meta}
   */
  async function testConnection(override) {
    if (override) _ovr = override;
    try {
      return await _doTest();
    } finally {
      _ovr = null;
    }
  }

  async function _doTest() {
    const c = cfg();
    const out = {
      meta: { provider: c.provider, model: c.model, textModel: c.textModel, baseUrl: c.baseUrl },
      text: null,
      vision: null
    };

    // 1) 文本通路
    let t0 = Date.now();
    try {
      const reply = await chat(
        [{ role: 'user', content: '只回复两个字：正常' }],
        { temperature: 0, model: c.textModel || c.model }
      );
      out.text = { ok: true, ms: Date.now() - t0, reply: String(reply).trim().slice(0, 60) };
    } catch (e) {
      out.text = { ok: false, ms: Date.now() - t0, error: e.message, hint: diagnose(e.message) };
      out.vision = { ok: false, ms: 0, error: '文本都没通，先修好上面这条', hint: '' };
      return out;
    }

    // 2) 视觉通路
    t0 = Date.now();
    try {
      const img = makeTestImage();
      const reply = await chat([{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: img } },
          { type: 'text', text: '图里有三个手写数字和一个红色标记。请只回复那三个数字。' }
        ]
      }], { temperature: 0, model: c.model });
      const said = String(reply).trim().slice(0, 60);
      out.vision = {
        ok: said.includes('742'),
        ms: Date.now() - t0,
        reply: said,
        error: said.includes('742') ? '' : '模型能返回内容，但没读对图里的数字',
        hint: said.includes('742') ? '' : '视觉能力可能不够，拆卷时容易认错，建议换通义 VL 对比'
      };
      if (out.vision.ok) out.vision.error = '';
    } catch (e) {
      out.vision = { ok: false, ms: Date.now() - t0, error: e.message, hint: diagnose(e.message) };
    }
    return out;
  }

  return {
    cfg, save, ready, recognize, generateVariants, generateReport, generateLessonNote,
    testConnection, PRESETS, REASONS, chat, parseJSON
  };
})();
