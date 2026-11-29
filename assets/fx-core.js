'use strict';

/* 黑白音乐 · 音效核心
   这里只放「纯 DSP」：预设数据、节点搭建、参数套用。
   播放器（app.js）和验收页（test.js）都调这里的同一份实现，
   避免测试测的是一套、实际跑的又是另一套。 */

const FX_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

/* eq: 5 段增益 dB；drive: 软饱和量；reverb/room: 混响湿度与长度；
   widen: 立体声扩展；comp: [阈值dB, 压缩比] 或 null；hp: 高通 Hz
   —— eq/bass/treble/preamp 由测量调音得到（见 TUNING.md），不要手改。 */
const FX_PRESETS = {
  flat:      { label: '原声',     eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
               bass: 0,    treble: 0,    drive: 0,    reverb: 0,    room: 0.5, widen: 0,    comp: null,      hp: 20, preamp: 0 },
  d3:        { label: '3D丽音',   eq: [0.4, 1.0, 0.2, -0.2, 0.4, 1.4, 2.6, 3.6, 2.4, 1.0],
               bass: 1.7,  treble: 2.4,    drive: 0.08, reverb: 0.1,  room: 0.7, widen: 0.45, comp: null,      hp: 30, preamp: -2.0 },
  superbass: { label: '超重低音', eq: [2.8, 2.6, 2.4, 2.6, 1.6, 1.6, 2.0, 2.4, 1.8, 1.0],
               bass: 7.6, treble: 1.2, drive: 0.12, reverb: 0.02, room: 0.4, widen: 0.12, comp: [-18, 4],   hp: 30, preamp: -10.6 },
  vocal:     { label: '纯净人声', eq: [-2, -0.4, -1.6, -1.6, 1.2, 3.4, 5.4, 6.6, 3.2, 0.2],
               bass: -7.9, treble: 2.0,    drive: 0,    reverb: 0.03, room: 0.4, widen: 0,    comp: [-22, 3],   hp: 85, preamp: -7.1 },
  surround:  { label: '全景环绕', eq: [1.6, 0.6, -2.5, -1.8, -1.2, -0.9, -0.2, 0.3, 0.3, 0.3],
               bass: 1.3,  treble: 1.6,  drive: 0.05, reverb: 0.28, room: 1.6, widen: 0.9,  comp: null,      hp: 30, preamp: 0.0 },
  tube:      { label: '电子管',   eq: [1.2, 1.0, 0.8, 0.4, 0.4, 0.6, 1.0, 1.2, 0.2, -0.8],
               bass: 2.4,  treble: 0.4, drive: 0.45, reverb: 0.06, room: 0.6, widen: 0.15, comp: [-20, 3],   hp: 25, preamp: -15 },
  vinyl:     { label: '黑胶',     eq: [-1, -0.5, 0.5, 0, -0.6, -1, -1.8, -2.6, -2.2, -1.9],
               bass: -0.2, treble: -5.6, drive: 0.3,  reverb: 0.07, room: 0.5, widen: 0.1,  comp: null,      hp: 45, preamp: -6 },
  night:     { label: '夜听',     eq: [1.4, 1.2, 0.2, 0, 0.2, 0.6, 0.8, 0.6, 0, -0.6],
               bass: 1.7,  treble: 0.6, drive: 0,    reverb: 0.05, room: 0.5, widen: 0,    comp: [-30, 6],   hp: 30, preamp: -12.5 },

  classical: { label: '古典',     eq: [0.4, 0.5, 0.2, 0.2, 0.5, 1.0, 1.4, 1.2, 0.6, 0.2],
               bass: 0.5,  treble: 1.0,  drive: 0,    reverb: 0.14, room: 1.2, widen: 0.35, comp: null,      hp: 25, preamp: -1 },
  jazz:      { label: '爵士',     eq: [1, 1.2, 0.6, 0.2, 0, 0.8, 1.8, 2.0, 1.2, 0.6],
               bass: 1.2,  treble: 1.6,  drive: 0.06, reverb: 0.09, room: 0.7, widen: 0.25, comp: null,      hp: 30, preamp: -2 },
  electronic:{ label: '电子',     eq: [4, 3.4, 2, 0.2, -0.8, 0, 1, 2, 2, 1.4],
               bass: 4.5,  treble: 1.5,  drive: 0.1,  reverb: 0.06, room: 0.6, widen: 0.4,  comp: [-20, 3],   hp: 28, preamp: -4 },
  nearfield: { label: '近场监听', eq: [-2, -1.4, -0.6, 0.4, 1.4, 2.2, 3.2, 2.6, 1.2, -0.4],
               bass: -1.5, treble: 1.2,  drive: 0,    reverb: 0,    room: 0.4, widen: 0,    comp: null,      hp: 35, preamp: 0 },
};


