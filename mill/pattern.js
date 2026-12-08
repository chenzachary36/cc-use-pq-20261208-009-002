import {seamList,evaluateSeam,canonicalReferences} from '../workbench/tools/seam.js';

const profiles = {
  plain: {name: '平纹校样', tone: 116, stride: 7, amplitude: 10},
  twill: {name: '斜纹校样', tone: 141, stride: 11, amplitude: 16},
  dense: {name: '高密校样', tone: 158, stride: 5, amplitude: 8},
};
const spots = ['断纱', '污点', '结节'];
export const labels = Object.freeze({break: spots[0], stain: spots[1], knot: spots[2]});
export const versions = Object.keys(profiles);
const EDGE_SCENARIO = Object.freeze({CONTINUOUS: 0, DIFFERENT_KIND: 1, MISALIGNED: 2, CLEAN: 3});

function validCount(value) {
  if (!Number.isInteger(value) || value < 4 || value > 36) {
    throw new RangeError('练习图块数量须为 4–36');
  }
  return value;
}

function dimensions(index, profile) {
  return {
    width: 384 + (index % 3) * 32,
    height: 256 + (profile.amplitude % 3) * 32,
  };
}

function witnesses(index, width, height) {
  if (index % 4 === 0) return [];
  return [{
    kind: Object.keys(labels)[(index - 1) % 3],
    x: Math.floor(width * (0.29 + (index % 3) * 0.16)),
    y: Math.floor(height * (0.35 + (index % 2) * 0.28)),
    radius: 10 + index % 5,
  }];
}

function seamScenario(index) {
  // 每条接缝按位置确定性地落入四类场景之一，同版布卷每次重建完全一致。
  return Object.values(EDGE_SCENARIO)[index % 4];
}

function seamWitnesses(left, right, index) {
  const scenario = seamScenario(index);
  const bandY = Math.floor(Math.min(left.height, right.height) * (0.32 + (index % 3) * 0.19));
  const radius = 9 + index % 4;
  if (scenario === EDGE_SCENARIO.CONTINUOUS) {
    // 同一条断纱从左侧图块右边缘延伸到右侧图块左边缘，纵向位置一致。
    const span = 34 + index % 3 * 8;
    return {
      scenario, continuous: true, kind: 'break',
      leftWitness: {kind: 'break', x: left.width - 1, y: bandY, radius, span},
      rightWitness: {kind: 'break', x: 0, y: bandY, radius, span},
    };
  }
  if (scenario === EDGE_SCENARIO.DIFFERENT_KIND) {
    // 两侧都贴近接缝，但类型不同，天然是两处独立缺陷。
    return {
      scenario, continuous: false,
      leftWitness: {kind: 'break', x: left.width - 1, y: bandY, radius, span: 30 + index % 3 * 6},
      rightWitness: {kind: 'stain', x: 0, y: bandY, radius},
    };
  }
  if (scenario === EDGE_SCENARIO.MISALIGNED) {
    // 同为断纱但纵向错位，接缝处形态接不上，仍为两处独立缺陷。
    const offset = 58 + (index % 2) * 14;
    return {
      scenario, continuous: false,
      leftWitness: {kind: 'break', x: left.width - 1, y: bandY, radius, span: 26 + index % 3 * 6},
      rightWitness: {kind: 'break', x: 0, y: Math.min(right.height - 14, bandY + offset),
        radius, span: 26 + index % 3 * 6},
    };
  }
  // 干净接缝：两侧边缘都不布置跨缝缺陷（块内瑕疵仍按原规则生成在中部）。
  return {scenario, continuous: false, leftWitness: null, rightWitness: null};
}

export function makeRoll({version = 'plain', count = 8} = {}) {
  const profile = Object.hasOwn(profiles, version) ? profiles[version] : undefined;
  if (!profile) throw new Error('未知练习图版');
  validCount(count);
  const tiles = Array.from({length: count}, (_, index) => {
    const {width, height} = dimensions(index, profile);
    return {
      id: 'swatch-' + String(index + 1).padStart(2, '0'),
      index,
      width,
      height,
      witnesses: witnesses(index, width, height),
    };
  });
  const seams = seamList(tiles).map((seam, index) => ({
    ...seam,
    ...seamWitnesses(tiles[index], tiles[index + 1], index),
  }));
  return {id: version + '-' + count, title: profile.name, version, profile, tiles, seams};
}

