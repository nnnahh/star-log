import * as THREE from 'three';
import { SYMBOLS, STAR, MOODS, LINE, GHOST, SELECT, LAYOUT, DIGITS, CROSSINGS } from './config.js';
import { RECORDS } from './data.js';

// ---------- 데이터 준비 ----------
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

function parseDate(str) {
  const [y, m, d] = str.split('-').map(Number);
  return { y, m, d, weekday: new Date(y, m - 1, d).getDay() };
}

// 'YYYY-MM' → 그 달 기록(날짜순)
const months = {};
for (const rec of RECORDS) {
  const key = rec.date.slice(0, 7);
  (months[key] ||= []).push({ ...rec, ...parseDate(rec.date) });
}
const monthKeys = Object.keys(months).sort();
for (const k of monthKeys) months[k].sort((a, b) => a.d - b.d);

// 월요일 시작 주 단위로 날짜(1일~말일)를 묶기
function groupWeeks(y, m) {
  const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  const lastDay = new Date(y, m, 0).getDate();
  const weeks = [];
  for (let d = 1; d <= lastDay; d++) (weeks[Math.floor((d - 1 + offset) / 7)] ||= []).push(d);
  // 달의 첫 주·마지막 주가 너무 짧으면 옆 주에 합치기
  const max = LAYOUT.mergeMaxDays;
  if (weeks.length > 1 && weeks[0].length <= max) weeks[1].unshift(...weeks.shift());
  if (weeks.length > 1 && weeks[weeks.length - 1].length <= max) weeks[weeks.length - 2].push(...weeks.pop());
  return weeks;
}

// ---------- 숫자 획 ----------
// 획을 촘촘한 꺾은선으로 바꾸고, 시작점부터의 길이를 함께 기록해요.
function buildStroke(commands) {
  const path = new THREE.Path();
  for (const [type, ...v] of commands) {
    if (type === 'M') path.moveTo(...v);
    else if (type === 'L') path.lineTo(...v);
    else path.bezierCurveTo(...v);
  }
  // 필기체처럼 위로 갈수록 오른쪽으로 밀기 (높이와 가로획 방향은 그대로)
  const slant = Math.tan(THREE.MathUtils.degToRad(LAYOUT.slantDeg));
  const points = path.getPoints(80).map((p) => new THREE.Vector2(p.x + p.y * slant, p.y));
  const lengths = [0];
  for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + points[i].distanceTo(points[i - 1]));
  return { points, lengths, total: lengths[lengths.length - 1] };
}

// 시작점에서 길이 s만큼 간 곳의 좌표
function pointAt({ points, lengths }, s) {
  let i = 1;
  while (i < points.length - 1 && lengths[i] < s) i++;
  const span = lengths[i] - lengths[i - 1];
  const t = span ? THREE.MathUtils.clamp((s - lengths[i - 1]) / span, 0, 1) : 0;
  return points[i - 1].clone().lerp(points[i], t);
}

// 칸을 획 위에 날짜 순서대로 고르게 놓되, 모서리·삐침·교차점에서 붙는 칸만 벌려요.
// 1) 어느 두 칸도 minStarGap 이상 떨어진 배치를 하나 찾고
// 2) 그 조건을 지키면서 각 칸을 '획 길이로 똑같이 나눈 자리'에 가장 가깝게 옮겨요.
function slotLengths(stroke, count, digit) {
  const STEPS = 800;
  const samples = Array.from({ length: STEPS + 1 }, (_, i) => pointAt(stroke, (stroke.total * i) / STEPS));
  const slant = Math.tan(THREE.MathUtils.degToRad(LAYOUT.slantDeg));
  const crossings = (CROSSINGS[digit] || []).map(([x, y]) => new THREE.Vector2(x + y * slant, y));
  const offCrossing = (i) => crossings.every((c) => samples[i].distanceTo(c) >= LAYOUT.crossClear);
  const apart = (i, others, gap) => others.every((k) => samples[i].distanceTo(samples[k]) >= gap);
  const even = Array.from({ length: count }, (_, i) => Math.round((STEPS * i) / (count - 1)));

  // 1) 앞에서부터 차례로 자리 잡기. 안 들어가면 간격을 조금씩 줄여요.
  let picked = null, gap = LAYOUT.minStarGap * 1.02;
  for (; !picked && gap > 0.05; gap *= 0.995) {
    const chosen = [0];
    for (let i = 1; i < STEPS && chosen.length < count - 1; i++) {
      if (offCrossing(i) && apart(i, [...chosen, STEPS], gap)) chosen.push(i);
    }
    if (chosen.length === count - 1 && apart(STEPS, chosen, gap)) picked = [...chosen, STEPS];
  }
  if (!picked) picked = even;
  const limit = Math.min(gap, LAYOUT.minStarGap);

  // 2) 고른 자리 쪽으로 끌어당기기 (양 끝 칸은 획의 시작과 끝에 고정)
  for (let pass = 0, moved = true; moved && pass < 20; pass++) {
    moved = false;
    for (let k = count - 2; k > 0; k--) {
      const others = picked.filter((_, j) => j !== k);
      const step = Math.sign(picked[k] - even[k]);
      for (let i = even[k]; i !== picked[k]; i += step) {
        if (i > picked[k - 1] && i < picked[k + 1] && offCrossing(i) && apart(i, others, limit)) {
          picked[k] = i;
          moved = true;
          break;
        }
      }
    }
  }
  return picked.map((i) => (stroke.total * i) / STEPS);
}

