'use strict';

/* 黑白音乐 · 自动调音
   思路：9 个频段依次播放窄带粉噪 → 麦克风收音 → 各段电平与平均值的差 = 车内响应偏差
        → 取反得到补偿曲线 → 存成「车内」预设给主播放器用。
   蓝牙链路的染色也被这次声学测量一并吸收（测到的是整条链路 + 车厢）。 */

const BANDS = [60, 120, 250, 500, 1000, 2000, 4000, 8000, 16000];
const BAND_LABEL = ['60', '120', '250', '500', '1k', '2k', '4k', '8k', '16k'];

/* 调音对象：蓝牙链路有编码截频和延迟，测量策略要区别对待 */
const TARGETS = {
  bt: {
    key: 'heibai.carEq.bt',
    label: '车内·蓝牙',
    leadIn: 1500,        // 蓝牙要等更久，声音才真的到车前并混响起来
    samples: 16,
    smoothPasses: 2,     // 编码染色 + 更高底噪，多平滑一次
    capHigh: true,       // 16k 不补偿（SBC/AAC 基本砍掉，硬补只会放大编码噪声）
  },
  wired: {
    key: 'heibai.carEq.wired',
    label: '车内·有线',
    leadIn: 700,
    samples: 10,
    smoothPasses: 1,
    capHigh: false,
  },
};

const el = {
  tabReal: document.getElementById('tabReal'),
  tabSim: document.getElementById('tabSim'),
  targetBt: document.getElementById('targetBt'),
  targetWired: document.getElementById('targetWired'),
  targetHint: document.getElementById('targetHint'),
  outDev: document.getElementById('outDev'),
  inDev: document.getElementById('inDev'),
  devHint: document.getElementById('devHint'),
  strength: document.getElementById('strength'),
  strengthVal: document.getElementById('strengthVal'),
  level: document.getElementById('level'),
  btnMeasure: document.getElementById('btnMeasure'),
  btnPreview: document.getElementById('btnPreview'),
  btnSave: document.getElementById('btnSave'),
  btnClear: document.getElementById('btnClear'),
  status: document.getElementById('status'),
  progress: document.getElementById('progress'),
  chart: document.getElementById('chart'),
  resultHint: document.getElementById('resultHint'),
  spk: document.getElementById('spk'),
};

const state = {
  mode: 'real',        // real | sim
  target: 'bt',        // bt | wired
  measured: null,      // 9 段电平 dB
  response: null,      // 相对响应 dB
  correction: null,    // 补偿 dB
  ctx: null,
  running: false,
};

function cfg() { return TARGETS[state.target] || TARGETS.bt; }

/* ---------- 通用 ---------- */
function setStatus(text, kind) {
  el.status.textContent = text;
  el.status.className = 'status' + (kind ? ' ' + kind : '');
}
function setProgress(v) { el.progress.style.width = Math.max(0, Math.min(100, v)) + '%'; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function rms(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / buf.length);
}
function db(v) { return 20 * Math.log10(Math.max(v, 1e-8)); }
function round1(v) { return Math.round(v * 10) / 10; }

/* ---------- 设备枚举 ---------- */
async function listDevices() {
  const outSel = el.outDev, inSel = el.inDev;
  const prevOut = outSel.value, prevIn = inSel.value;
  outSel.innerHTML = '';
  inSel.innerHTML = '';

  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (e) {}

  const outs = devices.filter(d => d.kind === 'audiooutput');
  const ins = devices.filter(d => d.kind === 'audioinput');

  outSel.appendChild(new Option('系统默认输出', 'default'));
  outs.forEach(d => outSel.appendChild(new Option(d.label || '输出设备', d.deviceId)));
  inSel.appendChild(new Option('系统默认麦克风', 'default'));
  ins.forEach(d => inSel.appendChild(new Option(d.label || '麦克风', d.deviceId)));

  if (prevOut) outSel.value = prevOut;
  if (prevIn) inSel.value = prevIn;

  if (!outs.length) {
    el.devHint.textContent = '当前环境没有暴露可选输出设备：未连接蓝牙车机，或浏览器不支持切换输出。仍然可以测量（走系统默认输出）。';
  } else {
    el.devHint.textContent = '已发现 ' + outs.length + ' 个输出设备。车载蓝牙需要在系统里先配对连接，再回到本页刷新。';
  }
}