/* 验收用的目标频响（dB，相对原声），与 TUNING.md 一致
   vocal 的 60Hz 目标是 -13 而不是 -8：该预设带 85Hz 高通，
   低频必然被砍，早期目标按“轻砍”写的，与设计不符。 */
const FX_TARGETS = {
  d3:       [0.5, 0.5, 0, 0.5, 1, 2, 3, 2, 1.5],
  superbass:[7, 6, 2, 0, -0.5, -1, -2, -2.5, -3],
  vocal:    [-13, -5, -2, 1, 3, 4, 4.5, 1.5, 0],
  surround: [1.5, 1, 0, -0.5, 0, 1, 1.5, 2, 2],
  tube:     [2.5, 2, 1, 0.5, 0, 0, 0.5, -1, -2.5],
  vinyl:    [1.5, 1, 0.5, 0, -0.5, -1, -1.5, -3, -6],
  night:    [1, 1, 0, 0, 0, 0, 0, -0.5, -1],
};

const FX_TEST_BANDS = [60, 120, 250, 500, 1000, 2000, 4000, 8000, 16000];

/* 整体补偿：预设的 preamp 为了对齐频响会压低音量，这里统一提回来 */
const FX_MAKEUP = Math.pow(10, 5.0 / 20);    // +5 dB（整体提响度，蓝牙偏小时更明显）

function fxMasterGain() { return FX_MAKEUP; }   // 供验收页参考

function fxDbToGain(db) { return Math.pow(10, db / 20); }

function fxMakeImpulse(ctx, seconds) {
  const rate = ctx.sampleRate;
  const len = Math.max(1, Math.floor(rate * seconds));
  const buf = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      const decay = Math.pow(1 - i / len, 2.6);
      data[i] = (Math.random() * 2 - 1) * decay * 0.45;
    }
  }
  return buf;
}

function fxMakeSaturation(amount) {
  const n = 1024;
  const curve = new Float32Array(n);
  const k = Math.max(0.001, amount * 6);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / Math.tanh(k);
  }
  return curve;
}

/**
 * 搭一条完整的音效链（不含音源与输出）。
 * 返回 { nodes, input }：把音源接到 input，把 nodes.master 接到 destination。
 */
function fxBuildChain(ctx) {
  const preamp = ctx.createGain();

  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = 20;
  hp.Q.value = 0.7;

  const filters = FX_BANDS.map(freq => {
    const b = ctx.createBiquadFilter();
    b.type = 'peaking';
    b.frequency.value = freq;
    b.Q.value = 1;
    b.gain.value = 0;
    return b;
  });

  const bass = ctx.createBiquadFilter();
  bass.type = 'lowshelf';
  bass.frequency.value = 120;

  const treble = ctx.createBiquadFilter();
  treble.type = 'highshelf';
  treble.frequency.value = 8000;

  const driveIn = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  shaper.oversample = '2x';
  const driveOut = ctx.createGain();

  const mixBus = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const convolver = ctx.createConvolver();

  const splitter = ctx.createChannelSplitter(2);
  const merger = ctx.createChannelMerger(2);
  const mainL = ctx.createGain();
  const mainR = ctx.createGain();
  const crossLR = ctx.createGain();
  const crossRL = ctx.createGain();
  const delayLR = ctx.createDelay(0.05);
  const delayRL = ctx.createDelay(0.05);

  const comp = ctx.createDynamicsCompressor();
  const makeup = ctx.createGain();          // 整体提响度（在限幅之前）
  makeup.gain.value = FX_MAKEUP;
  const master = ctx.createGain();

  // 限幅器：加响度之后防止削波
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -4;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.12;

  const dry3d = ctx.createGain();
  const wet3d = ctx.createGain();
  const panner = ctx.createPanner();
  panner.panningModel = 'HRTF';
  panner.distanceModel = 'inverse';
  panner.refDistance = 1;
  panner.maxDistance = 12;
  panner.rolloffFactor = 0.45;
  dry3d.gain.value = 1;
  wet3d.gain.value = 0;

  let node = preamp;
  node.connect(hp); node = hp;
  filters.forEach(f => { node.connect(f); node = f; });
  node.connect(bass); node = bass;
  node.connect(treble); node = treble;
  node.connect(driveIn); node = driveIn;
  node.connect(shaper); node = shaper;
  node.connect(driveOut); node = driveOut;
  node.connect(mixBus);

  mixBus.connect(dry);
  mixBus.connect(convolver);
  convolver.connect(wet);
  dry.connect(splitter);
  wet.connect(splitter);

  splitter.connect(mainL, 0);
  mainL.connect(merger, 0, 0);
  splitter.connect(mainR, 1);
  mainR.connect(merger, 0, 1);
  splitter.connect(crossLR, 0);
  crossLR.connect(delayLR);
  delayLR.connect(merger, 0, 1);
  splitter.connect(crossRL, 1);
  crossRL.connect(delayRL);
  delayRL.connect(merger, 0, 0);

  merger.connect(dry3d);
  dry3d.connect(comp);
  merger.connect(panner);
  panner.connect(wet3d);
  wet3d.connect(comp);
  comp.connect(makeup);        // 先提响度
  makeup.connect(limiter);     // 再限幅
  limiter.connect(master);     // master 只做切换时的淡入淡出

  return {
    input: preamp,
    nodes: {
      preamp, hp, filters, bass, treble, driveIn, shaper, driveOut,
      mixBus, dry, wet, convolver, mainL, mainR, crossLR, crossRL,
      delayLR, delayRL, dry3d, wet3d, panner, comp, makeup, limiter, master, room: 0,
    },
  };
}

