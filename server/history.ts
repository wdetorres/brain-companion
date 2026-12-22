import type { DatabaseSync } from 'node:sqlite';
import type { Note } from '../src/shared.ts';
import {managedNote, type IntakePolicy, type Principal} from './policy.ts';

// IDs survive a reindex and a restart. Historical paths stay available as
// citations. The original notes and operation journal are never modified.
export function registerHistory(db:DatabaseSync){
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_history(path TEXT PRIMARY KEY, id TEXT UNIQUE DEFAULT ('v_'||lower(hex(randomblob(16)))));
    INSERT OR IGNORE INTO memory_history(path) SELECT path FROM note_index;
    CREATE TRIGGER IF NOT EXISTS memory_index_added AFTER INSERT ON note_index BEGIN
      INSERT INTO memory_history(path) SELECT new.path WHERE NOT EXISTS(SELECT 1 FROM memory_history WHERE path=new.path);
      UPDATE memory_epoch SET epoch=epoch+1;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_index_removed AFTER DELETE ON note_index BEGIN UPDATE memory_epoch SET epoch=epoch+1; END;
  `);
}

export function historyAllowed(p:Principal,policy:IntakePolicy){
  // This permission explicitly covers the entire pre-existing personal vault.
  return p.userId===policy.ownerId&&policy.vaultReaders?.includes(p.clientId)&&
    policy.grants.some(g=>g.clientId===p.clientId&&g.profile==='v2'&&g.actions.includes('read'));
}
function historical(row:Record<string,unknown>){
  const note=JSON.parse(String(row.payload)) as Note;
  if(managedNote(note))return;
  return {memoryId:String(row.id),status:'historical',path:note.path,revision:note.revision,
    scope:note.privacy?.scope,text:note.markdown,sources:note.sources};
}
export function findHistory(db:DatabaseSync,ref:{memoryId?:string;path?:string}){
  const row=db.prepare('SELECT h.id,n.payload FROM memory_history h JOIN note_index n USING(path) WHERE h.id=? OR n.path=?')
    .get(ref.memoryId??null,ref.path??null);
  if(row)return historical(row);
}
export function* searchHistory(db:DatabaseSync,match:string,scope?:string){
  const rows=db.prepare(`SELECT h.id,n.payload FROM note_fts f JOIN note_index n ON f.path=n.path
    JOIN memory_history h ON n.path=h.path WHERE note_fts MATCH ? ORDER BY bm25(note_fts,0,5,1),n.path`).iterate(match);
  for(const row of rows){
    const note=historical(row);
    if(note&&(!scope||note.scope===scope))yield note;
  }
}