/* ---------- 信号生成 ---------- */
function makeBandNoise(ctx, center, seconds) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(1, len, rate);
  const d = buf.getChannelData(0);
  // 粉噪 → 带通由 Biquad 处理，这里只生成粉噪
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520; b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.0168980;
    d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.1;
    b6 = w * 0.115926;
  }
  return buf;
}


/* ---------- 粉噪声试听（车内听系统/低频） ---------- */
let pinkCtx = null, pinkSrc = null, pinkGain = null;

async function togglePink() {
  const btn = document.getElementById('btnPink');
  if (pinkSrc) {                       // 正在放 → 停
    try { pinkSrc.stop(); } catch (e) {}
    try { pinkCtx.close(); } catch (e) {}
    pinkCtx = pinkSrc = pinkGain = null;
    if (btn) { btn.textContent = '播放粉噪声（听系统）'; btn.classList.remove('on'); }
    return;
  }
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  pinkCtx = ctx;
  const buf = makeBandNoise(ctx, 0, 6);      // 6 秒粉噪，循环播
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  const g = ctx.createGain();
  g.gain.value = Number((document.getElementById('level') || {}).value || 55) / 100 * 0.35;
  src.connect(g).connect(ctx.destination);
  src.start();
  pinkSrc = src; pinkGain = g;
  if (btn) { btn.textContent = '停止粉噪声'; btn.classList.add('on'); }
}

/* 音频线程时钟：普通 setTimeout 在后台标签页会被节流到 1 秒，
   测量就会严重变慢。用 AudioWorklet 按采样数计时，切后台也准。 */
async function makeClock(ctx) {
  const code = `
    class HBClock extends AudioWorkletProcessor {
      constructor() { super(); this.n = 0; this.need = 0; this.on = false;
        this.port.onmessage = (e) => { this.n = 0; this.need = e.data; this.on = true; };
      }
      process() {
        if (this.on) {
          this.n += 128;
          if (this.n >= this.need) { this.on = false; this.port.postMessage(1); }
        }
        return true;
      }
    }
    registerProcessor('hb-clock', HBClock);
  `;
  const url = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
  await ctx.audioWorklet.addModule(url);

  const node = new AudioWorkletNode(ctx, 'hb-clock', { numberOfOutputs: 1 });
  const mute = ctx.createGain();
  mute.gain.value = 0;
  node.connect(mute).connect(ctx.destination);

  return {
    wait(seconds) {
      return new Promise(resolve => {
        node.port.onmessage = () => resolve();
        node.port.postMessage(Math.max(128, Math.round(seconds * ctx.sampleRate)));
      });
    },
  };
}

/* ---------- 实测 ---------- */
async function measureReal() {
  const outId = el.outDev.value;
  const inId = el.inDev.value;

  setStatus('请求麦克风权限…');
  let micStream;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: inId && inId !== 'default' ? { exact: inId } : undefined,
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      },
    });
  } catch (e) {
    throw new Error('拿不到麦克风权限：' + (e.message || e));
  }

  const ctx = new AudioContext();
  state.ctx = ctx;

  // 输出：WebAudio → MediaStream → <audio> → 指定输出设备（蓝牙车机）
  const dest = ctx.createMediaStreamDestination();
  el.spk.srcObject = dest.stream;
  if (el.spk.setSinkId && outId && outId !== 'default') {
    try { await el.spk.setSinkId(outId); }
    catch (e) { setStatus('切到所选输出设备失败，改用系统默认：' + (e.message || e), 'err'); }
  }
  await el.spk.play().catch(() => {});

  // 输入：麦克风 → 分析
  const micSrc = ctx.createMediaStreamSource(micStream);
  const an = ctx.createAnalyser();
  an.fftSize = 2048;
  an.smoothingTimeConstant = 0;
  micSrc.connect(an);
  const td = new Float32Array(an.fftSize);

  const gain = ctx.createGain();
  gain.gain.value = Number(el.level.value) / 100;
  gain.connect(dest);

  // 有 AudioWorklet 就用音频时钟，没有就退回普通定时器
  let clock = null;
  try { clock = await makeClock(ctx); } catch (e) { clock = null; }
  const wait = (sec) => (clock ? clock.wait(sec) : sleep(sec * 1000));

  const levels = [];
  for (let i = 0; i < BANDS.length; i++) {
    if (!state.running) throw new Error('已取消');

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = BANDS[i];
    bp.Q.value = 1.1;
    bp.connect(gain);

    const src = ctx.createBufferSource();
    src.buffer = makeBandNoise(ctx, BANDS[i], 2.2);
    src.loop = false;
    src.connect(bp);

    const c = cfg();
    setStatus('正在测 ' + BAND_LABEL[i] + ' Hz（' + (i + 1) + '/' + BANDS.length + '）');
    setProgress((i / BANDS.length) * 100);
    src.start();

    await wait(c.leadIn / 1000);   // 蓝牙延迟 + 车厢混响起来
    let acc = 0, n = 0;
    for (let t = 0; t < c.samples; t++) {
      an.getFloatTimeDomainData(td);
      acc += rms(td); n++;
      await wait(0.045);
    }
    levels.push(db(acc / n));

    src.stop(); src.disconnect();
    try { bp.disconnect(); } catch (e) {}
    await wait(0.12);
  }

  el.spk.pause();
  micStream.getTracks().forEach(t => t.stop());
  micSrc.disconnect();
  setProgress(100);
  return levels;
}