/** 把预设参数写到链上（不含 3D，3D 由调用方处理） */
function fxApplyParams(nodes, ctx, state) {
  const n = nodes;
  if (!n) return;
  const on = !!state.on;
  const zeros = new Array(FX_BANDS.length).fill(0);
  const eq = on ? (state.eq || zeros) : zeros;

  n.preamp.gain.value = on ? fxDbToGain(state.preamp || 0) : 1;
  n.hp.frequency.value = on ? (state.hp || 20) : 20;
  n.filters.forEach((f, i) => { f.gain.value = eq[i] || 0; });
  n.bass.gain.value = on ? (state.bass || 0) : 0;
  n.treble.gain.value = on ? (state.treble || 0) : 0;

  const drive = on ? (state.drive || 0) : 0;
  if (drive > 0.01) {
    n.shaper.curve = fxMakeSaturation(drive);
    n.driveIn.gain.value = 1 + drive * 1.5;
    n.driveOut.gain.value = 1 / (1 + drive * 0.8);
  } else {
    n.shaper.curve = null;
    n.driveIn.gain.value = 1;
    n.driveOut.gain.value = 1;
  }

  const wetAmount = on ? Math.min(1, Math.max(0, state.reverb || 0)) : 0;
  n.wet.gain.value = wetAmount;
  n.dry.gain.value = 1 - wetAmount * 0.35;

  const room = on ? (state.room || 0.5) : 0.5;
  if (room > 0 && Math.abs(room - n.room) > 0.01) {
    n.convolver.buffer = fxMakeImpulse(ctx, room);
    n.room = room;
  }

  const widen = on ? Math.min(1, Math.max(0, state.widen || 0)) : 0;
  n.mainL.gain.value = 1;
  n.mainR.gain.value = 1;
  n.crossLR.gain.value = widen * 0.35;
  n.crossRL.gain.value = widen * 0.35;
  n.delayLR.delayTime.value = 0.012;
  n.delayRL.delayTime.value = 0.009;

  const comp = (on && Array.isArray(state.comp)) ? state.comp : null;
  if (comp) {
    n.comp.threshold.value = comp[0];
    n.comp.knee.value = 10;
    n.comp.ratio.value = comp[1];
    n.comp.attack.value = 0.006;
    n.comp.release.value = 0.25;
  } else {
    n.comp.threshold.value = 0;
    n.comp.knee.value = 0;
    n.comp.ratio.value = 1;
    n.comp.attack.value = 0.003;
    n.comp.release.value = 0.25;
  }

  if (n.master) n.master.gain.value = 1;   // 响度补偿在 makeup 节点上
}

/**
 * 平滑切预设：先把总音量压到 0，再改参数，然后淡回来。
 * 直接改参数会因为波形突然跳变产生 "pop" 声。
 */
function fxApplySmooth(nodes, ctx, state) {
  if (!nodes || !ctx) return;
  const g = nodes.master.gain;
  const now = ctx.currentTime;

  g.cancelScheduledValues(now);
  g.setValueAtTime(g.value, now);
  g.linearRampToValueAtTime(0.0001, now + 0.03);

  setTimeout(() => {
    fxApplyParams(nodes, ctx, state);
    const t2 = ctx.currentTime;
    g.cancelScheduledValues(t2);
    g.setValueAtTime(0.0001, t2);
    g.linearRampToValueAtTime(1, t2 + 0.08);
  }, 45);
}

/** 3D 位置：方位角(度，前=0 右=+90)、仰角(度)、距离(米) */
function fxSetPanner(nodes, ctx, az, elev, dist) {
  const p = nodes && nodes.panner;
  if (!p) return null;
  const a = az * Math.PI / 180;
  const e = elev * Math.PI / 180;
  const x = dist * Math.cos(e) * Math.sin(a);
  const y = dist * Math.sin(e);
  const z = -dist * Math.cos(e) * Math.cos(a);
  if (p.positionX) {
    const t = ctx ? ctx.currentTime : 0;
    p.positionX.setTargetAtTime(x, t, 0.03);
    p.positionY.setTargetAtTime(y, t, 0.03);
    p.positionZ.setTargetAtTime(z, t, 0.03);
  } else {
    p.setPosition(x, y, z);
  }
  return { x, y, z };
}
