import {test} from 'node:test';
import assert from 'node:assert/strict';
import {makeRoll,renderTile,summarizeEvidence,verifySeamReferences,overview} from '../mill/pattern.js';
import {
  seamList,edgeFeature,evaluateSeam,candidatePair,canonicalReferences,
  markStatuses,evidenceGroups,SeamDesk,CONTINUITY_REASONS,
} from '../workbench/tools/seam.js';

const roll = makeRoll({version:'plain',count:12});
const continuous = roll.seams.find(seam=>seam.continuous);
const differentKind = roll.seams.find(seam=>!seam.continuous &&
  seam.leftWitness.kind !== seam.rightWitness.kind);
const misaligned = roll.seams.find(seam=>!seam.continuous &&
  seam.leftWitness.kind === seam.rightWitness.kind);
const clean = roll.seams.find(seam=>!seam.leftWitness);

function edgeMarks(seam) {
  return [
    {tile:seam.left,kind:seam.leftWitness.kind,x:seam.leftWitness.x,y:seam.leftWitness.y},
    {tile:seam.right,kind:seam.rightWitness.kind,x:seam.rightWitness.x,y:seam.rightWitness.y},
  ];
}

function verdictFor(seam) {
  const leftTile = roll.tiles.find(tile=>tile.id===seam.left);
  const rightTile = roll.tiles.find(tile=>tile.id===seam.right);
  const leftPixels = renderTile(roll,seam.left);
  const rightPixels = renderTile(roll,seam.right);
  const left = edgeFeature(leftPixels,leftTile.width,leftTile.height,'left');
  const right = edgeFeature(rightPixels,rightTile.width,rightTile.height,'right');
  return evaluateSeam(leftPixels,rightPixels,roll.tiles,seam,
    [{kind:left.kind},{kind:right.kind}]);
}

test('synthetic roll publishes checkable adjacency without leaking answers',()=>{
  const publicInfo = overview(roll);
  assert.deepEqual(publicInfo.seams,seamList(roll.tiles));
  assert.ok(publicInfo.seams.every(seam=>
    !Object.hasOwn(seam,'continuous') && !Object.hasOwn(seam,'leftWitness')));
  assert.ok(!JSON.stringify(publicInfo).includes('Witness'));
  assert.ok(roll.seams.some(seam=>seam.continuous));
  assert.ok(roll.seams.some(seam=>!seam.continuous && seam.leftWitness));
  assert.ok(roll.seams.some(seam=>!seam.leftWitness));
  assert.equal(continuous.leftWitness.y,continuous.rightWitness.y);
  assert.notEqual(misaligned.leftWitness.y,misaligned.rightWitness.y);
  assert.ok(Math.abs(misaligned.leftWitness.y-misaligned.rightWitness.y) > 10);
});

test('pixel verdict separates a continuous break from adjacent independent defects',()=>{
  assert.equal(verdictFor(continuous).continuous,true);
  assert.match(verdictFor(continuous).reason,/连续/);
  assert.equal(verdictFor(differentKind).continuous,false);
  assert.equal(verdictFor(differentKind).reason,CONTINUITY_REASONS.kind);
  assert.equal(verdictFor(misaligned).continuous,false);
  assert.equal(verdictFor(misaligned).reason,CONTINUITY_REASONS.offset);
});

test('continuity verdict does not depend on which side is inspected first',()=>{
  const forward = verdictFor(continuous);
  // 同一条接缝无论先读哪一侧，几何关系不变，结论一致。
  const reversedRead = evaluateSeam(
    renderTile(roll,continuous.left),
    renderTile(roll,continuous.right),
    roll.tiles, continuous, [{kind:'break'},{kind:'break'}]);
  assert.equal(reversedRead.continuous,forward.continuous);
  assert.equal(reversedRead.reason,forward.reason);
});