// ---------- 배치 ----------
// 1주차를 12시에 두고 시계 방향으로 고르게 놓아요. 숫자는 원을 따라 돌리지 않아요.
function layoutMonth(key) {
  const [y, m] = key.split('-').map(Number);
  const byDay = new Map(months[key].map((r) => [r.d, r]));
  const weeks = groupWeeks(y, m);
  const H = LAYOUT.digitHeight;

  return weeks.map((days, i) => {
    const angle = Math.PI / 2 - (i * 2 * Math.PI) / weeks.length;
    const center = new THREE.Vector2(Math.cos(angle), Math.sin(angle)).multiplyScalar(LAYOUT.ringRadius);
    const place = (v) => v.clone().multiplyScalar(H).add(center);

    const stroke = buildStroke(DIGITS[i + 1]);
    const count = Math.max(LAYOUT.minSlots, days.length);
    const lead = i === 0 ? count - days.length : 0; // 첫 주는 앞쪽(지난달 요일)이 빈 자리
    const slots = slotLengths(stroke, count, i + 1).map((s, k) => ({
      s,
      pos: place(pointAt(stroke, s)),
      day: byDay.get(days[k - lead]) || null,
    }));

    // 선: 획의 곡선을 따라. 첫 별 ~ 마지막 별 바깥은 빈 칸 구간(empty)
    // t는 획 시작(0) → 끝(1) 위치로, 끝으로 갈수록 선을 흐리게 하는 데 써요.
    // gap은 별·점 가까이에서 선을 비우는 값(0 = 안 보임, 1 = 온전히 보임)
    const gapAt = (pos) => slots.reduce((min, slot) => {
      const [near, far] = slot.day ? LINE.starGap : LINE.ghostGap;
      return Math.min(min, THREE.MathUtils.smoothstep(pos.distanceTo(slot.pos), near, far));
    }, 1);
    const lines = [];
    const addLine = (from, to, empty) => {
      if (to <= from) return;
      // 선을 비우는 곳이 매끄럽도록 꺾은선을 잘게 나눠요.
      const knots = [from, ...stroke.lengths.filter((s) => s > from && s < to), to];
      const fine = [from];
      for (let i = 1; i < knots.length; i++) {
        const parts = Math.ceil((knots[i] - knots[i - 1]) / 0.008) || 1;
        for (let k = 1; k <= parts; k++) fine.push(knots[i - 1] + ((knots[i] - knots[i - 1]) * k) / parts);
      }
      const verts = fine.map((s) => {
        const pos = place(pointAt(stroke, s));
        return { pos, t: s / stroke.total, gap: gapAt(pos) };
      });
      lines.push({ empty, verts });
    };
    const starAt = slots.filter((p) => p.day).map((p) => p.s);
    const head = slots[0].s, tail = slots[slots.length - 1].s;
    if (starAt.length) {
      const first = starAt[0], last = starAt[starAt.length - 1];
      addLine(head, first, true);
      addLine(first, last, false);
      addLine(last, tail, true);
    } else {
      addLine(head, tail, true);
    }
    return { number: i + 1, days, center, slots, lines, outline: stroke.points.map(place) };
  });
}

// ---------- Three.js 기본 ----------
const stage = document.getElementById('stage');
const titleEl = document.getElementById('month-title');
const infoEl = document.getElementById('info');
const prevBtn = document.getElementById('prev');
const nextBtn = document.getElementById('next');

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearColor(0x04060e);
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 500);

function canvasTexture(size, draw) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// 별 빛 번짐 텍스처 (이미지 파일 없이 캔버스로 생성)
const glowTexture = canvasTexture(128, (g, size) => {
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0.0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.18, 'rgba(255,255,255,0.95)');
  grad.addColorStop(0.32, 'rgba(255,255,255,0.4)');
  grad.addColorStop(0.6, 'rgba(255,255,255,0.08)');
  grad.addColorStop(1.0, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
});

