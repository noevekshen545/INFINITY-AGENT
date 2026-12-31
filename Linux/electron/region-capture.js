'use strict';
/**
 * Выделение области экрана для скриншота в чат (Electron main-процесс).
 * Снимок делается через desktopCapturer, затем поверх экрана открывается frameless-окно
 * с этим снимком: пользователь выделяет область мышью, main вырезает её (NativeImage.crop)
 * и возвращает { ok, dataUrl, width, height } (или { cancelled: true }).
 */
const REGION_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000;cursor:crosshair;user-select:none;-webkit-user-select:none}
#shot{position:fixed;inset:0;width:100%;height:100%;object-fit:fill;display:block;pointer-events:none;-webkit-user-drag:none}
#cv{position:fixed;inset:0;width:100%;height:100%;display:block}
#hint{position:fixed;top:14px;left:50%;transform:translateX(-50%);padding:8px 16px;border-radius:999px;background:rgba(17,17,20,.82);color:#fff;font:600 13px -apple-system,'Segoe UI',system-ui,sans-serif;letter-spacing:.2px;pointer-events:none;box-shadow:0 6px 24px rgba(0,0,0,.35);white-space:nowrap}
#size{position:fixed;padding:3px 8px;border-radius:6px;background:rgba(0,113,227,.95);color:#fff;font:600 12px/1.2 'Segoe UI',system-ui,sans-serif;pointer-events:none;display:none;white-space:nowrap}
</style></head><body>
<img id="shot" alt="">
<canvas id="cv"></canvas>
<div id="hint">Выдели область мышью · Esc / правая кнопка — отмена</div>
<div id="size"></div>
<script>
(function(){
  var img=document.getElementById('shot'), cv=document.getElementById('cv'), ctx=cv.getContext('2d');
  var hint=document.getElementById('hint'), sizeEl=document.getElementById('size');
  var dpr=window.devicePixelRatio||1, W=0, H=0, start=null, rect=null;
  function resize(){ W=window.innerWidth; H=window.innerHeight; cv.width=Math.round(W*dpr); cv.height=Math.round(H*dpr); cv.style.width=W+'px'; cv.style.height=H+'px'; draw(); }
  function draw(){
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,W,H);
    ctx.fillStyle='rgba(0,0,0,0.45)'; ctx.fillRect(0,0,W,H);
    if(rect){
      ctx.clearRect(rect.x,rect.y,rect.w,rect.h);
      ctx.fillStyle='rgba(255,255,255,0.06)'; ctx.fillRect(rect.x,rect.y,rect.w,rect.h);
      ctx.strokeStyle='#3395ff'; ctx.lineWidth=2; ctx.strokeRect(rect.x+0.5,rect.y+0.5,Math.max(0,rect.w-1),Math.max(0,rect.h-1));
    }
  }
  window.regionAPI.onImage(function(dataUrl){ img.onload=function(){ resize(); }; img.src=dataUrl; });
  window.addEventListener('resize', resize);
  function pt(e){ return { x: Math.max(0,Math.min(W,e.clientX)), y: Math.max(0,Math.min(H,e.clientY)) }; }
  window.addEventListener('mousedown', function(e){ if(e.button!==0) return; var p=pt(e); start=p; rect={x:p.x,y:p.y,w:0,h:0}; hint.style.display='none'; sizeEl.style.display='none'; draw(); e.preventDefault(); });
  window.addEventListener('mousemove', function(e){
    if(!start) return; var p=pt(e);
    rect={ x: Math.min(start.x,p.x), y: Math.min(start.y,p.y), w: Math.abs(p.x-start.x), h: Math.abs(p.y-start.y) };
    draw();
    if(rect.w>4 && rect.h>4){
      var scX = (img.naturalWidth || W) / Math.max(1, W), scY = (img.naturalHeight || H) / Math.max(1, H);
      sizeEl.style.display='block'; sizeEl.textContent=Math.max(1,Math.round(rect.w*scX))+' × '+Math.max(1,Math.round(rect.h*scY));
      sizeEl.style.left=Math.min(W-90, rect.x+6)+'px'; sizeEl.style.top=(rect.y+rect.h+8<H?rect.y+rect.h+8:rect.y-28)+'px';
    } else sizeEl.style.display='none';
  });
  window.addEventListener('mouseup', function(e){
    if(!start || e.button!==0) return; start=null;
    if(!rect || rect.w<4 || rect.h<4){ rect=null; sizeEl.style.display='none'; hint.style.display='block'; draw(); return; }
    // координаты выделения переводим в пиксели исходного изображения (окно может быть меньше снимка при масштабировании)
    var r = img.getBoundingClientRect();
    var scX = (img.naturalWidth || W) / Math.max(1, r.width), scY = (img.naturalHeight || H) / Math.max(1, r.height);
    window.regionAPI.done({ x: Math.round(rect.x*scX), y: Math.round(rect.y*scY), w: Math.round(rect.w*scX), h: Math.round(rect.h*scY) });
  });
  window.addEventListener('contextmenu', function(e){ e.preventDefault(); window.regionAPI.cancel(); });
  window.addEventListener('keydown', function(e){ if(e.key==='Escape'){ e.preventDefault(); window.regionAPI.cancel(); } });
})();
</script></body></html>`;

/**
 * Зарегистрировать IPC-обработчики захвата области экрана.
 * @param {object} deps { ipcMain, BrowserWindow, desktopCapturer, screen, preloadPath, onWindow? }
 * @returns {{ captureRegionSelection: function, getSession: function }}
 */
function registerRegionCapture({ ipcMain, BrowserWindow, desktopCapturer, screen, preloadPath }) {
  let regionSession = null; // { win, img, bounds, resolve, done, timer }

  async function captureRegionSelection() {
    if (regionSession) {
      const s = regionSession;
      regionSession = null;
      s.done = true;
      try { s.resolve({ cancelled: true }); } catch { /* */ }
      try { s.win.close(); } catch { /* */ }
    }
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const bounds = display.bounds;
    const sf = display.scaleFactor || 1;
    let sources = [];
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: Math.round(bounds.width * sf), height: Math.round(bounds.height * sf) },
      });
    } catch (e) { throw new Error('desktopCapturer: ' + (e.message || e)); }
    const shot = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
    if (!shot || !shot.thumbnail || shot.thumbnail.isEmpty()) throw new Error('Не удалось получить снимок экрана (нет доступа к экрану?)');
    const fullImg = shot.thumbnail;
    const imgSize = fullImg.getSize();
    // Оверлей показываем в пределах рабочей области экрана (Windows не даёт обычному окну выйти за неё),
    // а из снимка вырезаем ровно эту область — без искажений, координаты 1:1 с пикселями снимка.
    const wa = display.workArea && display.workArea.width > 0 ? display.workArea : bounds;
    let bg = fullImg;
    try {
      const sx = imgSize.width / Math.max(1, bounds.width);
      const sy = imgSize.height / Math.max(1, bounds.height);
      const cx = Math.max(0, Math.min(imgSize.width - 1, Math.round(Math.max(0, wa.x - bounds.x) * sx)));
      const cy = Math.max(0, Math.min(imgSize.height - 1, Math.round(Math.max(0, wa.y - bounds.y) * sy)));
      const cw = Math.max(1, Math.min(imgSize.width - cx, Math.round(wa.width * sx)));
      const ch = Math.max(1, Math.min(imgSize.height - cy, Math.round(wa.height * sy)));
      if (cx || cy || cw !== imgSize.width || ch !== imgSize.height) bg = fullImg.crop({ x: cx, y: cy, width: cw, height: ch });
    } catch { bg = fullImg; }
    return await new Promise((resolve) => {
      const w = new BrowserWindow({
        x: wa.x, y: wa.y, width: wa.width, height: wa.height,
        frame: false, transparent: false, backgroundColor: '#000000', alwaysOnTop: true, skipTaskbar: true,
        resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
        show: false, hasShadow: false, title: 'INFINITY-AGENT — выделение области экрана',
        webPreferences: {
          preload: preloadPath,
          contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        },
      });
      const session = { win: w, img: bg, bounds: wa, resolve, done: false, timer: null };
      regionSession = session;
      try { w.setAlwaysOnTop(true, 'screen-saver'); } catch { /* */ }
      w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(REGION_HTML));
      w.webContents.once('did-finish-load', () => {
        try { w.webContents.send('ferst:region-image', bg.toDataURL()); } catch { /* */ }
      });
      w.once('ready-to-show', () => { try { w.show(); w.focus(); } catch { /* */ } });
      w.on('closed', () => {
        if (regionSession === session) regionSession = null;
        if (!session.done) { session.done = true; try { session.resolve({ cancelled: true }); } catch { /* */ } }
      });
      session.timer = setTimeout(() => { try { if (!session.done) w.close(); } catch { /* */ } }, 120000);
      if (session.timer.unref) session.timer.unref();
    });
  }

  ipcMain.on('ferst:region-done', (_e, rect) => {
    const s = regionSession;
    if (!s || s.done) return;
    s.done = true;
    regionSession = null;
    if (s.timer) clearTimeout(s.timer);
    try {
      const r = rect && typeof rect === 'object' ? rect : null;
      const size = s.img.getSize();
      // rect приходит уже в пикселях изображения (страница переводит CSS-координаты окна в пиксели снимка)
      if (!r || !(r.w > 0) || !(r.h > 0)) {
        s.resolve({ cancelled: true });
      } else {
        const x = Math.max(0, Math.min(size.width - 1, Math.round(r.x)));
        const y = Math.max(0, Math.min(size.height - 1, Math.round(r.y)));
        const width = Math.max(1, Math.min(size.width - x, Math.round(r.w)));
        const height = Math.max(1, Math.min(size.height - y, Math.round(r.h)));
        const cropped = s.img.crop({ x, y, width, height });
        s.resolve({ ok: true, dataUrl: cropped.toDataURL(), width, height });
      }
    } catch (e) {
      try { s.resolve({ ok: false, error: e.message || String(e) }); } catch { /* */ }
    }
    try { s.win.close(); } catch { /* */ }
  });

  ipcMain.on('ferst:region-cancel', () => {
    const s = regionSession;
    if (!s || s.done) return;
    s.done = true;
    regionSession = null;
    if (s.timer) clearTimeout(s.timer);
    try { s.resolve({ cancelled: true }); } catch { /* */ }
    try { s.win.close(); } catch { /* */ }
  });

  ipcMain.handle('ferst:captureRegion', async () => {
    try { return await captureRegionSelection(); } catch (e) { return { ok: false, error: e.message || String(e) }; }
  });

  return { captureRegionSelection, getSession: () => regionSession };
}

module.exports = { registerRegionCapture, REGION_HTML };