export function overview(roll) {
  return {
    id: roll.id,
    title: roll.title,
    tiles: roll.tiles.map(({id, width, height}) => ({id, width, height})),
    // 仅公开可核对的邻接关系，不暴露任何缺陷位置或场景答案。
    seams: roll.seams.map(({id, left, right}) => ({id, left, right})),
  };
}

function weave(x, y, tile, profile) {
  const grain = (x * 13 + y * 7 + tile.index * 11) % 13 - 6;
  const warp = (x + (profile.stride === 11 ? y : 0)) % profile.stride;
  const crossing = (y % 4 < 2 ? 1 : -1) * (warp < 3 ? profile.amplitude : -profile.amplitude);
  return profile.tone + crossing + grain + (y % 3);
}

function defectPixel(value, dx, dy, witness) {
  if (witness.kind === 'break' && Math.abs(dx) <= 3 && Math.abs(dy) <= witness.radius * 3) {
    return 32 + Math.abs(dx);
  }
  const circle = dx * dx + dy * dy;
  if (witness.kind === 'stain' && circle <= witness.radius ** 2) return value - 75;
  if (witness.kind === 'knot' && circle <= witness.radius ** 2) return 236 - Math.abs(dy);
  return value;
}

function seamEdge(roll, tile) {
  const found = [];
  for (const seam of roll.seams) {
    if (seam.left === tile.id && seam.leftWitness) found.push(seam.leftWitness);
    if (seam.right === tile.id && seam.rightWitness) found.push(seam.rightWitness);
  }
  return found;
}

function paintSeamEdge(pixels, tile, witness) {
  for (let y = 0; y < tile.height; y++) {
    for (let x = 0; x < tile.width; x++) {
      const dx = x - witness.x;
      const dy = y - witness.y;
      let value = null;
      if (witness.kind === 'break') {
        const half = Math.floor((witness.span ?? witness.radius * 3) / 2);
        if (Math.abs(dx) <= 3 && Math.abs(dy) <= half) value = 32 + Math.abs(dx);
      } else {
        const circle = dx * dx + dy * dy;
        if (witness.kind === 'stain' && circle <= witness.radius ** 2) {
          value = Math.max(0, pixels[y * tile.width + x] - 75);
        }
        if (witness.kind === 'knot' && circle <= witness.radius ** 2) {
          value = 236 - Math.abs(dy);
        }
      }
      if (value !== null) pixels[y * tile.width + x] = value;
    }
  }
}

export function renderTile(roll, id) {
  const tile = roll.tiles.find(tile => tile.id === id);
  if (!tile) throw new Error('找不到图块');
  const pixels = new Uint8Array(tile.width * tile.height);
  for (let y = 0; y < tile.height; y++) {
    for (let x = 0; x < tile.width; x++) {
      let value = weave(x, y, tile, roll.profile);
      for (const witness of tile.witnesses) {
        value = defectPixel(value, x - witness.x, y - witness.y, witness);
      }
      pixels[y * tile.width + x] = Math.max(0, Math.min(255, value));
    }
  }
  for (const witness of seamEdge(roll, tile)) paintSeamEdge(pixels, tile, witness);
  return pixels;
}

export function canonicalMarks(roll, input) {
  if (!Array.isArray(input) || input.length > 120) throw new RangeError('标记数量无效');
  const tiles = new Map(roll.tiles.map(tile => [tile.id, tile]));
  const keys = new Set();
  return input.map(mark => {
    if (!mark || typeof mark !== 'object') throw new Error('无效标记');
    const tile = tiles.get(mark.tile);
    if (!tile || !Object.hasOwn(labels, mark.kind) ||
        !Number.isInteger(mark.x) || mark.x < 0 || mark.x >= tile.width ||
        !Number.isInteger(mark.y) || mark.y < 0 || mark.y >= tile.height) {
      throw new Error('标记超出图块范围或分类无效');
    }
    const identity = [mark.tile, mark.kind, mark.x, mark.y].join(':');
    if (keys.has(identity)) throw new Error('重复标记');
    keys.add(identity);
    return {tile: tile.id, kind: mark.kind, x: mark.x, y: mark.y};
  });
}

