// 接缝核对的纯逻辑：几何邻接、边缘特征、连续性判定与证据分组。
// 只依赖图块尺寸与已渲染像素，不读取任何答案数据，因此学生端与服务端可共用同一实现。

export const EDGE_NEAR = 16;          // 距接缝多少像素以内算边缘标记
const EDGE_STRIP = 10;                // 读取边缘多少列像素做形态判定
const DARK_DELTA = 45;                // 低于局部均值多少算暗（断纱/污点）
const BRIGHT_DELTA = 45;              // 高于局部均值多少算亮（结节）
const BREAK_COLUMN_RATIO = 0.1;       // 单列暗像素达到该比例即视为竖向断纱
const BREAK_MIN_CELLS = 14;           // 断纱单列至少要有这么多暗像素
const ALIGN_TOLERANCE = 10;           // 两侧断纱中心允许的错位
export const CONTINUITY_REASONS = Object.freeze({
  none: '两侧未同时发现边缘特征',
  kind: '两侧缺陷类型不同，属于独立瑕疵',
  offset: '两侧断纱错位，形态不连续，属于独立瑕疵',
  aligned: '两侧断纱在接缝处连续，属于同一处瑕疵',
});

export function seamList(tiles) {
  return tiles.slice(0, -1).map((tile, index) => ({
    id: 'seam-' + String(index + 1).padStart(2, '0'),
    left: tiles[index].id,
    right: tiles[index + 1].id,
  }));
}

function shapeMap(tiles) {
  return new Map(tiles.map(tile => [tile.id, tile]));
}

// 标记所在的接缝侧：left 表示该图块位于接缝左侧（取右边缘），right 表示位于右侧（取左边缘）。
export function edgeSide(seams, tileId) {
  if (seams.some(seam => seam.left === tileId)) return 'left';
  if (seams.some(seam => seam.right === tileId)) return 'right';
  return null;
}

export function edgeDistance(mark, tiles, seam = null) {
  const tile = shapeMap(tiles).get(mark.tile);
  if (!tile) return Infinity;
  if (seam) {
    if (seam.left === tile.id) return tile.width - 1 - mark.x;
    if (seam.right === tile.id) return mark.x;
    return Infinity;
  }
  const side = edgeSide(seamList(tiles), tile.id);
  if (side === 'left') return tile.width - 1 - mark.x;
  if (side === 'right') return mark.x;
  return Infinity;
}

export function isEdgeMark(mark, tiles, seam = null) {
  return edgeDistance(mark, tiles, seam) <= EDGE_NEAR;
}

// 在一条边缘的窄条内识别缺陷形态：竖向暗列为断纱，暗团为污点，亮团为结节。
export function edgeFeature(pixels, width, height, side) {
  const mean = pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
  const columns = [];
  for (let offset = 0; offset < EDGE_STRIP; offset++) {
    const x = side === 'left' ? width - 1 - offset : offset;
    let dark = 0;
    let bright = 0;
    const darkRows = [];
    for (let y = 0; y < height; y++) {
      const value = pixels[y * width + x];
      if (value <= mean - DARK_DELTA) {
        dark++;
        darkRows.push(y);
      }
      if (value >= mean + BRIGHT_DELTA) bright++;
    }
    columns.push({x, dark, bright, darkRows});
  }
  const strongest = columns.reduce((best, column) =>
    column.dark > best.dark ? column : best, columns[0]);
  if (strongest.dark >= BREAK_MIN_CELLS && strongest.dark >= height * BREAK_COLUMN_RATIO) {
    const center = strongest.darkRows.reduce((sum, y) => sum + y, 0) / strongest.darkRows.length;
    return {
      kind: 'break',
      y: Math.round(center),
      span: strongest.darkRows.at(-1) - strongest.darkRows[0] + 1,
      reachesEdge: true,
    };
  }
  let darkCells = 0;
  let brightCells = 0;
  let sumY = 0;
  let sumWeight = 0;
  for (let y = 0; y < height; y++) {
    for (const column of columns) {
      const value = pixels[y * width + column.x];
      if (value <= mean - DARK_DELTA) {
        darkCells++;
        sumY += y;
        sumWeight++;
      }
      if (value >= mean + BRIGHT_DELTA) brightCells++;
    }
  }
  if (darkCells >= 9) {
    return {kind: 'stain', y: Math.round(sumY / sumWeight), reachesEdge: darkCells >= 4};
  }
  if (brightCells >= 9) {
    return {kind: 'knot', y: Math.round(sumY / Math.max(1, sumWeight)), reachesEdge: brightCells >= 4};
  }
  return null;
}

