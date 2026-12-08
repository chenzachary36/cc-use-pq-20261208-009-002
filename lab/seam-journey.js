import {startMill} from '../mill/server.js';
import {launch} from './journey.js';

// 在真实浏览器中对照“连续缺陷”与“邻近独立缺陷”两种布面，
// 走完分析后确认 → 提交 → 教师复核，并保留请求次数、传输量与等待时间。
async function markEdge(page,seam,side) {
  const tileId = seam[side];
  const witness = seam[side + 'Witness'];
  await page.locator('[data-tile="' + tileId + '"]').click();
  await page.waitForFunction(id => document.querySelector('#swatch').dataset.tile === id,tileId);
  await page.locator('#classify').selectOption(witness.kind);
  const position = await page.locator('#swatch').evaluate((canvas,w) => {
    const box = canvas.getBoundingClientRect();
    return {x:(w.x + .5) / canvas.width * box.width,y:(w.y + .5) / canvas.height * box.height};
  },witness);
  await page.locator('#swatch').click({position});
}

export async function runSeamJourney(browser,folder,options = {}) {
  const workload = {version:options.version ?? 'plain',count:options.count ?? 8,
    latency:0,throughput:20000,cpu:1,width:1200,height:950,tileDelay:0};
  const source = await startMill(folder,workload);
  let context;
  try {
    context = await browser.newContext({viewport:{width:workload.width,height:workload.height},
      serviceWorkers:'block'});
    await context.route('**/*',route => new URL(route.request().url()).origin === source.url ?
      route.continue() : route.abort());
    const errors = [];
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror',error => errors.push(error.message));
    page.on('requestfailed',request => errors.push(request.url() + ' ' + request.failure()?.errorText));
    const tileRequests = [];
    page.on('response',async response => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/tiles/')) {
        tileRequests.push({tile:url.pathname.split('/').pop(),status:response.status(),
          bytes:Number(response.headers()['content-length'] ?? 0)});
      }
    });
    await page.goto(source.url,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.body.dataset.ready === 'true');

    const roll = source.roll;
    const pick = predicate => roll.seams.find(seam => seam.leftWitness && predicate(seam));
    const target = options.kind === 'continuous'
      ? pick(seam => seam.continuous)
      : pick(seam => !seam.continuous);
    if (!target) throw new Error('练习图版缺少所需接缝场景');

    // 故意先看右侧再看左侧，验证结论不依赖查看顺序。
    const began = await page.evaluate(() => performance.now());
    performance.mark('seam-journey-begin');
    await markEdge(page,target,'right');
    await markEdge(page,target,'left');
    await page.locator('#seam-open').click();
    await page.waitForSelector('#seam-list');
    const pendingRows = await page.locator('.seam-row[data-seam-state="pending"]').count();
    await page.locator('[data-seam-verify="' + target.id + '"]').click();
    const expectedState = target.continuous ? 'linked' : 'separate';
    await page.waitForFunction(([id,state]) => {
      const row = document.querySelector('[data-seam-verify="' + id + '"]')?.closest('.seam-row');
      return row?.dataset.seamState === state;
    },[target.id,expectedState]);
    const verdictText = await page.locator('#seam-status').textContent();
    await page.evaluate(() => performance.mark('seam-journey-end'));
    const ended = await page.evaluate(() => performance.now());

    await page.locator('#submit').click();
    await page.waitForFunction(() => Boolean(document.querySelector('#status').dataset.receipt));
    const receiptId = await page.locator('#status').getAttribute('data-receipt');
    const record = source.records.get(receiptId);

    const teacher = await context.newPage();
    await teacher.goto(source.url + '/review',{waitUntil:'domcontentloaded'});
    await teacher.waitForFunction(() => document.body.dataset.ready === 'true');
    await teacher.locator('#review-open').click();
    await teacher.locator('[data-review="' + receiptId + '"]').click();
    await teacher.waitForFunction(id =>
      document.querySelector('#review-detail')?.dataset.record === id,receiptId);
    const group = teacher.locator('.evidence-row[data-evidence="' + expectedState + '"]').first();
    await group.locator('button').click();
    await teacher.waitForFunction(ids =>
      ids.every(id => [...document.querySelectorAll('#review-detail canvas')]
        .some(canvas => canvas.dataset.tile === id)),[target.left,target.right]);
    const openedCanvases = await teacher.locator('#review-detail canvas')
      .evaluateAll(nodes => nodes.map(canvas => canvas.dataset.tile).sort());

    const uniqueTiles = [...new Set(tileRequests.map(item => item.tile))].sort();
    const expectedTiles = [target.left,target.right].sort();
    // 允许首屏自动载入的第一张图块；除此之外不得出现任何接缝邻块之外的图块。
    const initialTile = roll.tiles[0].id;
    const allowed = [...new Set([...expectedTiles,initialTile])].sort();
    const noWholeRoll = uniqueTiles.every(tile => allowed.includes(tile)) &&
      uniqueTiles.length <= allowed.length;
    // 剔除首屏自动载入后，剩余的恰好是接缝两侧邻块（邻块本身即首块时自然为空差集）。
    const fetchedForSeam = uniqueTiles.filter(tile => tile !== initialTile).sort();
    const expectedAfterBoot = expectedTiles.filter(tile => tile !== initialTile).sort();
    const adjacentOnly = JSON.stringify(fetchedForSeam) === JSON.stringify(expectedAfterBoot);
    if (errors.length) throw new Error('浏览器异常 ' + errors.join(' / '));
    return {
      kind:options.kind,
      seam:target.id,
      continuous:target.continuous,
      verdictText,
      expectedState,
      pendingRows,
      waitMs:ended - began,
      tileRequests:tileRequests.length,
      uniqueTiles,
      expectedTiles,
      initialTile,
      onlyAdjacent:adjacentOnly,
      noWholeRoll,
      tileBytes:tileRequests.reduce((sum,item) => sum + item.bytes,0),
      record:{
        marked:record.marks.length,
        matched:record.accuracy.matched,
        extra:record.accuracy.extra,
        seamMatched:record.accuracy.seams.matched,
        links:record.refs.links.length,
        checks:record.refs.checks.length,
      },
      openedCanvases,
      bothSidesOpened:openedCanvases.includes(target.left) && openedCanvases.includes(target.right),
    };
  } finally {
    try { if (context) await context.close(); } finally { await source.close(); }
  }
}

export async function runSeamContrast(folder,options = {}) {
  const browser = await launch();
  try {
    const [continuous,independent] = await Promise.all([
      runSeamJourney(browser,folder,{...options,kind:'continuous'}),
      runSeamJourney(browser,folder,{...options,kind:'independent'}),
    ]);
    return {continuous,independent};
  } finally {
    await browser.close();
  }
}