function interiorEvidence(roll, marks) {
  const remaining = new Map();
  let witnessCount = 0;
  for (const tile of roll.tiles) {
    remaining.set(tile.id, [...tile.witnesses]);
    witnessCount += tile.witnesses.length;
  }
  let matched = 0;
  const matchedMarks = new Set();
  marks.forEach((mark, index) => {
    const candidates = remaining.get(mark.tile) ?? [];
    const found = candidates.findIndex(witness =>
      mark.kind === witness.kind &&
      (mark.x - witness.x) ** 2 + (mark.y - witness.y) ** 2 <= (witness.radius + 5) ** 2);
    if (found !== -1) {
      candidates.splice(found, 1);
      matched++;
      matchedMarks.add(index);
    }
  });
  return {witnessCount, matched, matchedMarks};
}

function nearWitness(mark, witness) {
  return mark.kind === witness.kind &&
    (mark.x - witness.x) ** 2 + (mark.y - witness.y) ** 2 <= (witness.radius + 6) ** 2;
}

function edgeTruthUnits(roll) {
  const units = [];
  for (const seam of roll.seams) {
    if (!seam.leftWitness || !seam.rightWitness) continue;
    units.push({
      seam: seam.id, continuous: seam.continuous,
      kindLeft: seam.leftWitness.kind, kindRight: seam.rightWitness.kind,
      left: seam.leftWitness, right: seam.rightWitness,
    });
  }
  return units;
}

// 服务端依据真实像素复核每条接缝证据，结论与学生提交顺序无关。
export async function verifySeamReferences(roll, marks, refs, render) {
  const raw = refs ?? {};
  const {links, checks} = canonicalReferences(roll, marks, raw.links ?? [], raw.checks ?? []);
  const byId = new Map(roll.seams.map(seam => [seam.id, seam]));
  const pixelCache = new Map();
  async function pixels(tileId) {
    if (!pixelCache.has(tileId)) pixelCache.set(tileId, render(roll, tileId));
    return pixelCache.get(tileId);
  }
  const linkedSeams = new Set(links.map(pair => pair.seam));
  for (const pair of [...links, ...checks]) {
    const seam = byId.get(pair.seam);
    const [leftPixels, rightPixels] = await Promise.all([
      pixels(seam.left), pixels(seam.right),
    ]);
    const verdict = evaluateSeam(leftPixels, rightPixels, roll.tiles, seam,
      [marks[pair.a.index], marks[pair.b.index]]);
    if (verdict.continuous !== linkedSeams.has(pair.seam)) {
      throw new Error('接缝证据与像素形态不符：' + pair.seam + '（' + verdict.reason + '）');
    }
  }
  return {
    links: links.map(({a, b, seam}) => ({a: marks[a.index], b: marks[b.index], seam})),
    checks: checks.map(({a, b, seam}) => ({a: marks[a.index], b: marks[b.index], seam})),
  };
}

export function summarizeEvidence(roll, marks, refs) {
  const interior = interiorEvidence(roll, marks);
  const {links, checks} = canonicalReferences(roll, marks,
    refs?.links ?? [], refs?.checks ?? []);
  const consumed = new Set();
  let seamTruth = 0;
  let seamMatched = 0;
  const seamDetail = [];
  for (const unit of edgeTruthUnits(roll)) {
    seamTruth++;
    const link = links.find(pair => pair.seam === unit.seam);
    const check = checks.find(pair => pair.seam === unit.seam);
    let matched = false;
    if (unit.continuous && link) {
      const a = marks[link.a.index];
      const b = marks[link.b.index];
      matched = nearWitness(a, unit.left) && nearWitness(b, unit.right);
      if (matched) {
        consumed.add(link.a.index);
        consumed.add(link.b.index);
      }
    } else if (!unit.continuous && check) {
      const a = marks[check.a.index];
      const b = marks[check.b.index];
      matched = nearWitness(a, unit.left) && nearWitness(b, unit.right);
      if (matched) {
        consumed.add(check.a.index);
        consumed.add(check.b.index);
      }
    }
    if (matched) seamMatched++;
    seamDetail.push({seam: unit.seam, continuous: unit.continuous, matched});
  }
  const truthCount = interior.witnessCount + seamTruth;
  const matched = interior.matched + seamMatched;
  // 连续证据两侧标记只算一处；其余未匹配标记逐点计为多标。
  const extra = marks.length - interior.matched -
    marks.filter((_, index) => consumed.has(index)).length;
  return {
    marked: marks.length,
    matched,
    extra: Math.max(0, extra),
    missed: truthCount - matched,
    seams: {truth: seamTruth, matched: seamMatched, detail: seamDetail},
  };
}