test('reference order is normalized so submission direction cannot change the record',async()=>{
  const marks = edgeMarks(continuous);
  const refsA = {links:[{a:marks[0],b:marks[1],seam:continuous.id}],checks:[]};
  const refsB = {links:[{a:marks[1],b:marks[0],seam:continuous.id}],checks:[]};
  const [one,two] = await Promise.all([
    verifySeamReferences(roll,marks,refsA,renderTile),
    verifySeamReferences(roll,[...marks].reverse(),refsB,renderTile),
  ]);
  assert.deepEqual(one,two);
  assert.equal(one.links[0].a.tile,continuous.left);
  assert.equal(one.links[0].b.tile,continuous.right);
});

test('a confirmed continuous defect scores once while independent pairs stay separate',async()=>{
  const cMarks = edgeMarks(continuous);
  const iMarks = edgeMarks(misaligned);
  const marks = [...cMarks,...iMarks];
  const refs = {
    links:[{a:cMarks[0],b:cMarks[1],seam:continuous.id}],
    checks:[{a:iMarks[0],b:iMarks[1],seam:misaligned.id}],
  };
  const verified = await verifySeamReferences(roll,marks,refs,renderTile);
  const summary = summarizeEvidence(roll,marks,verified);
  const continuousDetail = summary.seams.detail.find(item=>item.seam===continuous.id);
  const separateDetail = summary.seams.detail.find(item=>item.seam===misaligned.id);
  assert.equal(continuousDetail.matched,true);
  assert.equal(separateDetail.matched,true);
  // 连续两段合并为一条证据：四个标记只产生两条已匹配事实，且连续处只计一次。
  assert.equal(summary.seams.matched,2);
});

test('server rejects references that contradict the rendered pixels',async()=>{
  const marks = edgeMarks(differentKind);
  await assert.rejects(
    verifySeamReferences(roll,marks,
      {links:[{a:marks[0],b:marks[1],seam:differentKind.id}],checks:[]},renderTile),
    /形态不符/);
  const far = [{tile:differentKind.left,kind:'break',x:120,y:40},
    {tile:differentKind.right,kind:'break',x:120,y:40}];
  await assert.rejects(
    verifySeamReferences(roll,far,
      {links:[{a:far[0],b:far[1],seam:differentKind.id}],checks:[]},renderTile),
    /边缘/);
});

test('canonical references require adjacency, real marks and bounded structure',()=>{
  const marks = edgeMarks(continuous);
  // 两个标记都真实存在，但其图块并不相邻，无法构成接缝证据。
  const farWitness = roll.seams.find(seam=>seam.leftWitness &&
    seam.left!==continuous.left && seam.right!==continuous.right &&
    seam.left!==continuous.right && seam.right!==continuous.left);
  const farMark = {tile:farWitness.left,kind:farWitness.leftWitness.kind,
    x:farWitness.leftWitness.x,y:farWitness.leftWitness.y};
  const withFar = [...marks,farMark];
  assert.throws(()=>canonicalReferences(roll,withFar,
    [{a:marks[0],b:farMark,seam:continuous.id}],[]),/相邻/);
  assert.throws(()=>canonicalReferences(roll,marks,
    [{a:marks[0],b:{...marks[1],x:1},seam:continuous.id}],[]),/本提交/);
  assert.throws(()=>canonicalReferences(roll,marks,null,[]),/数量无效/);
  const valid = canonicalReferences(roll,marks,
    [{a:marks[1],b:marks[0],seam:continuous.id}],[]);
  // 无论提交方向如何，规范化后左块固定在前。
  assert.equal(valid.links[0].a.tile,continuous.left);
  assert.equal(valid.links[0].b.tile,continuous.right);
  // 同一标记不能重复参与核对。
  assert.throws(()=>canonicalReferences(roll,marks,
    [{a:marks[0],b:marks[1],seam:continuous.id},
      {a:marks[0],b:marks[1],seam:continuous.id}],[]),/重复/);
});

