import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';

// A lesson pairs a question, as someone first asked it, with the note that
// answered it. Its words are indexed beside that note, so the same question in
// similar words finds it next time, and it doubles as a nightly test question.
// Lessons live only in the server database: they never change a note and are
// never sent to an outside model.
export type Lesson={id:string;question:string;path:string;created:string;rank:number|null;plain:number|null;checked:string|null};
export type SearchCheck={at:string;questions:number;first:number;topFive:number;withoutLessons:{first:number;topFive:number}};
export const maxLessons=300;
export const maxPerNote=10;
const nameOf=(path:string)=>path.split('/').pop()!;

export class SearchLessons {
  private db:DatabaseSync;
  // Grows with every change, so the index knows when to apply lessons again.
  version=0;
  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS search_lessons(id TEXT PRIMARY KEY,question TEXT NOT NULL UNIQUE COLLATE NOCASE,path TEXT NOT NULL,
      actor TEXT NOT NULL,created TEXT NOT NULL,rank INTEGER,plain INTEGER,checked TEXT)`);
  }
  all():Lesson[]{return this.db.prepare('SELECT id,question,path,created,rank,plain,checked FROM search_lessons ORDER BY created,rowid').all() as Lesson[];}
  // One question has one answer: teaching it again moves it to the new note.
  teach(question:string,path:string,actor:string):Lesson {
    const known=this.db.prepare('SELECT id,path FROM search_lessons WHERE question=?').get(question) as {id:string;path:string}|undefined;
    if(known?.path!==path){
      const now=new Date().toISOString();
      if(known)this.db.prepare('UPDATE search_lessons SET path=?,actor=?,created=?,rank=NULL,plain=NULL,checked=NULL WHERE id=?').run(path,actor,now,known.id);
      else this.db.prepare('INSERT INTO search_lessons(id,question,path,actor,created) VALUES(?,?,?,?,?)').run(randomUUID(),question,path,actor,now);
      // The oldest lessons make room, first for this note, then overall.
      this.db.prepare('DELETE FROM search_lessons WHERE path=? AND id NOT IN (SELECT id FROM search_lessons WHERE path=? ORDER BY created DESC,rowid DESC LIMIT ?)').run(path,path,maxPerNote);
      this.db.prepare('DELETE FROM search_lessons WHERE id NOT IN (SELECT id FROM search_lessons ORDER BY created DESC,rowid DESC LIMIT ?)').run(maxLessons);
      this.version++;
    }
    return this.all().find(l=>l.question.toLowerCase()===question.toLowerCase())!;
  }
  forget(question:string):boolean {
    const gone=this.db.prepare('DELETE FROM search_lessons WHERE question=?').run(question).changes>0;
    if(gone)this.version++;
    return gone;
  }
  // Filing moves notes between folders. A lesson follows its note by file name
  // when exactly one note still has that name, and waits when none does.
  resolve(present:(path:string)=>boolean,paths:()=>Iterable<string>):Map<string,string[]> {
    const found=new Map<string,string[]>();let names:Map<string,string|null>|undefined;
    for(const lesson of this.all()){
      let path:string|null|undefined=present(lesson.path)?lesson.path:undefined;
      if(!path){
        if(!names){names=new Map();for(const p of paths()){const name=nameOf(p);names.set(name,names.has(name)?null:p);}}
        path=names.get(nameOf(lesson.path));
        if(path)this.db.prepare('UPDATE search_lessons SET path=? WHERE id=?').run(path,lesson.id);
      }
      if(path)found.set(path,[...found.get(path)??[],lesson.question]);
    }
    return found;
  }
  record(id:string,rank:number|null,plain:number|null,at:string){
    this.db.prepare('UPDATE search_lessons SET rank=?,plain=?,checked=? WHERE id=?').run(rank,plain,at,id);
  }
}
