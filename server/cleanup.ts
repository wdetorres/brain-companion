import {createHash} from 'node:crypto';
import {basename,dirname} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {parse} from 'yaml';
import type {Note} from '../src/shared.ts';
import {localDay} from './correction.ts';

// Suggests what the owner may want to close, merge or settle. It reads notes
// and never changes one: every entry is a question, not a finding of fact.
export const cleanupKinds=['finished','duplicate','passed','quiet','waiting'] as const;
export type CleanupKind=typeof cleanupKinds[number];
export type CleanupItem={id:string;kind:CleanupKind;path:string;title:string;why:string;suggestion:string;related?:string;notes?:number;about?:string};
export const quietDays=30;
export const waitingDays=30;

const finished=new Set(['completed','complete','done','finished','closed']);
const dayMs=86400000;
const plusDays=(day:string,days:number)=>new Date(Date.parse(day)+days*dayMs).toISOString().slice(0,10);
const age=(day:string,today:string)=>Math.round((Date.parse(today)-Date.parse(day))/dayMs);
const itemId=(...parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,16);
function dayFrom(value:unknown):string|undefined {
  const text=value instanceof Date&&!Number.isNaN(value.getTime())?value.toISOString():typeof value==='string'?value:'';
  const day=text.match(/^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/)?.[1];
  if(!day||!validDay(day))return;
  // A time with a zone falls on the owner's day, not the UTC one.
  const at=/T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(text)?new Date(text):undefined;
  return at&&!Number.isNaN(at.getTime())?localDay(at):day;
}
const validDay=(day:string)=>{const at=Date.parse(day+'T00:00:00Z');return !Number.isNaN(at)&&new Date(at).toISOString().startsWith(day);};
function headerOf(note:Note):Record<string,unknown> {
  try{
    const header=note.markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
    const meta=header&&parse(header,{maxAliasCount:0});
    return meta&&typeof meta==='object'&&!Array.isArray(meta)?meta:{};
  }catch{return {};}
}
// Front matter that says when a note was written or last looked at.
const written=/^(?:created|updated|source_date|source_time|reviewed|promoted|completed|.*_checked)$/;

