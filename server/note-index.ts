import type { DatabaseSync } from 'node:sqlite';
import { lstat } from 'node:fs/promises';
import type { MemoryCategory, Note, SearchHit } from '../src/shared.ts';
import { attention, ownWords, passageFrom, queryWords, titleWords } from './retrieval.ts';
import { SearchLessons } from './search-lessons.ts';
import { readVault, safePath, noteSignature, type CachedNote } from './vault.ts';

export class NoteIndex {
  private db:DatabaseSync; private vault:string;
  private cache=new Map<string,CachedNote>();
  private ready=false;
  readonly lessons:SearchLessons;
  // The lesson wording each note is indexed with, and the lessons it came from.
  private taught=new Map<string,string>();
  private taughtVersion=-1;
  lastReadCount=0;
  generation=0;
  constructor(db:DatabaseSync,vault:string) {
    this.db=db;this.vault=vault;
    db.exec(`CREATE TABLE IF NOT EXISTS note_index(path TEXT PRIMARY KEY, signature TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS note_fts USING fts5(path UNINDEXED,title,body,extra,learned,tokenize='porter unicode61');
      CREATE TABLE IF NOT EXISTS note_categories(path TEXT PRIMARY KEY,revision TEXT NOT NULL,category TEXT NOT NULL);`);
    this.lessons=new SearchLessons(db);this.loadTaught();
    for(const row of db.prepare('SELECT * FROM note_index').all() as {path:string;signature:string;payload:string}[])
      this.cache.set(row.path,{signature:row.signature,note:JSON.parse(row.payload)});
  }
  invalidate(){this.ready=false;}
  async current(path:string):Promise<Note|undefined> {
    const target=await safePath(this.vault,path);
    const cached=this.cache.get(path);
    if(!this.ready||!cached)return;
    try {
      const stat=await lstat(target);
      if(this.ready&&this.cache.get(path)===cached&&stat.isFile()&&stat.size<=2*1024*1024&&cached.signature===noteSignature(stat))return cached.note;
    }catch(error){
      if(!(error instanceof Error&&'code' in error&&['ENOENT','ENOTDIR'].includes(String(error.code))))throw error;
    }
  }
  async refresh():Promise<Note[]> {
    this.ready=false;
    const before=new Map(this.cache);const notes=await readVault(this.vault,this.cache);this.lastReadCount=0;
    this.db.exec('BEGIN');
    try {
      for(const n of notes){
        const previous=before.get(n.path), next=this.cache.get(n.path)!;
        if(previous?.signature!==next.signature)this.lastReadCount++;
        if(!previous||previous.signature!==next.signature||previous.note.links.join('\0')!==n.links.join('\0')||previous.note.unresolved.join('\0')!==n.unresolved.join('\0')||relationKey(previous.note)!==relationKey(n))
          this.db.prepare('INSERT OR REPLACE INTO note_index VALUES(?,?,?)').run(n.path,next.signature,JSON.stringify(n));
        if(previous?.note.revision!==n.revision){
          this.db.prepare('DELETE FROM note_fts WHERE path=?').run(n.path);
          this.db.prepare('INSERT INTO note_fts(path,title,body,extra,learned) VALUES(?,?,?,?,?)').run(n.path,n.title,n.body,[titleWords(n.path),...n.aliases??[],...n.tags].join('\n'),this.taught.get(n.path)??'');
        }
      }
      for(const path of before.keys())if(!this.cache.has(path)){
        this.db.prepare('DELETE FROM note_index WHERE path=?').run(path);
        this.db.prepare('DELETE FROM note_fts WHERE path=?').run(path);
        this.db.prepare('DELETE FROM note_categories WHERE path=?').run(path);
      }
      this.applyLessons([...before.keys()].length!==this.cache.size||[...this.cache.keys()].some(path=>!before.has(path)));
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');this.cache=before;this.loadTaught();throw e;}
    const categories=new Map((this.db.prepare('SELECT * FROM note_categories').all() as {path:string;revision:string;category:MemoryCategory}[]).map(r=>[r.path,r]));
    for(const n of notes){const category=categories.get(n.path);if(!n.category&&category?.revision===n.revision)n.category=category.category;}
    this.generation++;this.ready=true;return notes;
  }
  private loadTaught(){
    this.taught=new Map((this.db.prepare("SELECT path,learned FROM note_fts WHERE learned<>''").all() as {path:string;learned:string}[]).map(r=>[r.path,r.learned]));
    this.taughtVersion=-1;
  }
  private applyLessons(moved:boolean){
    if(!moved&&this.taughtVersion===this.lessons.version)return;
    const wanted=this.lessons.resolve(path=>this.cache.has(path),()=>this.cache.keys());
    for(const path of new Set([...this.taught.keys(),...wanted.keys()])){
      const text=(wanted.get(path)??[]).join('\n');
      if((this.taught.get(path)??'')===text&&wanted.has(path))continue;
      this.db.prepare('UPDATE note_fts SET learned=? WHERE path=?').run(text,path);
      if(text)this.taught.set(path,text);else this.taught.delete(path);
    }
    this.taughtVersion=this.lessons.version;
  }
  search(query:string,limit:number,category?:MemoryCategory,assessmentOnly=false):Note[] {
    const hits=this.rank([query],{category,assessmentOnly});
    return (limit<0?hits:hits.slice(0,limit)).map(h=>h.note);
  }
  // Orders matches for one question, asked in one or more phrasings. Common
  // words are ignored, navigation pages and old records rank lower, and a note
  // that a newer one updates never sits above that newer note. Plain ranking
  // leaves out what past questions taught, to show how search does without it.
  rank(phrasings:string[],options:{category?:MemoryCategory;assessmentOnly?:boolean;allow?:(n:Note)=>boolean;plain?:boolean}={}):RankedNote[] {
    const queries=phrasings.map(queryWords).filter(words=>words.length);
    if(!queries.length)return [];
    const {category,assessmentOnly,allow,plain}=options;
    const match=(words:string[])=>plain?ownWords(matchAny(words)):matchAny(words);
    const select=this.db.prepare(`SELECT f.path,bm25(note_fts,0,5,1,3,3) AS score FROM note_fts f JOIN note_index n ON n.path=f.path
      LEFT JOIN note_categories c ON c.path=n.path AND c.revision=json_extract(n.payload,'$.revision')
      WHERE note_fts MATCH ? ${assessmentOnly?"AND json_extract(n.payload,'$.assessmentAllowed')=1":''} ${category?"AND COALESCE(json_extract(n.payload,'$.category'),c.category)=?":''}`);
    const newer=this.newerNotes();
    const scores=new Map<string,number>();let asked:string|undefined;
    for(const words of queries){
      const rows=(select.all(...(category?[match(words),category]:[match(words)])) as {path:string;score:number}[])
        .map(r=>({path:r.path,note:this.cache.get(r.path)!.note,score:r.score}))
        .filter(r=>!allow||allow(r.note))
        .map(r=>({...r,score:-r.score*attention(r.note,(newer.get(r.path)??[]).some(x=>x.replaces))}))
        .sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path));
      asked??=rows[0]?.path;
      // Phrasings are combined by position, so a long one cannot dominate.
      rows.forEach((r,i)=>scores.set(r.path,(scores.get(r.path)??0)+1/(3+i)));
    }
    const order=[...scores].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))
      .map(([path])=>path);
    // Other phrasings may add notes above the best match for the question as it
    // was asked, but never bury it.
    const at=asked===undefined?-1:order.indexOf(asked);
    if(at>2){order.splice(at,1);order.splice(2,0,asked!);}
    // The move budget ends the loop even if two notes claim to update each other.
    for(let i=0,moves=0;i<order.length;i++){
      // Only close neighbours move, so a weak match cannot ride on an old note.
      const later=newer.get(order[i]);
      if(!later)continue;
      const at=order.slice(i+1,i+6).findIndex(path=>later.some(x=>x.path===path))+i+1;
      if(at>i&&moves++<order.length){const [path]=order.splice(at,1);order.splice(i,0,path);i--;}
    }
    return order.map(path=>({note:this.cache.get(path)!.note,newer:(newer.get(path)??[]).filter(x=>!allow||allow(this.cache.get(x.path)!.note))}));
  }
  // Adds the part of each note that matches, and which words it lacks.
  present(ranked:RankedNote[],phrasings:string[],size:number):SearchHit[] {
    const queries=phrasings.map(queryWords).filter(words=>words.length),all=[...new Set(queries.flat())];
    if(!ranked.length||!all.length)return [];
    const holds=new Map(all.map(word=>[word,new Set((this.db.prepare('SELECT path FROM note_fts WHERE note_fts MATCH ?').all(ownWords('"'+word+'"')) as {path:string}[]).map(r=>r.path))]));
    const marked=new Map((this.db.prepare(`SELECT path,highlight(note_fts,2,char(1),char(2)) AS body FROM note_fts
      WHERE note_fts MATCH ? AND path IN (SELECT value FROM json_each(?))`).all(matchAny(all),JSON.stringify(ranked.map(r=>r.note.path))) as {path:string;body:string}[]).map(r=>[r.path,r.body]));
    return ranked.map(({note,newer})=>{
      const body=passageFrom(marked.get(note.path)??note.body,size);
      const coverage=queries.map(words=>{const missing=words.filter(w=>!holds.get(w)!.has(note.path));return {missing,matched:1-missing.length/words.length};})
        .sort((a,b)=>b.matched-a.matched)[0];
      return {...note,body,markdown:'',truncated:body!==note.body,matched:Math.round(coverage.matched*100)/100,missing:coverage.missing,newer};
    });
  }
  private newerNotes(){
    const found=new Map<string,Map<string,SearchHit['newer'][number]>>();
    const add=(older:string,by:string,replaces:boolean)=>{
      const old=this.cache.get(older)?.note,next=this.cache.get(by)?.note;
      if(!old||!next||(old.asOf&&next.asOf&&next.asOf<old.asOf))return;
      const list=found.get(older)??new Map();found.set(older,list);
      list.set(by,{path:by,title:next.title,...(next.asOf?{asOf:next.asOf}:{}),replaces:replaces||!!list.get(by)?.replaces});
    };
    for(const {note:n} of this.cache.values()){
      for(const old of n.replaces??[])add(old,n.path,true);
      for(const by of n.replacedBy??[])add(n.path,by,true);
      for(const old of n.updates??[])add(old,n.path,false);
      for(const by of n.updatedBy??[])add(n.path,by,false);
    }
    return new Map([...found].map(([path,list])=>[path,[...list.values()]]));
  }
}
export type RankedNote={note:Note;newer:SearchHit['newer']};
const matchAny=(words:string[])=>words.map(w=>'"'+w+'"').join(' OR ');
const relationKey=(n:Note)=>JSON.stringify([n.replaces??[],n.replacedBy??[],n.updates??[],n.updatedBy??[]]);