// 依据两侧实际像素判定接缝处的两处标记是否属于同一条连续缺陷。结论与查看顺序无关。
export function evaluateSeam(leftPixels, rightPixels, tiles, seam, mark) {
  const leftTile = shapeMap(tiles).get(seam.left);
  const rightTile = shapeMap(tiles).get(seam.right);
  const left = edgeFeature(leftPixels, leftTile.width, leftTile.height, 'left');
  const right = edgeFeature(rightPixels, rightTile.width, rightTile.height, 'right');
  if (!left || !right) {
    return {continuous: false, reason: CONTINUITY_REASONS.none, left, right};
  }
  if (left.kind !== right.kind || mark.some(item => item.kind !== left.kind)) {
    return {continuous: false, reason: CONTINUITY_REASONS.kind, left, right};
  }
  const offset = Math.abs(left.y - right.y);
  if (left.kind === 'break' && offset <= ALIGN_TOLERANCE &&
      left.reachesEdge && right.reachesEdge) {
    return {continuous: true, reason: CONTINUITY_REASONS.aligned, left, right, offset};
  }
  return {continuous: false, reason: CONTINUITY_REASONS.offset, left, right, offset};
}

function pairKey(pair) {
  return [pair.a.tile, pair.a.x, pair.a.y, pair.b.tile, pair.b.x, pair.b.y].join(':');
}

function sortPairs(pairs) {
  return [...pairs].sort((a, b) => pairKey(a).localeCompare(pairKey(b)));
}

// 服务端/学生端共用的引用校验：只校验几何与结构，连续性由 evaluateSeam 另行核对。
export function canonicalReferences(roll, marks, links = [], checks = []) {
  const seams = roll.seams ?? [];
  const byTile = new Map();
  marks.forEach((mark, index) => {
    if (!byTile.has(mark.tile)) byTile.set(mark.tile, []);
    byTile.get(mark.tile).push({...mark, index});
  });
  const used = new Set();
  function resolve(ref) {
    if (!ref || typeof ref !== 'object') throw new Error('接缝证据无效');
    const candidates = byTile.get(ref.tile) ?? [];
    const found = candidates.find(item => item.kind === ref.kind &&
      item.x === ref.x && item.y === ref.y);
    if (!found) throw new Error('接缝证据必须引用本提交中的标记');
    if (used.has(found.index)) throw new Error('同一标记不能重复参与接缝核对');
    used.add(found.index);
    return found;
  }
  function normalize(list, label) {
    if (!Array.isArray(list) || list.length > 60) throw new Error(label + '数量无效');
    return sortPairs(list.map(entry => {
      if (!entry || !entry.a || !entry.b) throw new Error(label + '结构无效');
      const a = resolve(entry.a);
      const b = resolve(entry.b);
      const seam = seams.find(item =>
        (item.left === a.tile && item.right === b.tile) ||
        (item.left === b.tile && item.right === a.tile));
      if (!seam) throw new Error('接缝证据只能引用相邻图块');
      if (!isEdgeMark(a, roll.tiles, seam) || !isEdgeMark(b, roll.tiles, seam)) {
        throw new Error('接缝证据必须位于接缝边缘');
      }
      const ordered = seam.left === a.tile ? [a, b] : [b, a];
      return {a: ordered[0], b: ordered[1], seam: seam.id};
    }));
  }
  return {links: normalize(links, '连续证据'), checks: normalize(checks, '独立核对')};
}

// 每个标记的核对状态：linked 已确认连续 / separate 已确认独立 / pending 待核对 / interior 块内。
export function markStatuses(roll, marks, links, checks) {
  const linked = new Set();
  const separate = new Set();
  for (const pair of links) {
    linked.add(pair.a.index);
    linked.add(pair.b.index);
  }
  for (const pair of checks) {
    separate.add(pair.a.index);
    separate.add(pair.b.index);
  }
  const seams = roll.seams ?? [];
  return marks.map((mark, index) => {
    if (linked.has(index)) return 'linked';
    if (separate.has(index)) return 'separate';
    // 以该标记真正贴近的那条接缝为准（中图块同时有左右两条接缝）。
    const nearest = seams.some(seam => isEdgeMark(mark, roll.tiles, seam));
    return nearest ? 'pending' : 'interior';
  });
}