/* ---------- 模拟（自检） ---------- */
/* 用 OfflineAudioContext 离线渲染：不受后台标签页定时器节流影响，
   一次算完 9 个频段的“车厢响应”，只为验证测量→补偿→保存这条链路。 */
async function measureSim() {
  const RATE = 48000;
  const SECONDS = 1.2;
  const cabin = [
    { f: 100, g: 7, q: 1.2 },
    { f: 320, g: -5, q: 1.0 },
    { f: 1200, g: 2.5, q: 1.4 },
    { f: 3200, g: -3, q: 1.2 },
    { f: 9000, g: -5, q: 0.9 },
  ];
  const levels = [];

  for (let i = 0; i < BANDS.length; i++) {
    if (!state.running) throw new Error('已取消');
    setStatus('模拟测量 ' + BAND_LABEL[i] + ' Hz（' + (i + 1) + '/' + BANDS.length + '）');
    setProgress((i / BANDS.length) * 100);

    const ctx = new OfflineAudioContext(1, Math.floor(RATE * SECONDS), RATE);

    const src = ctx.createBufferSource();
    src.buffer = makeBandNoise(ctx, BANDS[i], SECONDS);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = BANDS[i];
    bp.Q.value = 1.1;

    let node = bp;
    src.connect(bp);
    cabin.forEach(c => {
      const f = ctx.createBiquadFilter();
      f.type = 'peaking'; f.frequency.value = c.f; f.gain.value = c.g; f.Q.value = c.q;
      node.connect(f); node = f;
    });
    node.connect(ctx.destination);

    src.start(0);
    const rendered = await ctx.startRendering();
    const data = rendered.getChannelData(0);
    // 跳过起始 20% 的瞬态，取后半段 RMS
    const from = Math.floor(data.length * 0.2);
    let acc = 0;
    for (let k = from; k < data.length; k++) acc += data[k] * data[k];
    const r = Math.sqrt(acc / (data.length - from));
    levels.push(db(r));

    await sleep(30);   // 让 UI 刷新，节流下也无所谓
  }
  setProgress(100);
  return levels;
}

/* ---------- 计算补偿 ---------- */
function computeCorrection(levels, strength) {
  const c = cfg();
  const mean = levels.reduce((a, b) => a + b, 0) / levels.length;
  const response = levels.map(v => v - mean);

  // 平滑：相邻加权，蓝牙多来一遍
  let smooth = response.slice();
  for (let pass = 0; pass < c.smoothPasses; pass++) {
    smooth = smooth.map((v, i) => {
      const prev = smooth[i - 1];
      const next = smooth[i + 1];
      if (prev === undefined) return v * 0.7 + next * 0.3;
      if (next === undefined) return v * 0.7 + prev * 0.3;
      return prev * 0.25 + v * 0.5 + next * 0.25;
    });
  }

  const correction = smooth.map(v => Math.max(-12, Math.min(12, round1(-v * strength))));

  // 蓝牙：16kHz 是编码截频区，不补偿，跟随 8k 的值，避免放大编码噪声
  if (c.capHigh) correction[correction.length - 1] = correction[correction.length - 2];

  return { response, correction };
}

/* 把 9 段补偿折算成播放器的 5 段 EQ + 低架/高架 + 预增益 */
function toPreset(correction) {
  const at = (f) => {
    const i = BANDS.indexOf(f);
    return i >= 0 ? correction[i] : 0;
  };
  const eq = [
    round1((at(60) + at(120)) / 2),
    at(250),
    at(1000),
    round1((at(2000) + at(4000)) / 2),
    at(16000),
  ];
  const bass = at(120);
  const treble = at(8000);
  return { eq, bass, treble, preamp: 0 };
}

