import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {canonicalMarks,summarizeEvidence,verifySeamReferences,renderTile} from './pattern.js';
import {canonicalReferences,isEdgeMark} from '../workbench/tools/seam.js';

export class RecordProblem extends Error {
  constructor(status,message) {
    super(message);
    this.status = status;
  }
}

function identity(value,field) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,60}$/.test(value)) {
    throw new RecordProblem(400,field + ' 无效');
  }
  return value;
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function emptyRefs() {
  return {links: [], checks: []};
}

function normalizeRefs(roll, marks, refs) {
  if (refs === undefined || refs === null) return emptyRefs();
  if (typeof refs !== 'object' || Array.isArray(refs)) throw new RecordProblem(400,'接缝证据结构无效');
  try {
    const result = canonicalReferences(roll, marks, refs.links ?? [], refs.checks ?? []);
    return {
      links: result.links.map(({a, b, seam}) => ({
        a: {tile: a.tile, kind: a.kind, x: a.x, y: a.y},
        b: {tile: b.tile, kind: b.kind, x: b.x, y: b.y}, seam,
      })),
      checks: result.checks.map(({a, b, seam}) => ({
        a: {tile: a.tile, kind: a.kind, x: a.x, y: a.y},
        b: {tile: b.tile, kind: b.kind, x: b.x, y: b.y}, seam,
      })),
    };
  } catch (error) {
    throw new RecordProblem(400, error.message);
  }
}

function commitFile(filename,data) {
  const temporary = filename + '.' + randomUUID();
  return (async () => {
    try {
      await writeFile(temporary,JSON.stringify(data) + '\n',{flag:'wx'});
      await rename(temporary,filename);
    } finally {
      await unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  })();
}

function verifyStored(item,roll) {
  if (!item || typeof item.id !== 'string' || typeof item.student !== 'string' ||
      !item.id.startsWith(item.student + '.') || item.roll !== roll.id ||
      !['submitted','accepted','needs-work'].includes(item.state)) {
    throw new Error('提交文件包含无效条目');
  }
  identity(item.student,'学生编号');
  identity(item.id.slice(item.student.length + 1),'请求编号');
  const marks = canonicalMarks(roll,item.marks);
  const refs = normalizeRefs(roll,marks,item.refs);
  const accuracy = summarizeEvidence(roll,marks,refs);
  if (fingerprint({marks,refs}) !== item.content ||
      Object.keys(accuracy).some(key => key !== 'seams' && accuracy[key] !== item.accuracy?.[key]) ||
      JSON.stringify(accuracy.seams) !== JSON.stringify(item.accuracy?.seams)) {
    throw new Error('留存提交与标记不一致');
  }
  if (item.state === 'submitted') {
    if (item.revision !== 1 || item.decision !== null) throw new Error('待复核记录无效');
  } else if (item.revision !== 2 || typeof item.decision?.note !== 'string' ||
      item.decision.note.length > 240 || (item.state === 'needs-work' && !item.decision.note.trim())) {
    throw new Error('复核记录无效');
  }
}

export async function openRecords(directory,roll) {
  const records = new Map();
  let chain = Promise.resolve();
  const filename = directory ? path.join(directory,'reviews.json') : null;
  if (filename) {
    await mkdir(directory,{recursive:true});
    try {
      const stored = JSON.parse(await readFile(filename,'utf8'));
      if (stored.schema !== 1 || stored.roll !== roll.id || !Array.isArray(stored.records)) {
        throw new Error('提交文件与练习版本不匹配');
      }
      for (const item of stored.records) {
        verifyStored(item,roll);
        if (records.has(item.id)) throw new Error('提交文件包含重复条目');
        records.set(item.id,item);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  function transact(operation) {
    const result = chain.then(async () => {
      const next = new Map(records);
      const item = operation(next);
      if (filename) {
        await commitFile(filename,{schema:1,roll:roll.id,records:[...next.values()]});
      }
      records.clear();
      for (const [id,record] of next) records.set(id,record);
      return structuredClone(item);
    });
    chain = result.then(() => {},() => {});
    return result;
  }
  return {
    async submit(input) {
      const student = identity(input.student,'学生编号');
      const request = identity(input.request,'请求编号');
      if (input.roll !== roll.id) throw new RecordProblem(409,'练习版本已改变');
      const marks = canonicalMarks(roll,input.marks);
      let refs = normalizeRefs(roll,marks,input.refs);
      if (refs.links.length || refs.checks.length) {
        // 每条证据都用真实渲染像素独立复核，缓存保证同卷不重复渲染。
        refs = await verifySeamReferences(roll,marks,refs,renderTile);
      }
      const id = student + '.' + request;
      const content = fingerprint({marks,refs});
      return transact(next => {
        const existing = next.get(id);
        if (existing) {
          if (existing.content !== content) throw new RecordProblem(409,'请求编号已用于不同标记');
          return existing;
        }
        const item = {
          id,student,roll:roll.id,revision:1,state:'submitted',marks,refs,content,
          accuracy:summarizeEvidence(roll,marks,refs),decision:null,
        };
        next.set(id,item);
        return item;
      });
    },
    review(id,input) {
      const {revision,decision} = input;
      const note = String(input.note ?? '').trim();
      if (!Number.isInteger(revision) || !['accepted','needs-work'].includes(decision) ||
          note.length > 240 || (decision === 'needs-work' && !note)) {
        throw new RecordProblem(400,'复核内容无效');
      }
      return transact(next => {
        const previous = next.get(id);
        if (!previous) throw new RecordProblem(404,'找不到提交');
        if (previous.revision !== revision || previous.state !== 'submitted') {
          throw new RecordProblem(409,'已复核，请更新列表');
        }
        const item = {...previous, revision:revision + 1,state:decision,decision:{note}};
        next.set(id,item);
        return item;
      });
    },
    list(state) {
      if (state && !['submitted','accepted','needs-work'].includes(state)) {
        throw new RecordProblem(400,'未知复核状态');
      }
      return [...records.values()]
        .map(entry => {
          const {id,student,state,revision,accuracy,refs,marks} = entry;
          const confirmed = new Set();
          for (const group of [refs.links, refs.checks]) {
            for (const pair of group) for (const ref of [pair.a, pair.b]) {
              confirmed.add([ref.tile,ref.kind,ref.x,ref.y].join(':'));
            }
          }
          const pending = marks.filter(mark => {
            const onSeam = (roll.seams ?? []).some(seam => isEdgeMark(mark, roll.tiles, seam));
            return onSeam && !confirmed.has([mark.tile,mark.kind,mark.x,mark.y].join(':'));
          }).length;
          return {id,student,state,revision,roll:roll.id,marked:accuracy.marked,
            linked:refs.links.length,separate:refs.checks.length,pending};
        })
        .filter(item => !state || item.state === state);
    },
    get(id) {
      const entry = records.get(id);
      if (!entry) throw new RecordProblem(404,'找不到提交');
      return structuredClone(entry);
    },
  };
}

export function receipt(record) {
  return {
    id:record.id, roll:record.roll, revision:record.revision,
    state:record.state, marked:record.marks.length,
    linked:record.refs.links.length, separate:record.refs.checks.length,
  };
}
