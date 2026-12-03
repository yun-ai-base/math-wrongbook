/**
 * 逐题裁图
 * 两条路径：
 *   1. AI 给了 bbox（归一化坐标）→ 自动裁，带上下留白
 *   2. 裁歪了 → 老师在原图上手动拖一个框
 */
const Crop = (() => {
  function loadImg(src) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => rej(new Error('图片加载失败'));
      img.src = src;
    });
  }

  /** 按归一化 bbox 裁切，padY 为上下留白比例 */
  async function byBox(src, box, padY = 0.015, quality = 0.9) {
    if (!box || box.length !== 4) return null;
    try {
      const img = await loadImg(src);
      const W = img.naturalWidth, H = img.naturalHeight;
      let [x, y, w, h] = box.map(Number);
      if ([x, y, w, h].some(n => isNaN(n))) return null;
      // 容错：模型偶尔返回像素坐标
      if (w > 1 || h > 1) { x /= W; y /= H; w /= W; h /= H; }
      let sx = Math.max(0, (x - 0.01)) * W;
      let sy = Math.max(0, (y - padY)) * H;
      let sw = Math.min(W - sx, (w + 0.02) * W);
      let sh = Math.min(H - sy, (h + padY * 2) * H);
      if (sw < 20 || sh < 20) return null;
      const cv = document.createElement('canvas');
      cv.width = Math.round(sw);
      cv.height = Math.round(sh);
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
      return cv.toDataURL('image/jpeg', quality);
    } catch (e) {
      return null;
    }
  }

  /** 手动框选：在整图上拖一个矩形，确认后裁切 */
  async function manual(src, onDone) {
    const img = await loadImg(src);
    const mask = document.createElement('div');
    mask.className = 'mask';
    mask.style.alignItems = 'center';
    mask.innerHTML = `
      <div class="crop-ui">
        <div class="crop-head">
          <span>拖一个框，只框这道题</span>
          <button class="crop-x" data-act="cancel">×</button>
        </div>
        <div class="crop-stage">
          <img src="${src}" class="crop-img" draggable="false">
          <div class="crop-sel" style="display:none"></div>
        </div>
        <div class="crop-foot">
          <button class="btn" data-act="cancel">取消</button>
          <button class="btn primary" data-act="ok" disabled>就这样</button>
        </div>
      </div>`;
    document.body.appendChild(mask);

    const stage = mask.querySelector('.crop-stage');
    const selEl = mask.querySelector('.crop-sel');
    const imgEl = mask.querySelector('.crop-img');
    const okBtn = mask.querySelector('[data-act="ok"]');
    let start = null, rect = null;

    const rel = (e) => {
      const r = stage.getBoundingClientRect();
      return {
        x: Math.min(Math.max(0, e.clientX - r.left), r.width),
        y: Math.min(Math.max(0, e.clientY - r.top), r.height)
      };
    };

    const draw = () => {
      if (!rect) return;
      selEl.style.display = 'block';
      selEl.style.left = rect.x + 'px';
      selEl.style.top = rect.y + 'px';
      selEl.style.width = rect.w + 'px';
      selEl.style.height = rect.h + 'px';
      okBtn.disabled = rect.w < 20 || rect.h < 20;
    };

    stage.addEventListener('pointerdown', (e) => {
      if (e.target === selEl) return;
      const p = rel(e);
      start = p;
      rect = { x: p.x, y: p.y, w: 0, h: 0 };
      stage.setPointerCapture(e.pointerId);
      draw();
    });
    stage.addEventListener('pointermove', (e) => {
      if (!start) return;
      const p = rel(e);
      rect = {
        x: Math.min(start.x, p.x), y: Math.min(start.y, p.y),
        w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y)
      };
      draw();
    });
    stage.addEventListener('pointerup', () => { start = null; });

    const close = () => mask.remove();

    mask.addEventListener('click', async (e) => {
      const act = e.target.dataset.act;
      if (e.target === mask || act === 'cancel') return close();
      if (act !== 'ok' || !rect) return;
      // 显示尺寸 → 原图像素
      const sr = stage.getBoundingClientRect();
      const scale = img.naturalWidth / sr.width;
      const box = [rect.x / sr.width, rect.y / sr.height, rect.w / sr.width, rect.h / sr.height];
      const out = await byBox(src, box, 0.01);
      close();
      if (out) onDone(out);
    });
  }

  /** 生成一张带题号水印的缩略裁切（无 bbox 时的兜底：整图缩放） */
  async function plain(src, maxW = 560) {
    try {
      const img = await loadImg(src);
      const scale = Math.min(1, maxW / img.naturalWidth);
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.naturalWidth * scale);
      cv.height = Math.round(img.naturalHeight * scale);
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      return cv.toDataURL('image/jpeg', 0.85);
    } catch (e) { return src; }
  }

  return { byBox, manual, plain };
})();
