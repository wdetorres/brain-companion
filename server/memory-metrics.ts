import type {DatabaseSync} from 'node:sqlite';

// Aggregate state for the private operator, without source identifiers or text.
export function memoryMetrics(db:DatabaseSync,now=Date.now()){
  const row=db.prepare(`SELECT count(*) AS records,
    count(*) FILTER(WHERE status='recorded') AS materializing,
    count(*) FILTER(WHERE status='inbox') AS unfiled,
    count(*) FILTER(WHERE filing IN ('changed','needs_owner')) AS review,
    count(*) FILTER(WHERE filing='partial') AS partial,
    min(created) FILTER(WHERE filing IN ('queued','retry','partial','materialize') AND retry<=?) AS oldest
    FROM memory_entries`).get(now)!;
  const oldestHours=row.oldest==null?0:Math.max(0,(now-Number(row.oldest))/3600000);
  const {oldest,...counts}=row;
  return {...counts,oldestHours};
}
export function recordPressure(db:DatabaseSync,owner:string,day:string){
  const metrics=memoryMetrics(db);
  db.exec('CREATE TABLE IF NOT EXISTS filing_pressure(owner TEXT,day TEXT,overdue INTEGER,PRIMARY KEY(owner,day))');
  db.prepare('INSERT OR REPLACE INTO filing_pressure VALUES(?,?,?)').run(owner,day,Number(metrics.oldestHours>36));
  const latest=db.prepare('SELECT overdue FROM filing_pressure WHERE owner=? ORDER BY day DESC LIMIT 2').all(owner);
  return {...metrics,backlogAlert:latest.length===2&&latest.every(r=>r.overdue===1)};
}
