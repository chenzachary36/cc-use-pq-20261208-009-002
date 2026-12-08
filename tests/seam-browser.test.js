import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {compile} from '../lab/publish.js';
import {runSeamContrast} from '../lab/seam-journey.js';
import {makeRoll} from '../mill/pattern.js';

let dir,folder,contrast;
before(async()=>{
  dir = await mkdtemp(path.join(os.tmpdir(),'loom-seam-'));
  folder = path.join(dir,'release');
  await compile(folder);
  contrast = await runSeamContrast(folder,{version:'plain',count:12});
});
after(()=>rm(dir,{recursive:true,force:true}));

test('continuous break is confirmed as one evidence, independent defects stay separate',()=>{
  const {continuous,independent} = contrast;
  assert.equal(continuous.continuous,true);
  assert.equal(continuous.expectedState,'linked');
  assert.equal(continuous.record.links,1);
  assert.equal(continuous.record.checks,0);
  // 两段标记合并为一条证据，计分只认一次。
  assert.equal(continuous.record.marked,2);
  assert.equal(continuous.record.seamMatched,1);
  assert.equal(continuous.record.extra,0);
  assert.match(continuous.verdictText,/连续/);

  assert.equal(independent.continuous,false);
  assert.equal(independent.expectedState,'separate');
  assert.equal(independent.record.checks,1);
  assert.equal(independent.record.links,0);
  assert.equal(independent.record.marked,2);
  assert.equal(independent.record.seamMatched,1);
  assert.match(independent.verdictText,/类型|错位/);
});

test('pending edge marks are distinguishable before confirmation and interior marks still work',()=>{
  // 核对前面板把这条接缝列为待核对，确认后转为 linked/separate。
  assert.ok(contrast.continuous.pendingRows >= 1);
  const roll = makeRoll({version:'plain',count:12});
  // 干净接缝不产生边缘真相，块内瑕疵照常匹配。
  const clean = roll.seams.find(seam=>!seam.leftWitness);
  assert.ok(clean);
  const interior = roll.tiles.find(tile=>tile.witnesses.length);
  assert.ok(interior.witnesses.length >= 1);
});

test('teacher opens both involved tiles from one evidence entry',()=>{
  for (const result of [contrast.continuous,contrast.independent]) {
    assert.equal(result.bothSidesOpened,true);
    assert.deepEqual(result.openedCanvases,result.expectedTiles);
  }
});

test('edge confirmation loads only the two adjacent tiles and never the whole roll',()=>{
  for (const result of [contrast.continuous,contrast.independent]) {
    // 学生查看顺序为右→左，结论仍然正确，且接缝核对只涉及两侧邻块（首屏图块除外）。
    assert.equal(result.onlyAdjacent,true);
    assert.equal(result.noWholeRoll,true);
    assert.ok(result.uniqueTiles.length <= 3);
    // 每块图块最多请求一次（命中缓存后不重复传输），邻块核对本身不产生额外重复请求。
    assert.equal(new Set(result.uniqueTiles).size,result.uniqueTiles.length);
    assert.ok(result.tileRequests <= 3, '实际请求次数受约束: ' + result.tileRequests);
    // 附加传输量仅为少量图块，明显小于整卷。
    const roll = makeRoll({version:'plain',count:12});
    const wholeRoll = roll.tiles.reduce((sum,tile)=>sum + tile.width * tile.height,0);
    assert.ok(result.tileBytes > 0);
    assert.ok(result.tileBytes < wholeRoll / 3,
      '边缘核对传输量不得接近整卷: ' + result.tileBytes + ' / ' + wholeRoll);
    assert.ok(Number.isFinite(result.waitMs) && result.waitMs > 0);
  }
});

test('contrast report is serializable and retains waits, requests and bytes',async()=>{
  const file = path.join(dir,'seam-report.json');
  await import('node:fs/promises').then(fs=>fs.writeFile(file,JSON.stringify(contrast,null,2)));
  const restored = JSON.parse(await readFile(file,'utf8'));
  assert.deepEqual(restored,contrast);
  for (const key of ['waitMs','tileRequests','tileBytes','uniqueTiles']) {
    assert.ok(Object.hasOwn(restored.continuous,key));
    assert.ok(Object.hasOwn(restored.independent,key));
  }
});
