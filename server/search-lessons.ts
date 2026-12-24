import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';

// A lesson pairs a question, as someone first asked it, with the note that
// answered it. Its words lead to that note in an index of their own, so the same question in
// similar words finds it next time, and it doubles as a nightly test question.
// Lessons live only in the server database: they never change a note and are
// never sent to an outside model.
export type Lesson={id:string;question:string;path:string;created:string;rank:number|null;plain:number|null;checked:string|null};
export type SearchCheck={at:string;questions:number;first:number;topFive:number;withoutLessons:{first:number;topFive:number}};
export const maxLessons=300;
export const maxPerNote=10;
// Letter case and Unicode form do not make a different question.
const keyOf=(question:string)=>question.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
const nameOf=(path:string)=>path.split('/').pop()!;

export class SearchLessons {
  private db:DatabaseSync;
  // Whether the lesson index is behind the lessons or the note paths.
  private behind=true;
  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS search_lessons(id TEXT PRIMARY KEY,key TEXT NOT NULL UNIQUE,question TEXT NOT NULL,path TEXT NOT NULL,
      actor TEXT NOT NULL,created TEXT NOT NULL,rank INTEGER,plain INTEGER,checked TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS search_lessons_fts USING fts5(path UNINDEXED,words,tokenize='porter unicode61')`);
  }
  all():Lesson[]{return this.db.prepare('SELECT id,question,path,created,rank,plain,checked FROM search_lessons ORDER BY created,rowid').all() as Lesson[];}
  find(question:string){return this.db.prepare('SELECT id,question,path,created,rank,plain,checked FROM search_lessons WHERE key=?').get(keyOf(question)) as Lesson|undefined;}
  // One question has one answer: teaching it again moves it to the new note.
  teach(question:string,path:string,actor:string):Lesson {
    const known=this.find(question);
    if(known?.path!==path){
      const now=new Date().toISOString();
      if(known)this.db.prepare('UPDATE search_lessons SET path=?,actor=?,created=?,rank=NULL,plain=NULL,checked=NULL WHERE id=?').run(path,actor,now,known.id);
      else this.db.prepare('INSERT INTO search_lessons(id,key,question,path,actor,created) VALUES(?,?,?,?,?,?)').run(randomUUID(),keyOf(question),question,path,actor,now);
      // The oldest lessons make room, first for this note, then overall.
      this.db.prepare('DELETE FROM search_lessons WHERE path=? AND id NOT IN (SELECT id FROM search_lessons WHERE path=? ORDER BY created DESC,rowid DESC LIMIT ?)').run(path,path,maxPerNote);
      this.db.prepare('DELETE FROM search_lessons WHERE id NOT IN (SELECT id FROM search_lessons ORDER BY created DESC,rowid DESC LIMIT ?)').run(maxLessons);
      this.behind=true;
    }
    return this.find(question)!;
  }
  forget(question:string):boolean {
    const gone=this.db.prepare('DELETE FROM search_lessons WHERE key=?').run(keyOf(question)).changes>0;
    if(gone)this.behind=true;
    return gone;
  }
  // Filing moves notes between folders. A lesson follows its note by file name
  // when exactly one note still has that name, and waits when none does.
  apply(notes:ReadonlyMap<string,unknown>,moved:boolean){
    if(!moved&&!this.behind)return;
    this.db.exec('DELETE FROM search_lessons_fts');
    const add=this.db.prepare('INSERT INTO search_lessons_fts(path,words) VALUES(?,?)');
    let names:Map<string,string|null>|undefined;
    for(const lesson of this.all()){
      let path:string|null|undefined=notes.has(lesson.path)?lesson.path:undefined;
      if(!path){
        if(!names){names=new Map();for(const p of notes.keys()){const name=nameOf(p);names.set(name,names.has(name)?null:p);}}
        path=names.get(nameOf(lesson.path));
        if(path)this.db.prepare('UPDATE search_lessons SET path=? WHERE id=?').run(path,lesson.id);
      }
      if(path)add.run(path,lesson.question);
    }
    this.behind=false;
  }
  // After a failed index refresh.
  reset(){this.behind=true;}
  // The notes that some past question with this word led to.
  matching(word:string):string[]{
    return [...new Set((this.db.prepare('SELECT path FROM search_lessons_fts WHERE search_lessons_fts MATCH ?').all('"'+word+'"') as {path:string}[]).map(r=>r.path))];
  }
  record(id:string,rank:number|null,plain:number|null,at:string){
    this.db.prepare('UPDATE search_lessons SET rank=?,plain=?,checked=? WHERE id=?').run(rank,plain,at,id);
  }
}
