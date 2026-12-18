(function () {
  'use strict';

  var STORAGE_KEY = 'lv-debug-ledger:v1';
  var ACTIVE_STATUS = '已交检';
  var EXIT_STATUSES = { '已调试': true, '更改中': true };
  // 保留旧版「未交检」用于兼容浏览器里已有的历史记录
  var ALLOWED_STATUS = { '已交检': true, '未交检': true, '已调试': true, '更改中': true };
  var CAMERA_SCAN_INTERVAL_MS = 120;
  var MAX_SCAN_SIDE = 800;
  var LATCH_MISS_FRAMES = 3;
  var CABINET_ROWS = 5;
  var CABINET_COLS = 10;
  var CABINET_COUNT = CABINET_ROWS * CABINET_COLS;
  // 清空锁密码：仅作本机操作锁，可在源码中修改；不是服务端权限校验
  var CLEAR_PIN = '1234';

  /* ============ 纯逻辑（可单测） ============ */

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatTime(date) {
    var d = date instanceof Date ? date : new Date(date);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function formatStamp(date) {
    var d = date instanceof Date ? date : new Date(date);
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
      '-' + pad2(d.getHours()) + pad2(d.getMinutes());
  }

  function normalizeCode(text) {
    return String(text == null ? '' : text).trim();
  }

  function nextSeq(rows) {
    var max = 0;
    (rows || []).forEach(function (row) {
      var seq = Number(row && row.seq);
      if (Number.isFinite(seq) && seq > max) max = seq;
    });
    return max + 1;
  }

  function buildRow(text, status, date, rows) {
    return {
      seq: nextSeq(rows),
      text: text,
      status: status,
      time: formatTime(date || new Date())
    };
  }

  function findRowIndex(rows, text) {
    var target = normalizeCode(text);
    if (!target) return -1;
    var list = rows || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && normalizeCode(list[i].text) === target) return i;
    }
    return -1;
  }

  function upsertRow(rows, text, status, date) {
    var code = normalizeCode(text);
    if (!code || !ALLOWED_STATUS[status]) return null;
    var list = rows || [];
    var index = findRowIndex(list, code);
    if (index >= 0) {
      var existing = list[index];
      existing.status = status;
      existing.time = formatTime(date || new Date());
      return { row: existing, updated: true, index: index };
    }
    var row = buildRow(code, status, date, list);
    list.push(row);
    return { row: row, updated: false, index: list.length - 1 };
  }

  function findFreeSlot(rows) {
    var used = {};
    (rows || []).forEach(function (row) {
      if (!row || row.active !== true) return;
      var slot = Number(row.slot);
      if (Number.isInteger(slot) && slot >= 1 && slot <= CABINET_COUNT) used[slot] = true;
    });
    for (var slot = 1; slot <= CABINET_COUNT; slot++) {
      if (!used[slot]) return slot;
    }
    return null;
  }

  function enterCabinet(rows, text, date) {
    var code = normalizeCode(text);
    if (!code) return null;
    var list = rows || [];
    var index = findRowIndex(list, code);
    if (index >= 0 && list[index].active === true) {
      return { alreadyActive: true, row: list[index], updated: false, index: index };
    }
    var slot = findFreeSlot(list);
    if (slot === null) return { full: true };
    var when = date || new Date();
    if (index >= 0) {
      var existing = list[index];
      existing.status = ACTIVE_STATUS;
      existing.time = formatTime(when);
      existing.active = true;
      existing.slot = slot;
      return { row: existing, updated: true, index: index, slot: slot, full: false, alreadyActive: false };
    }
    var row = buildRow(code, ACTIVE_STATUS, when, list);
    row.active = true;
    row.slot = slot;
    list.push(row);
    return { row: row, updated: false, index: list.length - 1, slot: slot, full: false, alreadyActive: false };
  }

  function exitCabinet(rows, text, status, date) {
    var code = normalizeCode(text);
    if (!code || !EXIT_STATUSES[status]) return null;
    var list = rows || [];
    var index = findRowIndex(list, code);
    if (index < 0 || list[index].active !== true) return null;
    var row = list[index];
    row.status = status;
    row.time = formatTime(date || new Date());
    row.active = false;
    row.slot = null;
    return { row: row, updated: true, index: index, status: status };
  }

  function loadRows(storage) {
    if (!storage) return [];
    try {
      var raw = storage.getItem(STORAGE_KEY);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      var list = parsed
        .filter(function (r) {
          return r &&
            typeof r.text === 'string' &&
            r.text.length > 0 &&
            ALLOWED_STATUS[r.status] === true &&
            typeof r.time === 'string';
        })
        .map(function (r, index) {
          var seq = Number(r.seq);
          var active;
          if (typeof r.active === 'boolean') {
            active = r.active;
          } else {
            // 旧版没有 active 字段：当时只有绿色「已交检」表示在柜
            active = r.status === ACTIVE_STATUS;
          }
          var slot = null;
          if (active) {
            var n = Number(r.slot);
            if (Number.isInteger(n) && n >= 1 && n <= CABINET_COUNT) slot = n;
          }
          return {
            seq: Number.isFinite(seq) && seq > 0 ? seq : index + 1,
            text: r.text,
            status: r.status,
            time: r.time,
            active: active,
            slot: slot
          };
        });

      // 解析占用柜位；旧数据和新数据缺少柜位时按顺序补空位
      var used = {};
      list.forEach(function (row) {
        if (!row.active) {
          row.slot = null;
          return;
        }
        if (row.slot !== null && !used[row.slot]) {
          used[row.slot] = true;
        } else {
          row.slot = null;
        }
      });
      list.forEach(function (row) {
        if (!row.active || row.slot !== null) return;
        for (var slot = 1; slot <= CABINET_COUNT; slot++) {
          if (!used[slot]) {
            row.slot = slot;
            used[slot] = true;
            return;
          }
        }
        row.active = false;
        row.slot = null;
      });
      return list;
    } catch (err) {
      return [];
    }
  }

  function saveRows(rows, storage) {
    if (!storage) return false;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(rows));
      return true;
    } catch (err) {
      return false;
    }
  }

  function toAoa(rows) {
    var aoa = [['序号', '二维码文本', '状态', '扫码时间']];
    (rows || []).forEach(function (row) {
      aoa.push([
        Number(row.seq) || '',
        String(row.text == null ? '' : row.text),
        String(row.status == null ? '' : row.status),
        String(row.time == null ? '' : row.time)
      ]);
    });
    return aoa;
  }

  /* ============ 页面状态 ============ */

  var rows = [];
  var pendingExitCode = null;
  var els = {};
  var canvas = null;
  var ctx = null;
  var toastTimer = 0;

  var camera = {
    stream: null,
    running: false,
    starting: false,
    rafId: 0,
    lastFrameAt: 0,
    latchCode: '',
    missFrames: 0
  };

  /* ============ 工具 ============ */

  function getStorage() {
    try {
      return (typeof window !== 'undefined' && window.localStorage) ? window.localStorage : null;
    } catch (err) {
      return null;
    }
  }

  function persist() {
    return saveRows(rows, getStorage());
  }

  function isScreenMode() {
    var search = (window.location && window.location.search) || '';
    return /(?:\?|&)screen=1(?:&|$)/.test(search);
  }

  function requestScreenFullscreen() {
    var el = document.documentElement;
    if (!el || !el.requestFullscreen) return;
    try {
      var result = el.requestFullscreen();
      if (result && typeof result.catch === 'function') {
        result.catch(function () {});
      }
    } catch (err) {}
  }

  function setScreenScanPanel(open) {
    if (!isScreenMode()) return;
    if (open) {
      document.body.classList.add('scan-panel-open');
      if (els.manualInput) {
        els.manualInput.value = '';
        setTimeout(function () {
          if (els.manualInput && document.body.classList.contains('scan-panel-open')) {
            els.manualInput.focus();
          }
        }, 60);
      }
    } else {
      document.body.classList.remove('scan-panel-open');
      stopCamera();
    }
  }

  function setHint(text, kind) {
    if (!els.cameraHint) return;
    els.cameraHint.textContent = text;
    els.cameraHint.className = 'hint' + (kind ? ' ' + kind : '');
  }

  function toast(message) {
    if (!els.toast) return;
    els.toast.textContent = message;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.hidden = true;
    }, 2600);
  }

  /* ============ 台账渲染 ============ */

  function renderTable() {
    if (!els.ledgerBody) return;
    els.ledgerBody.innerHTML = '';
    var frag = document.createDocumentFragment();

    rows.forEach(function (row) {
      var tr = document.createElement('tr');

      var tdSeq = document.createElement('td');
      tdSeq.textContent = String(row.seq);
      tr.appendChild(tdSeq);

      var tdText = document.createElement('td');
      tdText.className = 'code-cell';
      tdText.textContent = row.text;
      tr.appendChild(tdText);

      var tdStatus = document.createElement('td');
      var pill = document.createElement('span');
      pill.className = 'status-pill ' +
        ((row.status === '已交检' || row.status === '已调试') ? 'submitted' : 'pending');
      pill.textContent = row.status;
      tdStatus.appendChild(pill);
      tr.appendChild(tdStatus);

      var tdTime = document.createElement('td');
      tdTime.textContent = row.time;
      tr.appendChild(tdTime);

      frag.appendChild(tr);
    });

    els.ledgerBody.appendChild(frag);
    els.countBadge.textContent = rows.length + ' 条';
    els.emptyState.hidden = rows.length > 0;
    els.exportBtn.disabled = rows.length === 0;
    els.clearBtn.disabled = rows.length === 0;
    renderCabinets();
  }

  function renderCabinets() {
    if (!els.cabinetGrid) return;
    els.cabinetGrid.innerHTML = '';
    var frag = document.createDocumentFragment();

    var activeRows = rows.filter(function (row) { return row && row.active === true; });
    var activeBySlot = {};
    activeRows.forEach(function (row) {
      var n = Number(row.slot);
      if (Number.isInteger(n) && n >= 1 && n <= CABINET_COUNT) activeBySlot[n] = row;
    });

    for (var r = 0; r < CABINET_ROWS; r++) {
      var rowEl = document.createElement('div');
      rowEl.className = 'cabinet-row';

      var label = document.createElement('div');
      label.className = 'cabinet-row-label';
      label.textContent = (r + 1) + '排';
      rowEl.appendChild(label);

      for (var c = 0; c < CABINET_COLS; c++) {
        if (c === 5) {
          var aisle = document.createElement('div');
          aisle.className = 'cabinet-aisle';
          aisle.textContent = '走廊';
          aisle.setAttribute('aria-label', '走廊');
          rowEl.appendChild(aisle);
        }

        var slot = r * CABINET_COLS + c + 1;
        var data = activeBySlot[slot] || null;
        var cell = document.createElement('div');
        cell.className = 'cabinet-cell ' + (data ? 'submitted' : 'vacant');

        var slotEl = document.createElement('div');
        slotEl.className = 'cabinet-slot';
        slotEl.textContent = pad2(slot);
        cell.appendChild(slotEl);

        var codeEl = document.createElement('div');
        codeEl.className = 'cabinet-code';
        codeEl.textContent = data ? data.text : '—';
        if (data) codeEl.title = data.text;
        cell.appendChild(codeEl);

        var stateEl = document.createElement('div');
        stateEl.className = 'cabinet-state';
        stateEl.textContent = data ? data.status : '空位';
        cell.appendChild(stateEl);

        if (data) {
          cell.title = '第 ' + slot + ' 格：' + data.text + '（' + data.status + '）';
        }
        rowEl.appendChild(cell);
      }
      frag.appendChild(rowEl);
    }

    els.cabinetGrid.appendChild(frag);
    if (els.cabinetCount) {
      els.cabinetCount.textContent = activeRows.length + ' / ' + CABINET_COUNT + ' 台';
    }
  }

  /* ============ 扫码进柜 / 出柜确认 ============ */

  function handleScan(rawText, fromCamera) {
    var text = normalizeCode(rawText);
    if (!text) return false;
    if (pendingExitCode !== null) return false;

    if (fromCamera && text === camera.latchCode) return false;

    var existingIndex = findRowIndex(rows, text);
    if (existingIndex >= 0 && rows[existingIndex].active === true) {
      pendingExitCode = text;
      if (els.exitStatusCode) els.exitStatusCode.textContent = text;
      if (els.exitStatusModal) els.exitStatusModal.hidden = false;
      document.body.classList.add('modal-open');
      return true;
    }

    var result = enterCabinet(rows, text, new Date());
    if (!result) return false;
    if (result.full) {
      toast('当前 50 个柜位已满，请先拖出一台柜子');
      return false;
    }

    // 相机看到的同一二维码不能连续触发，必须先离开画面几帧后再扫
    if (fromCamera) {
      camera.latchCode = text;
      camera.missFrames = 0;
    }

    var saved = persist();
    renderTable();
    var action = result.updated ? '已重新进柜' : '已进柜';
    toast(saved
      ? action + '：' + text + '（' + result.row.status + '）'
      : action + '，但本地保存失败，请尽快导出 Excel');
    return true;
  }

  function closeExitStatusModal() {
    if (pendingExitCode !== null) {
      camera.latchCode = pendingExitCode;
      camera.missFrames = 0;
    }
    pendingExitCode = null;
    if (els.exitStatusModal) els.exitStatusModal.hidden = true;
    document.body.classList.remove('modal-open');
  }

  function chooseExitStatus(status) {
    if (pendingExitCode === null || !EXIT_STATUSES[status]) return;
    var code = pendingExitCode;
    var result = exitCabinet(rows, code, status, new Date());
    if (!result) {
      closeExitStatusModal();
      toast('该二维码已不在柜内');
      return;
    }
    var saved = persist();
    renderTable();
    closeExitStatusModal();
    toast(saved
      ? '已出柜：' + code + '（' + result.row.status + '）'
      : '已出柜，但本地保存失败，请尽快导出 Excel');
  }

  function cancelExitStatus() {
    if (pendingExitCode === null) return;
    closeExitStatusModal();
    toast('已取消，柜子仍在柜');
  }

  function submitManual() {
    var value = els.manualInput ? els.manualInput.value : '';
    if (!normalizeCode(value)) {
      toast('请输入二维码文本');
      return;
    }
    if (handleScan(value, false) && els.manualInput) {
      els.manualInput.value = '';
    }
  }

  /* ============ 摄像头扫码 ============ */

  function scanLoop() {
    if (!camera.running) return;
    camera.rafId = requestAnimationFrame(scanLoop);

    var now = performance.now();
    if (now - camera.lastFrameAt < CAMERA_SCAN_INTERVAL_MS) return;
    camera.lastFrameAt = now;

    if (els.clearLockModal && !els.clearLockModal.hidden) return;
    if (pendingExitCode !== null) return;

    var video = els.preview;
    if (!video || video.readyState < video.HAVE_ENOUGH_DATA) return;

    var vw = video.videoWidth;
    var vh = video.videoHeight;
    if (!vw || !vh) return;

    var scale = Math.min(1, MAX_SCAN_SIDE / Math.max(vw, vh));
    var cw = Math.max(1, Math.round(vw * scale));
    var ch = Math.max(1, Math.round(vh * scale));

    if (!canvas) {
      canvas = document.createElement('canvas');
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    if (!ctx) return;
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }

    ctx.drawImage(video, 0, 0, cw, ch);
    var imageData;
    try {
      imageData = ctx.getImageData(0, 0, cw, ch);
    } catch (err) {
      return;
    }

    var result = null;
    try {
      result = window.jsQR(imageData.data, cw, ch, { inversionAttempts: 'attemptBoth' });
    } catch (err) {
      return;
    }
    if (result && result.data) {
      camera.missFrames = 0;
      handleScan(result.data, true);
    } else if (camera.latchCode) {
      camera.missFrames += 1;
      if (camera.missFrames >= LATCH_MISS_FRAMES) {
        camera.latchCode = '';
        camera.missFrames = 0;
      }
    }
  }

  function stopCamera() {
    camera.running = false;
    camera.latchCode = '';
    camera.missFrames = 0;
    if (camera.rafId) {
      cancelAnimationFrame(camera.rafId);
      camera.rafId = 0;
    }
    if (camera.stream) {
      camera.stream.getTracks().forEach(function (track) { track.stop(); });
      camera.stream = null;
    }
    if (els.preview) {
      try { els.preview.pause(); } catch (err) {}
      els.preview.srcObject = null;
    }
    if (els.startBtn) {
      els.startBtn.hidden = false;
      els.startBtn.disabled = false;
    }
    if (els.stopBtn) els.stopBtn.hidden = true;
    if (els.cameraPlaceholder) els.cameraPlaceholder.hidden = false;
    if (els.scanFrame) els.scanFrame.hidden = true;
  }

  function explainCameraError(err) {
    if (!window.isSecureContext) {
      return '摄像头只能在 HTTPS 或 localhost 页面中使用。手机请先用 HTTPS 打开本页面。';
    }
    var name = err && err.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      return '摄像头权限被拒绝，请在浏览器设置中允许本页面使用摄像头后重试。';
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      return '未检测到可用摄像头。';
    }
    if (name === 'NotReadableError') {
      return '摄像头被其他程序占用，请关闭占用它的程序后重试。';
    }
    return '无法开启摄像头：' + (err && err.message ? err.message : '未知错误');
  }

  function startCamera() {
    if (camera.running || camera.starting) return;
    if (typeof window.jsQR !== 'function') {
      setHint('二维码识别库未加载（vendor/jsQR.js），请检查文件是否完整。', 'error');
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setHint('当前浏览器不支持调用摄像头，请使用较新版本的 Chrome、Edge 或 Safari。', 'error');
      return;
    }

    camera.starting = true;
    els.startBtn.disabled = true;
    setHint('正在请求摄像头权限…', '');

    navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      }
    }).then(function (stream) {
      camera.starting = false;
      if (camera.running) {
        stream.getTracks().forEach(function (track) { track.stop(); });
        return;
      }
      camera.stream = stream;
      els.preview.srcObject = stream;
      els.preview.setAttribute('playsinline', '');
      return els.preview.play().then(function () {
        camera.running = true;
        camera.lastFrameAt = 0;
        camera.latchCode = '';
        camera.missFrames = 0;
        els.startBtn.hidden = true;
        els.startBtn.disabled = false;
        els.stopBtn.hidden = false;
        els.cameraPlaceholder.hidden = true;
        els.scanFrame.hidden = false;
        setHint('摄像头已开启，请将二维码完整放入取景框内。', 'ok');
        scanLoop();
      });
    }).catch(function (err) {
      camera.starting = false;
      camera.running = false;
      if (camera.stream) {
        camera.stream.getTracks().forEach(function (track) { track.stop(); });
        camera.stream = null;
      }
      if (els.preview) els.preview.srcObject = null;
      if (els.startBtn) {
        els.startBtn.hidden = false;
        els.startBtn.disabled = false;
      }
      if (els.stopBtn) els.stopBtn.hidden = true;
      if (els.cameraPlaceholder) els.cameraPlaceholder.hidden = false;
      if (els.scanFrame) els.scanFrame.hidden = true;
      setHint(explainCameraError(err), 'error');
    });
  }

  /* ============ Excel 导出 ============ */

  function exportXlsx() {
    if (!rows.length) {
      toast('暂无记录可导出');
      return;
    }
    if (typeof window.XLSX === 'undefined') {
      toast('导出组件未加载（vendor/xlsx.full.min.js），请检查文件是否完整。');
      return;
    }
    try {
      var ws = window.XLSX.utils.aoa_to_sheet(toAoa(rows));
      ws['!cols'] = [{ wch: 6 }, { wch: 32 }, { wch: 10 }, { wch: 22 }];
      var wb = window.XLSX.utils.book_new();
      window.XLSX.utils.book_append_sheet(wb, ws, '扫码台账');
      window.XLSX.writeFile(wb, '低压柜扫码台账_' + formatStamp(new Date()) + '.xlsx');
      toast('已导出 Excel');
    } catch (err) {
      toast('导出失败：' + (err && err.message ? err.message : '未知错误'));
    }
  }

  function isClearPinValid(value) {
    return String(value == null ? '' : value).trim() === CLEAR_PIN;
  }

  function performClear() {
    rows = [];
    persist();
    renderTable();
    toast('已清空');
  }

  function openClearLock() {
    if (!rows.length) {
      toast('当前没有记录');
      return;
    }
    if (!els.clearLockModal) {
      toast('清空锁组件未加载，请刷新页面或重新上传 index.html');
      return;
    }
    if (els.clearLockDesc) {
      els.clearLockDesc.textContent = '将删除全部 ' + rows.length + ' 条记录，且无法恢复。建议先导出 Excel。';
    }
    if (els.clearLockError) {
      els.clearLockError.textContent = '';
      els.clearLockError.hidden = true;
    }
    if (els.clearLockInput) els.clearLockInput.value = '';
    els.clearLockModal.hidden = false;
    document.body.classList.add('modal-open');
    if (els.clearLockInput) {
      setTimeout(function () { els.clearLockInput.focus(); }, 30);
    }
  }

  function closeClearLock() {
    if (els.clearLockModal) els.clearLockModal.hidden = true;
    document.body.classList.remove('modal-open');
  }

  function confirmClear() {
    var input = els.clearLockInput ? els.clearLockInput.value : '';
    if (!isClearPinValid(input)) {
      if (els.clearLockError) {
        els.clearLockError.textContent = '密码不正确，未执行清空。';
        els.clearLockError.hidden = false;
      }
      if (els.clearLockInput) {
        els.clearLockInput.value = '';
        els.clearLockInput.focus();
      }
      return;
    }
    closeClearLock();
    performClear();
  }

  /* ============ 初始化 ============ */

  function bindEvents() {
    els.startBtn.addEventListener('click', startCamera);
    els.stopBtn.addEventListener('click', function () {
      stopCamera();
      setHint('摄像头已关闭。', '');
    });

    els.manualSubmit.addEventListener('click', submitManual);
    els.manualInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitManual();
      }
    });

    if (els.exitStatusDone) {
      els.exitStatusDone.addEventListener('click', function () { chooseExitStatus('已调试'); });
    }
    if (els.exitStatusChanging) {
      els.exitStatusChanging.addEventListener('click', function () { chooseExitStatus('更改中'); });
    }
    if (els.exitStatusCancel) {
      els.exitStatusCancel.addEventListener('click', cancelExitStatus);
    }

    els.exportBtn.addEventListener('click', exportXlsx);
    if (els.screenBtn) {
      els.screenBtn.addEventListener('click', function () {
        var url = new URL('?screen=1', window.location.href).href;
        var width = (window.screen && window.screen.availWidth) || 1280;
        var height = (window.screen && window.screen.availHeight) || 800;
        var win = window.open(url, '_blank', 'popup=yes,width=' + width + ',height=' + height + ',left=0,top=0');
        if (win) win.focus();
      });
    }
    if (els.screenFullBtn) {
      els.screenFullBtn.addEventListener('click', requestScreenFullscreen);
    }
    if (els.screenScanBtn) {
      els.screenScanBtn.addEventListener('click', function () { setScreenScanPanel(true); });
    }
    if (els.screenScanClose) {
      els.screenScanClose.addEventListener('click', function () { setScreenScanPanel(false); });
    }
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && pendingExitCode !== null) {
        cancelExitStatus();
        return;
      }
      if (event.key === 'Escape' && isScreenMode() && document.body.classList.contains('scan-panel-open')) {
        setScreenScanPanel(false);
      }
    });
    document.addEventListener('fullscreenchange', function () {
      if (els.screenFullBtn && isScreenMode()) {
        els.screenFullBtn.hidden = !!document.fullscreenElement;
      }
    });
    els.clearBtn.addEventListener('click', openClearLock);
    if (els.clearLockCancel) {
      els.clearLockCancel.addEventListener('click', function () {
        closeClearLock();
        toast('已取消清空');
      });
    }
    if (els.clearLockConfirm) {
      els.clearLockConfirm.addEventListener('click', confirmClear);
    }
    if (els.clearLockInput) {
      els.clearLockInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          confirmClear();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          closeClearLock();
        }
      });
    }

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      camera.lastFrameAt = 0;
    });

    // 大屏窗口与同浏览器的操作窗口通过 localStorage 变化自动同步
    window.addEventListener('storage', function (event) {
      if (event.key !== STORAGE_KEY) return;
      rows = loadRows(getStorage());
      renderTable();
    });
  }

  function init() {
    els = {
      preview: document.getElementById('preview'),
      cameraPlaceholder: document.getElementById('cameraPlaceholder'),
      scanFrame: document.getElementById('scanFrame'),
      startBtn: document.getElementById('startBtn'),
      stopBtn: document.getElementById('stopBtn'),
      manualInput: document.getElementById('manualInput'),
      manualSubmit: document.getElementById('manualSubmit'),
      cameraHint: document.getElementById('cameraHint'),
      ledgerBody: document.getElementById('ledgerBody'),
      emptyState: document.getElementById('emptyState'),
      countBadge: document.getElementById('countBadge'),
      cabinetGrid: document.getElementById('cabinetGrid'),
      cabinetCount: document.getElementById('cabinetCount'),
      exportBtn: document.getElementById('exportBtn'),
      screenBtn: document.getElementById('screenBtn'),
      screenFullBtn: document.getElementById('screenFullBtn'),
      screenScanBtn: document.getElementById('screenScanBtn'),
      screenScanClose: document.getElementById('screenScanClose'),
      clearBtn: document.getElementById('clearBtn'),
      exitStatusModal: document.getElementById('exitStatusModal'),
      exitStatusCode: document.getElementById('exitStatusCode'),
      exitStatusDone: document.getElementById('exitStatusDone'),
      exitStatusChanging: document.getElementById('exitStatusChanging'),
      exitStatusCancel: document.getElementById('exitStatusCancel'),
      clearLockModal: document.getElementById('clearLockModal'),
      clearLockDesc: document.getElementById('clearLockDesc'),
      clearLockInput: document.getElementById('clearLockInput'),
      clearLockError: document.getElementById('clearLockError'),
      clearLockCancel: document.getElementById('clearLockCancel'),
      clearLockConfirm: document.getElementById('clearLockConfirm'),
      toast: document.getElementById('toast')
    };

    if (isScreenMode()) {
      document.documentElement.classList.add('screen-mode');
      document.body.classList.add('screen-mode');
      document.title = '调试区柜位图（大屏）';
      if (els.screenFullBtn) els.screenFullBtn.hidden = false;
      if (els.screenScanBtn) els.screenScanBtn.hidden = false;
      requestScreenFullscreen();
    }

    rows = loadRows(getStorage());
    renderTable();
    bindEvents();

    if (!window.isSecureContext) {
      setHint('当前不是 HTTPS 或 localhost 页面，手机浏览器可能会禁止调用摄像头。', 'warn');
    } else {
      setHint('手机请用 HTTPS 打开本页面；电脑本机可用 python serve.py 后打开 localhost。', '');
    }
  }

  /* ============ 导出给 Node 单元测试 ============ */

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      STORAGE_KEY: STORAGE_KEY,
      CABINET_ROWS: CABINET_ROWS,
      CABINET_COLS: CABINET_COLS,
      CABINET_COUNT: CABINET_COUNT,
      CLEAR_PIN: CLEAR_PIN,
      isClearPinValid: isClearPinValid,
      pad2: pad2,
      formatTime: formatTime,
      formatStamp: formatStamp,
      normalizeCode: normalizeCode,
      nextSeq: nextSeq,
      buildRow: buildRow,
      findRowIndex: findRowIndex,
      upsertRow: upsertRow,
      ACTIVE_STATUS: ACTIVE_STATUS,
      EXIT_STATUSES: EXIT_STATUSES,
      findFreeSlot: findFreeSlot,
      enterCabinet: enterCabinet,
      exitCabinet: exitCabinet,
      loadRows: loadRows,
      saveRows: saveRows,
      toAoa: toAoa
    };
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
})();