/* ---------- 画图 ---------- */
function drawChart() {
  const c = el.chart;
  const ctx = c.getContext('2d');
  const W = c.width, H = c.height;
  const padL = 90, padR = 40, padT = 30, padB = 60;
  ctx.clearRect(0, 0, W, H);

  const maxDb = 12;
  const yOf = (v) => padT + (H - padT - padB) * (1 - (v + maxDb) / (maxDb * 2));
  const xOf = (i) => padL + (W - padL - padR) * (i / (BANDS.length - 1));

  // 网格
  ctx.strokeStyle = '#222228';
  ctx.fillStyle = '#5a5a66';
  ctx.font = '20px -apple-system,"Microsoft YaHei",sans-serif';
  ctx.lineWidth = 1;
  for (let v = -12; v <= 12; v += 6) {
    const y = yOf(v);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    ctx.fillText((v > 0 ? '+' : '') + v + ' dB', 8, y + 7);
  }
  ctx.textAlign = 'center';
  BANDS.forEach((f, i) => ctx.fillText(BAND_LABEL[i], xOf(i), H - 20));
  ctx.textAlign = 'left';

  if (!state.response) {
    ctx.fillStyle = '#4a4a52';
    ctx.fillText('尚未测量', padL + 20, H / 2);
    return;
  }

  const drawLine = (arr, color, width) => {
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath();
    arr.forEach((v, i) => {
      const x = xOf(i), y = yOf(v);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.fillStyle = color;
    arr.forEach((v, i) => {
      ctx.beginPath(); ctx.arc(xOf(i), yOf(v), width > 2 ? 5 : 4, 0, Math.PI * 2); ctx.fill();
    });
  };

  drawLine(state.response, '#5a5a66', 2);
  drawLine(state.correction, '#ffffff', 3);
}

/* ---------- 主流程 ---------- */
async function runMeasure() {
  if (state.running) return;
  state.running = true;
  el.btnMeasure.disabled = true;
  el.btnSave.disabled = true;
  el.btnPreview.disabled = true;
  setStatus('准备中…');

  try {
    const levels = state.mode === 'sim' ? await measureSim() : await measureReal();
    const strength = Number(el.strength.value) / 100;
    const { response, correction } = computeCorrection(levels, strength);
    state.measured = levels;
    state.response = response;
    state.correction = correction;
    drawChart();

    const preset = toPreset(correction);
    el.resultHint.innerHTML =
      '实测响应：' + response.map((v, i) => BAND_LABEL[i] + ' ' + (v > 0 ? '+' : '') + round1(v)).join('，') +
      '<br>补偿：EQ ' + preset.eq.map(v => (v > 0 ? '+' : '') + v).join(' / ') +
      '，低架 ' + preset.bass + ' dB，高架 ' + preset.treble + ' dB';

    setStatus('测量完成，可以试听或保存', 'ok');
    el.btnSave.disabled = false;
    el.btnPreview.disabled = false;
  } catch (e) {
    setStatus('测量失败：' + (e.message || e), 'err');
  } finally {
    state.running = false;
    el.btnMeasure.disabled = false;
    if (state.ctx) { try { state.ctx.close(); } catch (e) {} state.ctx = null; }
    setTimeout(() => setProgress(0), 800);
  }
}

function savePreset() {
  if (!state.correction) return;
  const c = cfg();
  const preset = toPreset(state.correction);
  const payload = {
    version: 1,
    target: state.target,
    label: c.label,
    savedAt: new Date().toISOString(),
    mode: state.mode,
    response: state.response,
    correction: state.correction,
    eq: preset.eq, bass: preset.bass, treble: preset.treble, preamp: preset.preamp,
  };
  try {
    localStorage.setItem(c.key, JSON.stringify(payload));
    setStatus('已保存为「' + c.label + '」预设，回到播放器刷新即可选用', 'ok');
  } catch (e) {
    setStatus('保存失败：' + (e.message || e), 'err');
  }
}

async function previewAB() {
  if (!state.correction) return;
  setStatus('试听：先放原声 3 秒，再切换到补偿…');
  const ctx = new AudioContext();
  const res = await fetch('/api/tracks').then(r => r.json()).catch(() => null);
  const track = res && res.tracks ? res.tracks.find(t => t.format === 'MP3') : null;
  if (!track) { setStatus('没有可试听的曲目（服务未启动？）', 'err'); return; }

  const audio = new Audio('/audio?p=' + encodeURIComponent(track.path));
  audio.crossOrigin = 'anonymous';
  const src = ctx.createMediaElementSource(audio);

  const preset = toPreset(state.correction);
  const filters = [60, 230, 910, 3600, 14000].map(f => {
    const b = ctx.createBiquadFilter();
    b.type = 'peaking'; b.frequency.value = f; b.Q.value = 1; b.gain.value = 0;
    return b;
  });
  const bass = ctx.createBiquadFilter(); bass.type = 'lowshelf'; bass.frequency.value = 120;
  const treble = ctx.createBiquadFilter(); treble.type = 'highshelf'; treble.frequency.value = 8000;

  let node = src;
  node.connect(filters[0]); node = filters[0];
  filters.slice(1).forEach(f => { node.connect(f); node = f; });
  node.connect(bass); node.connect(treble);   // 保持简单：并到同一节点
  treble.connect(ctx.destination);

  await audio.play().catch(() => {});
  setStatus('原声播放中…（3 秒后切换补偿）');
  await sleep(3000);

  filters.forEach((f, i) => f.gain.value = preset.eq[i] || 0);
  bass.gain.value = preset.bass;
  treble.gain.value = preset.treble;
  setStatus('已切换到补偿曲线，对比听差别', 'ok');

  setTimeout(() => {
    try { audio.pause(); ctx.close(); } catch (e) {}
    setStatus('试听结束');
  }, 12000);
}

/* ---------- 事件 ---------- */
el.tabReal.addEventListener('click', () => {
  state.mode = 'real';
  el.tabReal.classList.add('on');
  el.tabSim.classList.remove('on');
  el.inDev.disabled = false;
  el.devHint.textContent = '蓝牙输出受系统限制：需要系统已配对并连接车机；网页只能切到系统已暴露的设备。';
});

el.tabSim.addEventListener('click', () => {
  state.mode = 'sim';
  el.tabSim.classList.add('on');
  el.tabReal.classList.remove('on');
  el.inDev.disabled = true;
  el.devHint.textContent = '模拟模式：内部用一组滤波器假装“车厢响应”，不发声、不用麦克风，只用来验证测量与补偿逻辑。';
});

el.strength.addEventListener('input', () => {
  el.strengthVal.textContent = el.strength.value + '%';
  if (state.measured) {
    const { response, correction } = computeCorrection(state.measured, Number(el.strength.value) / 100);
    state.response = response;
    state.correction = correction;
    drawChart();
  }
});

el.btnMeasure.addEventListener('click', runMeasure);
el.btnSave.addEventListener('click', savePreset);
el.btnPreview.addEventListener('click', previewAB);
el.btnClear.addEventListener('click', () => {
  const keys = [TARGETS.bt.key, TARGETS.wired.key, 'heibai.carEq'];
  let removed = 0;
  keys.forEach(k => {
    if (localStorage.getItem(k)) { localStorage.removeItem(k); removed++; }
  });
  setStatus(removed ? '已清除保存的车内预设（蓝牙 / 有线都清了）' : '没有保存过车内预设', 'ok');
});

/* 调音对象：蓝牙 / 非蓝牙 */
function setTarget(t) {
  state.target = t;
  el.targetBt.classList.toggle('on', t === 'bt');
  el.targetWired.classList.toggle('on', t === 'wired');
  el.btnSave.textContent = '保存为「' + cfg().label + '」预设';
  el.targetHint.textContent = t === 'bt'
    ? '蓝牙模式：等待 1.5 秒起测、平均更久、不平滑两次，且不补偿 16kHz（SBC/AAC 会砍掉高频，硬补只会放大编码噪声）。测量前确认输出设备选的是车载蓝牙。'
    : '非蓝牙模式：USB / AUX / 系统默认输出，延迟小，9 个频段全部参与补偿。测量前确认输出设备选的是车机对应的那个（不要选蓝牙）。';
  // 结果作废：换了对象就不能沿用上一次的曲线
  state.response = null;
  state.correction = null;
  state.measured = null;
  el.btnSave.disabled = true;
  el.btnPreview.disabled = true;
  drawChart();
  el.resultHint.textContent = '测量后这里会显示各频段的偏差与生成的补偿量。补偿会写成一个独立的「' + cfg().label + '」预设，不影响原有 8 个预设。';
}

el.targetBt.addEventListener('click', () => setTarget('bt'));
el.targetWired.addEventListener('click', () => setTarget('wired'));

navigator.mediaDevices.addEventListener('devicechange', listDevices);
listDevices();
setTarget('bt');
drawChart();