// 教师页面使用的证据分组：连续两段合并为一条，独立与块内各自单列。
export function evidenceGroups(roll, marks, links, checks) {
  const statuses = markStatuses(roll, marks, links, checks);
  const consumed = new Set();
  const groups = [];
  for (const pair of links) {
    consumed.add(pair.a.index);
    consumed.add(pair.b.index);
    groups.push({
      kind: 'linked',
      seam: pair.seam,
      label: '连续证据 · ' + pair.seam + ' · ' + pair.a.kind,
      marks: [marks[pair.a.index], marks[pair.b.index]],
    });
  }
  for (const pair of checks) {
    consumed.add(pair.a.index);
    consumed.add(pair.b.index);
    groups.push({
      kind: 'separate',
      seam: pair.seam,
      label: '独立核对 · ' + pair.seam + ' · ' + pair.a.kind + ' / ' + pair.b.kind,
      marks: [marks[pair.a.index], marks[pair.b.index]],
    });
  }
  marks.forEach((mark, index) => {
    if (consumed.has(index)) return;
    groups.push({
      kind: statuses[index],
      label: (statuses[index] === 'pending' ? '待核对 · ' : '块内瑕疵 · ') +
        mark.tile + ' · ' + mark.kind + ' · ' + mark.x + ',' + mark.y,
      marks: [mark],
    });
  });
  return groups;
}

// 学生端在接缝两侧各取最贴近边缘的同类标记，组成待核对候选。
export function candidatePair(roll, seam, marks) {
  function nearest(tileId, side) {
    let best = null;
    for (const mark of marks) {
      if (mark.tile !== tileId) continue;
      const distance = side === 'left'
        ? roll.tiles.find(tile => tile.id === tileId).width - 1 - mark.x
        : mark.x;
      if (distance > EDGE_NEAR) continue;
      if (!best || distance < best.distance) best = {mark, distance};
    }
    return best?.mark ?? null;
  }
  const a = nearest(seam.left, 'left');
  const b = nearest(seam.right, 'right');
  if (!a || !b) return null;
  return {a, b, seam: seam.id};
}

// 学生端的接缝工作台：维护已确认的连续/独立引用，结论只由像素判定，不依赖查看顺序。
export class SeamDesk {
  constructor(roll, pixelsFor) {
    this.roll = roll;
    this.pixelsFor = pixelsFor;   // async (tileId) => Uint8Array，由调用方负责缓存
    this.links = [];
    this.checks = [];
  }

  sync(marks) {
    this._marks = marks;
    const alive = mark => marks.some(item =>
      item.tile === mark.tile && item.kind === mark.kind &&
      item.x === mark.x && item.y === mark.y);
    const keep = pair => alive(pair.a) && alive(pair.b);
    // 标记增删会改变下标，每次同步都按身份重新定位，避免悬空或错位索引。
    this.links = this.links.filter(keep).map(pair =>
      ({...pair,a:this.locate(pair.a),b:this.locate(pair.b)}));
    this.checks = this.checks.filter(keep).map(pair =>
      ({...pair,a:this.locate(pair.a),b:this.locate(pair.b)}));
  }

  locate(mark) {
    const index = this._marks.findIndex(item =>
      item.tile === mark.tile && item.kind === mark.kind &&
      item.x === mark.x && item.y === mark.y);
    return {...mark, index};
  }

  async verify(seam, marks) {
    this.sync(marks);
    const candidate = candidatePair(this.roll, seam, marks);
    if (!candidate) throw new Error('需要接缝两侧都完成边缘标记');
    const [leftPixels, rightPixels] = await Promise.all([
      this.pixelsFor(seam.left),
      this.pixelsFor(seam.right),
    ]);
    const verdict = evaluateSeam(leftPixels, rightPixels, this.roll.tiles, seam,
      [candidate.a, candidate.b]);
    const a = this.locate(candidate.a);
    const b = this.locate(candidate.b);
    const pair = {a, b, seam: seam.id};
    if (verdict.continuous) {
      this.links = this.links.filter(item => item.seam !== seam.id);
      this.checks = this.checks.filter(item => item.seam !== seam.id);
      this.links.push(pair);
    } else {
      this.checks = this.checks.filter(item => item.seam !== seam.id);
      this.links = this.links.filter(item => item.seam !== seam.id);
      this.checks.push(pair);
    }
    this.links = sortPairs(this.links);
    this.checks = sortPairs(this.checks);
    return verdict;
  }

  undo() {
    if (this.checks.length) return this.checks.pop().seam;
    if (this.links.length) return this.links.pop().seam;
    return null;
  }

  references() {
    return {
      links: this.links.map(({a, b, seam}) => ({
        a: {tile: a.tile, kind: a.kind, x: a.x, y: a.y},
        b: {tile: b.tile, kind: b.kind, x: b.x, y: b.y}, seam,
      })),
      checks: this.checks.map(({a, b, seam}) => ({
        a: {tile: a.tile, kind: a.kind, x: a.x, y: a.y},
        b: {tile: b.tile, kind: b.kind, x: b.x, y: b.y}, seam,
      })),
    };
  }
}