// 흐린 점 텍스처 (빛 번짐 없는 작은 원)
const dotTexture = canvasTexture(64, (g, size) => {
  g.fillStyle = '#fff';
  g.beginPath();
  g.arc(size / 2, size / 2, size / 2 - 2, 0, Math.PI * 2);
  g.fill();
});

// 선택한 별의 빛 테두리 텍스처 (가운데는 비어 있음)
const ringTexture = canvasTexture(128, (g, size) => {
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0.0, 'rgba(255,255,255,0)');
  grad.addColorStop(0.3, 'rgba(255,255,255,0)');
  grad.addColorStop(0.5, 'rgba(255,255,255,0.9)');
  grad.addColorStop(0.7, 'rgba(255,255,255,0.3)');
  grad.addColorStop(1.0, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
});

// 배경의 희미한 별 (움직이지 않음, 클릭 대상 아님)
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
(function addBackgroundStars() {
  const count = 500;
  const pos = new Float32Array(count * 3);
  const rand = mulberry32(12345);
  for (let i = 0; i < count; i++) {
    pos[i * 3] = (rand() - 0.5) * 220;
    pos[i * 3 + 1] = (rand() - 0.5) * 220;
    pos[i * 3 + 2] = -60 - rand() * 60;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({ color: 0x8090b0, size: 0.35, transparent: true, opacity: 0.5, depthWrite: false });
  scene.add(new THREE.Points(geo, mat));
})();

// ---------- 선 그리기 ----------
const lineColor = new THREE.Color(LINE.color);

// 선의 진하기: 획 끝으로 갈수록 흐리게, 빈 칸 구간은 더 흐리게, 별 가까이는 비움
function lineAlpha(vert, empty) {
  return THREE.MathUtils.lerp(LINE.start, LINE.end, vert.t) * (empty ? LINE.emptyScale : 1) * vert.gap;
}

// 1픽셀 선: 점마다 진하기를 다르게
function makeThinLine({ verts, empty }) {
  const geo = new THREE.BufferGeometry().setFromPoints(verts.map((v) => new THREE.Vector3(v.pos.x, v.pos.y, 0)));
  const rgba = verts.flatMap((v) => [lineColor.r, lineColor.g, lineColor.b, lineAlpha(v, empty)]);
  geo.setAttribute('color', new THREE.Float32BufferAttribute(rgba, 4));
  const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false });
  const line = new THREE.Line(geo, mat);
  line.renderOrder = 1;
  return line;
}

