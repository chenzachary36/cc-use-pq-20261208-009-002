import {api,post,element,control,optionList,paint,tileStore} from '../view.js';
import {evidenceGroups,canonicalReferences} from './seam.js';

const statusNames = {submitted:'待复核',accepted:'通过','needs-work':'需改进'};

export function mountReview(container,roll) {
  const status = element('p','',{id:'review-status',role:'status'});
  const filter = optionList('review-filter',[['','全部'],...Object.entries(statusNames)]);
  const refresh = control('刷新记录','review-refresh');
  const list = element('section','',{id:'review-list'});
  const detail = element('section','',{id:'review-detail'});
  let generation = 0;
  let previews = 0;
  const store = tileStore(roll.id);
  container.replaceChildren(element('h2','教师复核'),filter,refresh,status,list,detail);

  async function load() {
    const current = ++generation;
    detail.replaceChildren();
    status.textContent = '正在读取记录';
    try {
      const result = await api('/api/reviews?state=' + encodeURIComponent(filter.value));
      if (current !== generation) return;
      list.replaceChildren();
      for (const item of result) {
        const trigger = control('查看 ' + item.student);
        trigger.dataset.review = item.id;
        const row = element('div','',{class:'record','data-state':item.state});
        const note = element('span',statusNames[item.state] + ' · ' + item.marked +
          ' 个标记 · 连续 ' + (item.linked ?? 0) + ' · 独立 ' + (item.separate ?? 0) +
          ' · 待核对 ' + (item.pending ?? 0));
        row.append(trigger,note);
        list.append(row);
      }
      status.textContent = result.length + ' 条记录';
      list.dataset.total = String(result.length);
    } catch (error) {
      if (current === generation) status.textContent = error.message;
    }
  }

  async function show(id) {
    const current = ++generation;
    try {
      const item = await api('/api/reviews/' + encodeURIComponent(id));
      if (current !== generation) return;
      detail.replaceChildren();
      detail.dataset.record = item.id;
      const refs = item.refs ?? {links:[],checks:[]};
      const groups = evidenceGroups(roll,item.marks,
        canonicalReferences(roll,item.marks,refs.links,[]).links,
        canonicalReferences(roll,item.marks,[],refs.checks).checks);
      const figures = element('ul','',{id:'review-marks'});
      const canvases = new Map();
      for (const group of groups) {
        const row = element('li','',{class:'evidence-row','data-evidence':group.kind});
        const toggle = control(group.label);
        toggle.dataset.preview = group.marks[0].tile;
        toggle.dataset.tiles = JSON.stringify([...new Set(group.marks.map(mark=>mark.tile))]);
        toggle.addEventListener('click',async()=>{
          const preview = ++previews;
          try {
            // 连续证据一次打开涉及的全部图块，只补取尚未载入的邻块。
            for (const mark of group.marks) {
              const shape = roll.tiles.find(tile=>tile.id===mark.tile);
              const pixels = await store.load(shape);
              if (current !== generation || preview !== previews) return;
              let canvas = canvases.get(shape.id);
              if (!canvas) {
                canvas = element('canvas','',{id:'review-canvas-' + shape.id,hidden:false});
                canvases.set(shape.id,canvas);
              }
              paint(canvas,shape,pixels,item.marks.filter(value=>value.tile===shape.id)
                .map(value=>({...value,status:group.kind==='linked'?'linked':
                  group.kind==='separate'?'separate':'interior'})));
              canvas.dataset.tile = shape.id;
              if (!canvas.isConnected) detail.append(canvas);
            }
          } catch (error) {
            if (current === generation && preview === previews) status.textContent = error.message;
          }
        });
        row.append(toggle);
        figures.append(row);
      }
      const assessment = element('p',
        '匹配 ' + item.accuracy.matched + ' · 多标 ' + item.accuracy.extra +
        ' · 漏标 ' + item.accuracy.missed +
        '（接缝证据 ' + item.accuracy.seams.matched + '/' + item.accuracy.seams.truth +
        '，连续处只计一次）',
        {id:'review-assessment'});
      detail.append(element('h3',item.student),assessment,figures);
      if (item.state === 'submitted') {
        const note = element('textarea','',{id:'teacher-note',maxlength:240,placeholder:'复核意见'});
        detail.append(note);
        for (const [value,label] of [['accepted','确认通过'],['needs-work','退回改进']]) {
          const decision = control(label,'decision-' + value);
          decision.addEventListener('click',async()=>{
            decision.disabled = true;
            try {
              await post('/api/reviews/' + encodeURIComponent(id),
                {revision:item.revision,decision:value,note:note.value});
              if (current === generation) await load();
            } catch (error) {
              if (current === generation) {
                status.textContent = error.message;
                decision.disabled = false;
              }
            }
          });
          detail.append(decision);
        }
      } else {
        detail.append(element('p',statusNames[item.state] + ' ' + (item.decision?.note ?? '')));
      }
    } catch (error) {
      if (current === generation) status.textContent = error.message;
    }
  }
  list.addEventListener('click',event => {
    const id = event.target.closest('[data-review]')?.dataset.review;
    if (id) void show(id);
  });
  refresh.addEventListener('click',load);
  filter.addEventListener('change',load);
  void load();
}