test('mark status distinguishes pending edge work from confirmed and interior marks',()=>{
  const cMarks = edgeMarks(continuous);
  const interiorTile = roll.tiles.find(tile=>tile.witnesses.length);
  const inside = {tile:interiorTile.id,kind:interiorTile.witnesses[0].kind,
    x:interiorTile.witnesses[0].x,y:interiorTile.witnesses[0].y};
  const marks = [inside,...cMarks];
  assert.deepEqual(markStatuses(roll,marks,[],[]),['interior','pending','pending']);
  const linked = canonicalReferences(roll,marks,
    [{a:cMarks[0],b:cMarks[1],seam:continuous.id}],[]).links;
  assert.deepEqual(markStatuses(roll,marks,linked,[]),['interior','linked','linked']);
});

test('evidence groups open both sides of a linked defect as one entry',()=>{
  const cMarks = edgeMarks(continuous);
  const iMarks = edgeMarks(differentKind);
  const marks = [...cMarks,...iMarks];
  const links = canonicalReferences(roll,marks,
    [{a:cMarks[0],b:cMarks[1],seam:continuous.id}],[]).links;
  const checks = canonicalReferences(roll,marks,[],
    [{a:iMarks[0],b:iMarks[1],seam:differentKind.id}]).checks;
  const groups = evidenceGroups(roll,marks,links,checks);
  const linkedGroup = groups.find(group=>group.kind==='linked');
  assert.equal(linkedGroup.marks.length,2);
  assert.deepEqual(linkedGroup.marks.map(mark=>mark.tile),[continuous.left,continuous.right]);
  assert.equal(groups.find(group=>group.kind==='separate').marks.length,2);
});

test('seam desk only loads the two adjacent tiles per verification and caches repeats',async()=>{
  const cMarks = edgeMarks(continuous);
  const loaded = [];
  const cache = new Map();
  const pixelsFor = async tileId => {
    if (!cache.has(tileId)) {
      loaded.push(tileId);
      cache.set(tileId,renderTile(roll,tileId));
    }
    return cache.get(tileId);
  };
  const desk = new SeamDesk(roll,pixelsFor);
  const verdict = await desk.verify(continuous,cMarks);
  assert.equal(verdict.continuous,true);
  // 一次边缘核对只读取接缝两侧两个图块，绝不会加载整卷。
  assert.deepEqual([...new Set(loaded)].sort(),[continuous.left,continuous.right].sort());
  assert.equal(new Set(loaded).size,2);
  const tilesTouched = loaded.length;
  // 重复核对同一接缝命中缓存，不产生新的图块读取。
  await desk.verify(continuous,cMarks);
  assert.equal(loaded.length,tilesTouched);
  const refs = desk.references();
  assert.equal(refs.links.length,1);
  assert.equal(refs.checks.length,0);
});

test('seam desk flips an independent pair to checks and survives mark removal',async()=>{
  const marks = edgeMarks(differentKind);
  const pixelsFor = async tileId => renderTile(roll,tileId);
  const desk = new SeamDesk(roll,pixelsFor);
  const verdict = await desk.verify(differentKind,marks);
  assert.equal(verdict.continuous,false);
  assert.equal(desk.references().checks.length,1);
  assert.equal(desk.references().links.length,0);
  // 撤销其中一个标记后，悬空引用被清理，状态回到待核对。
  desk.sync([marks[0]]);
  assert.equal(desk.references().checks.length,0);
  assert.deepEqual(markStatuses(roll,[marks[0]],[],[]),['pending']);
});

test('candidate pair picks the nearest edge marks on both sides and ignores interior ones',()=>{
  const marks = edgeMarks(continuous);
  const pair = candidatePair(roll,continuous,marks);
  assert.ok(pair);
  assert.equal(pair.seam,continuous.id);
  assert.equal(candidatePair(roll,continuous,[marks[0]]),null);
  assert.equal(candidatePair(roll,clean,edgeMarks(misaligned)),null);
});