// 빛 번짐: 선분마다 사각형을 깔고, 선분까지의 거리로 밝기를 계산해요.
// 겹치는 곳은 더하지 않고 더 밝은 값만 써서(MaxEquation) 모서리가 뭉치지 않아요.
function makeLineGlow(lines) {
  const half = LINE.glowWidth / 2;
  const pos = [], segA = [], segB = [], segAlpha = [];
  for (const { verts, empty } of lines) {
    for (let i = 0; i < verts.length - 1; i++) {
      const a = verts[i].pos, b = verts[i + 1].pos;
      const along = b.clone().sub(a).normalize().multiplyScalar(half);
      const side = new THREE.Vector2(-along.y, along.x);
      const q = [
        a.clone().sub(along).add(side), a.clone().sub(along).sub(side),
        b.clone().add(along).add(side), b.clone().add(along).sub(side),
      ];
      for (const k of [0, 1, 2, 2, 1, 3]) {
        pos.push(q[k].x, q[k].y, 0);
        segA.push(a.x, a.y);
        segB.push(b.x, b.y);
        segAlpha.push(lineAlpha(verts[i], empty), lineAlpha(verts[i + 1], empty));
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('segA', new THREE.Float32BufferAttribute(segA, 2));
  geo.setAttribute('segB', new THREE.Float32BufferAttribute(segB, 2));
  geo.setAttribute('segAlpha', new THREE.Float32BufferAttribute(segAlpha, 2));
  const mat = new THREE.ShaderMaterial({
    uniforms: { uColor: { value: lineColor }, uHalf: { value: half }, uStrength: { value: LINE.glow } },
    vertexShader: `
      attribute vec2 segA, segB, segAlpha;
      varying vec2 vPos, vA, vB, vAlpha;
      void main() {
        vPos = position.xy; vA = segA; vB = segB; vAlpha = segAlpha;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uHalf, uStrength;
      varying vec2 vPos, vA, vB, vAlpha;
      void main() {
        vec2 pa = vPos - vA, ba = vB - vA;
        float t = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
        float d = length(pa - ba * t) / uHalf;
        float a = mix(vAlpha.x, vAlpha.y, t) * uStrength * exp(-d * d * 4.0) * (1.0 - smoothstep(0.8, 1.0, d));
        gl_FragColor = vec4(uColor, 1.0);
        #include <colorspace_fragment>
        gl_FragColor.rgb *= a;
      }`,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.MaxEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 0;
  return mesh;
}

// ---------- 별자리 그리기 ----------
let current = null; // { group, weeks, stars, ghosts, key }
let monthIndex = 0;

function clearConstellation() {
  if (!current) return;
  tweens.clear();
  selected = null;
  current.group.traverse((o) => {
    o.geometry?.dispose();
    o.material?.dispose();
  });
  scene.remove(current.group);
  current = null;
}

function buildConstellation(key) {
  clearConstellation();
  const weeks = layoutMonth(key);
  const group = new THREE.Group();
  const stars = [], ghosts = [];


  for (const week of weeks) {
    // 선 (주 안에서만, 숫자끼리는 잇지 않음): 빛 번짐 위에 가는 선
    group.add(makeLineGlow(week.lines));
    for (const piece of week.lines) group.add(makeThinLine(piece));

    // 별 (색 = 기호, 밝기 = 기분, 크기는 모두 같음) · 빈 자리는 흐린 점
    for (const slot of week.slots) {
      const mat = new THREE.SpriteMaterial({
        map: slot.day ? glowTexture : dotTexture,
        color: slot.day ? SYMBOLS[slot.day.symbol].color : GHOST.color,
        opacity: slot.day ? MOODS[slot.day.mood].opacity : GHOST.opacity,
        transparent: true,
        blending: slot.day ? THREE.AdditiveBlending : THREE.NormalBlending,
        depthWrite: false,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.position.set(slot.pos.x, slot.pos.y, 0.01);
      sprite.scale.setScalar(slot.day ? STAR.size : GHOST.size);
      sprite.renderOrder = 2;
      group.add(sprite);
      (slot.day ? stars : ghosts).push({ day: slot.day, sprite });
    }
  }

  scene.add(group);
  current = { group, weeks, stars, ghosts, key };

  const info = {
    month: key,
    stars: stars.length,
    ghosts: ghosts.length,
    weeks: weeks.map((w) => ({ number: w.number, days: w.days.length, slots: w.slots.length })),
  };
  window.__constellation = info;
  console.log(`[별자리] ${key}: 별 ${info.stars}개, 흐린 점 ${info.ghosts}개, ${weeks.length}주 (${info.weeks.map((w) => w.days).join('·')}일)`);
}

// 별자리 전체가 화면 안에 들어오도록 카메라 거리 계산
function fitCamera() {
  if (!current) return;
  const box = new THREE.Box2();
  for (const week of current.weeks) for (const p of week.outline) box.expandByPoint(p);
  box.expandByScalar(STAR.size / 2);
  const size = box.getSize(new THREE.Vector2()).multiplyScalar(LAYOUT.fitMargin);
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const dist = Math.max(size.y / 2 / tanHalf, size.x / 2 / (tanHalf * camera.aspect));
  const c = box.getCenter(new THREE.Vector2());
  camera.position.set(c.x, c.y, dist);
  camera.lookAt(c.x, c.y, 0);
  camera.updateProjectionMatrix();
}

function render() {
  renderer.render(scene, camera);
}

// ---------- 애니메이션 ----------
// 움직이는 것이 있을 때만 화면을 갱신해요.
const tweens = new Set();
let frame = 0;

function tween(ms, step) {
  const item = { start: performance.now(), ms, step };
  tweens.add(item);
  if (!frame) frame = requestAnimationFrame(tick);
  return item;
}

function tick(now) {
  frame = 0;
  for (const item of tweens) {
    const k = THREE.MathUtils.clamp((now - item.start) / item.ms, 0, 1);
    item.step(k);
    if (k === 1) tweens.delete(item);
  }
  render();
  if (tweens.size) frame = requestAnimationFrame(tick);
}

const easeOut = (k) => 1 - (1 - k) ** 3;

// ---------- 별 선택 ----------
let selected = null; // { star, ring, grow }

function selectStar(star) {
  if (selected?.star === star) return;
  deselectStar();
  const mat = new THREE.SpriteMaterial({
    map: ringTexture,
    color: SYMBOLS[star.day.symbol].color,
    opacity: 0,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const ring = new THREE.Sprite(mat);
  ring.position.copy(star.sprite.position);
  ring.scale.setScalar(SELECT.ringSize);
  ring.renderOrder = 2;
  current.group.add(ring);

  // 커졌다가(growMs) 원래 크기로 돌아오며 테두리가 켜짐(settleMs)
  const total = SELECT.growMs + SELECT.settleMs;
  const grow = tween(total, (k) => {
    const ms = k * total;
    const up = easeOut(Math.min(ms / SELECT.growMs, 1));
    const back = THREE.MathUtils.smoothstep((ms - SELECT.growMs) / SELECT.settleMs, 0, 1);
    star.sprite.scale.setScalar(STAR.size * (1 + (SELECT.growScale - 1) * up * (1 - back)));
    mat.opacity = SELECT.ringOpacity * back;
  });
  selected = { star, ring, grow };
}

function deselectStar() {
  if (!selected) return;
  const { star, ring, grow } = selected;
  selected = null;
  tweens.delete(grow);
  const fromScale = star.sprite.scale.x, fromOpacity = ring.material.opacity;
  tween(SELECT.fadeMs, (k) => {
    star.sprite.scale.setScalar(THREE.MathUtils.lerp(fromScale, STAR.size, k));
    ring.material.opacity = fromOpacity * (1 - k);
    if (k === 1) {
      ring.removeFromParent();
      ring.material.dispose();
    }
  });
}

// ---------- 정보 카드 ----------
const card = document.getElementById('card');
const cardDate = document.getElementById('card-date');
const cardDot = document.getElementById('card-dot');
const cardSymbol = document.getElementById('card-symbol');
const cardMood = document.getElementById('card-mood');
const cardNote = document.getElementById('card-note');

function showCard({ y, m, d, weekday, symbol, mood, note }) {
  cardDate.textContent = `${y}년 ${m}월 ${d}일 (${WEEKDAYS[weekday]})`;
  cardDot.style.background = SYMBOLS[symbol].color;
  cardSymbol.textContent = SYMBOLS[symbol].label;
  cardMood.textContent = `기분 ${'●'.repeat(mood)}${'○'.repeat(5 - mood)} ${mood}`;
  cardNote.textContent = note || '';
  cardNote.scrollTop = 0;
  card.hidden = false;
  infoEl.style.visibility = 'hidden';
}

function hideCard() {
  card.hidden = true;
  infoEl.style.visibility = '';
}

document.getElementById('card-close').addEventListener('click', () => {
  deselectStar();
  hideCard();
});

// ---------- 화면 크기 ----------
function resize() {
  const w = stage.clientWidth, h = stage.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  if (!current) buildConstellation(monthKeys[monthIndex]);
  fitCamera();
  render();
}
new ResizeObserver(resize).observe(stage);

// ---------- 월 이동 ----------
function showMonth(index) {
  monthIndex = index;
  const key = monthKeys[index];
  const [y, m] = key.split('-').map(Number);
  titleEl.textContent = `${y}년 ${m}월`;
  prevBtn.disabled = index === 0;
  nextBtn.disabled = index === monthKeys.length - 1;
  hideCard();
  buildConstellation(key);
  fitCamera();
  render();
}
prevBtn.addEventListener('click', () => monthIndex > 0 && showMonth(monthIndex - 1));
nextBtn.addEventListener('click', () => monthIndex < monthKeys.length - 1 && showMonth(monthIndex + 1));

// ---------- 별 클릭 ----------
// 화면 좌표에서 가장 가까운 별을 찾아요. 작은 별도 손가락으로 누르기 쉽게 반경을 넉넉히 잡았어요.
const PICK_RADIUS_PX = 26;
let downAt = null;

renderer.domElement.addEventListener('pointerdown', (e) => { downAt = { x: e.clientX, y: e.clientY }; });
renderer.domElement.addEventListener('pointerup', (e) => {
  if (!downAt || Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 8) return;
  downAt = null;
  const rect = renderer.domElement.getBoundingClientRect();
  const v = new THREE.Vector3();
  let best = null, bestDist = PICK_RADIUS_PX;
  for (const p of [...current.stars, ...current.ghosts]) {
    v.copy(p.sprite.position).project(camera);
    const sx = rect.left + ((v.x + 1) / 2) * rect.width;
    const sy = rect.top + ((1 - v.y) / 2) * rect.height;
    const dist = Math.hypot(sx - e.clientX, sy - e.clientY);
    if (dist < bestDist) { best = p; bestDist = dist; }
  }
  if (best && !best.day) return; // 흐린 점: 아무것도 바꾸지 않음
  if (best) {
    selectStar(best);
    showCard(best.day);
  } else {
    deselectStar();
    hideCard();
  }
});

showMonth(0);