const months=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const month='(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
// The last day a title names, when that day was still ahead as the note was
// written. "Trial ends November 5" was a plan; "Meeting November 5", saved
// that evening, is a record.
export function plannedDay(title:string,known:string):string|undefined {
  // Logs name the days they cover, not days to act by.
  if(/\b(?:week|as of|recap|stand-?ups?|dailies|accomplishments|log)\b/i.test(title))return;
  const found:string[]=[],monthOf=(name:string)=>months.indexOf(name.slice(0,3).toLowerCase())+1;
  const on=(y:number,m:number,d:number)=>`${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
  for(const m of title.matchAll(/\b(20\d{2}-\d{2}-\d{2})\b/g))if(validDay(m[1]))found.push(m[1]);
  const named:{at:number;month:number;day:number;year?:number;on?:string}[]=[];
  for(const m of title.matchAll(new RegExp(`\\b${month}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*(?:-|–|—|to)\\s*(\\d{1,2})(?!\\d))?(?!\\d)(?:,?\\s+(20\\d{2})\\b)?`,'gi')))
    named.push({at:m.index,month:monthOf(m[1]),day:Number(m[3]??m[2]),year:m[4]?Number(m[4]):undefined});
  for(const m of title.matchAll(new RegExp(`\\b(\\d{1,2})\\s+${month}(?!\\w)(?:,?\\s+(20\\d{2})\\b)?`,'gi')))
    named.push({at:m.index,month:monthOf(m[2]),day:Number(m[1]),year:m[3]?Number(m[3]):undefined});
  named.sort((a,b)=>a.at-b.at);
  // A date without a year of its own takes it from the date beside it, so
  // "December 28 to January 5, 2032" starts in 2031.
  for(const d of named)if(d.year)d.on=on(d.year,d.month,d.day);
  for(let i=named.length-2;i>=0;i--){const d=named[i],next=named[i+1].on;if(!d.on&&next){const y=Number(next.slice(0,4)),same=on(y,d.month,d.day);d.on=same>next?on(y-1,d.month,d.day):same;}}
  for(let i=1;i<named.length;i++){const d=named[i],before=named[i-1].on;if(!d.on&&before){const y=Number(before.slice(0,4)),same=on(y,d.month,d.day);d.on=same<before?on(y+1,d.month,d.day):same;}}
  const year=title.match(/\b(20\d{2})\b/)?.[1];
  for(const d of named){
    if(!d.on){
      d.on=on(Number(year??known.slice(0,4)),d.month,d.day);
      // With no year at all, a January date in a December note means next January.
      if(!year&&validDay(d.on)&&age(d.on,known)>180)d.on=on(Number(known.slice(0,4))+1,d.month,d.day);
    }
    if(validDay(d.on))found.push(d.on);
  }
  // A bare month counts only when it had not begun, and until its last day.
  if(!found.length)for(const m of title.matchAll(new RegExp(`\\b${month}\\s+(20\\d{2})\\b`,'gi'))){
    const n=monthOf(m[1]),y=Number(m[2]);
    if(on(y,n,1)>known)found.push(new Date(Date.UTC(y,n,0)).toISOString().slice(0,10));
  }
  const last=found.sort().at(-1);
  return last&&last>known?last:undefined;
}

type Dated={note:Note;meta:Record<string,unknown>;known?:string};
function dated(note:Note):Dated {
  const meta=headerOf(note);
  const days=[dayFrom(note.asOf),...Object.entries(meta).filter(([key])=>written.test(key)).map(([,value])=>dayFrom(value))].filter((d):d is string=>!!d);
  return {note,meta,known:days.sort().at(-1)};
}
function passedDay({note,meta,known}:Dated):string|undefined {
  if(!known)return;
  const days=Object.entries(meta).filter(([key])=>!written.test(key)).map(([,value])=>dayFrom(value)).filter((d):d is string=>!!d&&d>known);
  const named=plannedDay(note.title,known);
  return [...days,...(named?[named]:[])].sort().at(-1);
}

const plain=(text:string)=>text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)??[];
// A note's wording without link targets, which filing may rewrite.
const wording=(note:Note)=>plain(note.body.replace(/\[\[[^\]]*\]\]/g,' ').replace(/\]\([^)]*\)/g,'] ')).join(' ');
// Pairs of notes that largely say the same thing, compared by runs of five words.
function similar(notes:Note[]):[Note,Note,number][] {
  const size=5,where=new Map<string,number[]>(),runs=notes.map(n=>{
    const words=plain(n.body.replace(/\]\([^)]*\)/g,'] ')),set=new Set<string>();
    for(let i=0;i+size<=words.length;i++)set.add(words.slice(i,i+size).join(' '));
    return set;
  });
  runs.forEach((set,i)=>{for(const run of set){const at=where.get(run);if(at)at.push(i);else where.set(run,[i]);}});
  const shared=new Map<string,number>();
  // Runs that many notes repeat are boilerplate and say nothing about a pair.
  for(const at of where.values())if(at.length>1&&at.length<=8)for(let a=0;a<at.length;a++)for(let b=a+1;b<at.length;b++){
    const key=at[a]+':'+at[b];shared.set(key,(shared.get(key)??0)+1);
  }
  const pairs:[Note,Note,number][]=[],title=(n:Note)=>plain(n.title).join(' ');
  for(const [key,count] of shared){
    const [a,b]=key.split(':').map(Number),overlap=count/(runs[a].size+runs[b].size-count);
    const sameTitle=title(notes[a])===title(notes[b])&&plain(notes[a].title).length>=3;
    if(count>=20&&overlap>=.5||sameTitle&&overlap>=.15)pairs.push([notes[a],notes[b],overlap]);
  }
  return pairs.sort((x,y)=>y[2]-x[2]||x[0].path.localeCompare(y[0].path));
}

export function cleanupItems(all:Note[],today:string):CleanupItem[] {
  const live=all.filter(n=>['inbox','projects','areas','resources'].includes(n.folder)&&!n.path.split('/').some(p=>p.startsWith('_')));
  const every=all.map(dated),known=new Map(every.map(d=>[d.note.path,d])),liveNotes=live.map(n=>known.get(n.path)!);
  // Navigation pages can lead a project and show activity, but are never tidied themselves.
  const notes=liveNotes.filter(d=>!d.note.index),byPath=new Map(all.map(n=>[n.path,n]));
  const items:CleanupItem[]=[],taken=new Set<string>(),closed:string[]=[];
  const add=(item:Omit<CleanupItem,'id'>,evidence:string)=>{
    if(taken.has(item.path))return;
    taken.add(item.path);items.push({id:itemId(item.kind,item.path,evidence),...item});
  };
  const inside=(path:string)=>closed.some(folder=>path.startsWith(folder+'/'));
  const projects=liveNotes.filter(d=>d.note.folder==='projects');
  const under=(folder:string)=>projects.filter(d=>d.note.path.startsWith(folder+'/'));

  // Projects their own overview calls finished.
  for(const {note,meta} of projects){
    const status=String(meta.status??'').trim().toLowerCase();
    if(!finished.has(status)||!(meta.project===true||meta.type==='project'))continue;
    const folder=dirname(note.path),name=basename(note.path,'.md').toLowerCase();
    const leads=folder.includes('/')&&(name===basename(folder).toLowerCase()||/(?:^|\s)overview$|^readme$/.test(name));
    const day=dayFrom(meta.completed),count=leads?under(folder).length:1;
    if(leads)closed.push(folder);
    add({kind:'finished',path:leads?folder:note.path,title:note.title,...(leads?{notes:count}:{}),
      why:`Its overview says ${status}${day?' on '+day:''}, but it is still under Projects.`,
      suggestion:`If nothing is left to do, the owner moves the ${leads?'folder':'note'} to Archives in Obsidian, which updates its links. No tool here moves filed notes.`},status+(day??''));
  }
  // Project folders where nothing new was written for a while. Only the
  // outermost quiet folder is listed.
  const folders=new Set<string>();
  for(const {note} of projects)for(let folder=dirname(note.path);folder.includes('/');folder=dirname(folder))folders.add(folder);
  const quiet:{folder:string;last:string}[]=[];
  for(const folder of [...folders].sort((a,b)=>a.split('/').length-b.split('/').length||a.localeCompare(b))){
    if(closed.some(c=>folder===c||folder.startsWith(c+'/')))continue;
    const last=under(folder).filter(d=>!inside(d.note.path)).map(d=>d.known??d.note.modifiedAt.slice(0,10)).sort().at(-1);
    if(last&&plusDays(last,quietDays)<=today){closed.push(folder);quiet.push({folder,last});}
  }
  // Notes a newer one replaced, and pairs that largely repeat each other.
  const loose=notes.filter(d=>!closed.some(folder=>d.note.path.startsWith(folder+'/')));
  for(const {note} of loose){
    const by=(note.replacedBy??[]).map(p=>byPath.get(p)).find(n=>!!n)??live.find(n=>(n.replaces??[]).includes(note.path));
    if(!by&&note.status!=='superseded')continue;
    add({kind:'duplicate',path:note.path,title:note.title,...(by?{related:by.path}:{}),why:by?'A newer note replaces it, but it is still filed as current.':'It is marked superseded, but it is still filed as current.',
      suggestion:'The owner moves it to Archives in Obsidian. No tool here moves filed notes.'},by?.path??'superseded');
  }
  const knownOf=new Map(every.map(d=>[d.note.path,d.known??'']));
  // The latest note that says it follows up on this one, archived or not.
  const follower=(note:Note)=>[...(note.updatedBy??[]),...all.filter(n=>(n.updates??[]).includes(note.path)).map(n=>n.path)]
    .filter(path=>knownOf.has(path)&&knownOf.get(path)!>=(knownOf.get(note.path)??'')).sort((a,b)=>knownOf.get(b)!.localeCompare(knownOf.get(a)!))[0];
  for(const [a,b,overlap] of similar(loose.map(d=>d.note))){
    if(taken.has(a.path)||taken.has(b.path))continue;
    // An Inbox copy of a filed note is the one to drop; otherwise the older one.
    const rank=(n:Note)=>(n.folder==='inbox'?'0':'1')+knownOf.get(n.path);
    const [old,kept]=rank(a)<=rank(b)?[a,b]:[b,a];
    add({kind:'duplicate',path:old.path,title:old.title,related:kept.path,why:`About ${Math.round(overlap*100)}% of the wording is the same in both notes.`,
      suggestion:old.folder==='inbox'?'Read both. If the filed note covers everything, the owner deletes the Inbox copy in Obsidian.':'Read both. If the other note covers everything, use update_memory on this one with supersededBy set to it.'},JSON.stringify([kept.path,wording(old),wording(kept)]));
  }
  // Dates that were ahead when the note was written and have now gone by.
  for(const entry of loose){
    const day=passedDay(entry);
    if(!day||day>=today)continue;
    // A later note already says how it went.
    const next=follower(entry.note);if(next&&knownOf.get(next)!>=day)continue;
    const inbox=entry.note.folder==='inbox';
    add({kind:'passed',path:entry.note.path,title:entry.note.title,about:day,why:`It looks ahead to ${day}, which has passed, and its own dates show no later update.`,
      suggestion:`Ask the owner how it ended. ${inbox?'Then save a new note that opens with Updates [[this note]].':'Then record it with update_memory.'}`},day);
  }
  for(const {folder,last} of quiet){
    const lead=live.find(n=>dirname(n.path)===folder&&basename(n.path,'.md').toLowerCase()===basename(folder).toLowerCase());
    add({kind:'quiet',path:folder,title:lead?.title??basename(folder),notes:under(folder).length,about:last,why:`Its newest note is dated ${last}, ${age(last,today)} days ago.`,
      suggestion:'Ask the owner whether it is finished, paused or still going. If finished, they move the folder to Archives in Obsidian.'},last);
  }
  for(const {note,known} of notes)if(note.folder==='inbox'&&known&&plusDays(known,waitingDays)<=today){
    const next=follower(note);
    add({kind:'waiting',path:note.path,title:note.title,about:known,...(next?{related:next}:{}),
      why:`Dated ${known}, ${age(known,today)} days ago, and still in the Inbox.`+(next?' A later note follows it up.':note.reviewReason?' Open question: '+note.reviewReason:''),
      suggestion:next?'Read both. If the later note settles it, the owner deletes this one in Obsidian.':'Ask the owner to settle the open question, or to drop the note.'},known+(next??''));
  }
  const order=(i:CleanupItem)=>cleanupKinds.indexOf(i.kind);
  return items.sort((a,b)=>order(a)-order(b)||(a.kind==='passed'?(b.about??'').localeCompare(a.about??''):(a.about??'').localeCompare(b.about??''))||a.path.localeCompare(b.path));
}

// Entries the owner chose to leave as they are. An entry returns only when what
// it is about changes, because its id is made from that.
export class CleanupChoices {
  private db:DatabaseSync;
  constructor(db:DatabaseSync){this.db=db;db.exec('CREATE TABLE IF NOT EXISTS cleanup_kept(id TEXT PRIMARY KEY,path TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL)');}
  kept(){return new Set((this.db.prepare('SELECT id FROM cleanup_kept').all() as {id:string}[]).map(r=>r.id));}
  keep(item:CleanupItem,actor:string){this.db.prepare('INSERT OR IGNORE INTO cleanup_kept VALUES(?,?,?,?)').run(item.id,item.path,actor,new Date().toISOString());}
  release(id:string){return this.db.prepare('DELETE FROM cleanup_kept WHERE id=?').run(id).changes>0;}
}
