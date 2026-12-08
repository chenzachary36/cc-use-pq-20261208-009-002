import {element,control} from '../view.js';
import {SeamDesk,candidatePair,markStatuses,edgeDistance,seamList} from './seam.js';

const statusText = {
  linked:'已确认连续',
  separate:'已确认独立',
  pending:'待核对',
  interior:'块内瑕疵',
};

export function mountSeams(container,roll,marksRef,store,onChange) {
  const seams = roll.seams?.length ? roll.seams : seamList(roll.tiles);
  const desk = new SeamDesk(roll,tileId =>
    store.load(roll.tiles.find(tile=>tile.id===tileId)));
  const status = element('p','',{id:'seam-status',role:'status'});
  const list = element('ul','',{id:'seam-list'});
  container.replaceChildren(element('h2','接缝核对'),status,list);

  function currentStatuses() {
    return markStatuses(roll,marksRef.marks,desk.links,desk.checks);
  }

  function render() {
    desk.sync(marksRef.marks);
    const statuses = currentStatuses();
    list.replaceChildren();
    for (const seam of seams) {
      const pair = candidatePair(roll,seam,marksRef.marks);
      const linked = desk.links.some(item=>item.seam===seam.id);
      const separate = desk.checks.some(item=>item.seam===seam.id);
      const state = linked ? 'linked' : separate ? 'separate' : pair ? 'pending' : 'idle';
      const row = element('li','',{class:'seam-row','data-seam-state':state});
      const title = element('span',seam.id + '：' + seam.left + ' ⇄ ' + seam.right);
      row.append(title);
      if (pair) {
        const verify = control(
          (linked ? '已确认连续·重新核对' : separate ? '已确认独立·重新核对' : '核对接缝'),
          'seam-verify-' + seam.id);
        verify.dataset.seamVerify = seam.id;
        verify.addEventListener('click',async()=>{
          verify.disabled = true;
          status.textContent = '正在读取 ' + seam.left + ' 与 ' + seam.right + ' 的边缘像素';
          performance.mark('seam-begin');
          try {
            const verdict = await desk.verify(seam,marksRef.marks);
            status.textContent = seam.id + '：' + verdict.reason;
            performance.mark('seam-end');
            render();
            onChange(desk.references());
          } catch (error) {
            status.textContent = error.message;
            verify.disabled = false;
          }
        });
        row.append(verify);
      } else {
        row.append(element('span','需在两侧边缘各标记一处'));
      }
      list.append(row);
    }
    const summary = marksRef.marks.map((_,index)=>({
      tile:marksRef.marks[index].tile,status:statuses[index],
    })).reduce((acc,item)=>{
      acc[item.status]=(acc[item.status]??0)+1;
      return acc;
    },{});
    status.dataset.summary = JSON.stringify(summary);
  }

  render();
  return {
    refresh:render,
    references:()=>desk.references(),
    // 供教师页或测试读取每个标记当前状态。
    statuses:()=>currentStatuses(),
    edgeDistance:(mark)=>edgeDistance(mark,roll.tiles),
  };
}
