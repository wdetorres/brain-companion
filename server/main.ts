import { migrateServiceLedger } from './upgrade-ledger.ts';
import { startMemoryRuntime, startSearchCheck } from './memory-runtime.ts';
import { protectUpgrade, inventory } from './migration.ts';
import { intakePolicySchema } from './policy.ts';
import { validateRuntimeConfig, authConfig } from './config.ts';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { BrainStore } from './store.ts';
import { createJevJudge, createRecallJudge, createConnectionJudge, createWriteAssessor } from './jev.ts';
import { createHandler } from './http.ts';
import { json, createAuthService } from './auth.ts';
import { scheduleSync } from './runtime.ts';
import { createSecurityGuard } from './security-guard.ts';

const port = Number(process.env.PORT || 3000);
const origin = validateRuntimeConfig(process.env);
const authSettings = authConfig(process.env, origin);
const bridgeKey = process.env.BRAIN_BRIDGE_KEY;
const live = !!authSettings;
process.umask(0o077);
const statePath = resolve(process.env.STATE_PATH || 'data/state');
if(live){mkdirSync(statePath,{recursive:true,mode:0o700});chmodSync(statePath,0o700);}
const vault=resolve(process.env.VAULT_PATH || 'data/vault');
const intakePolicy=process.env.BRAIN_INTAKE_POLICY ? intakePolicySchema.parse(JSON.parse(process.env.BRAIN_INTAKE_POLICY)) : undefined;
const allowPrivateSynthesis=process.env.BRAIN_ALLOW_PRIVATE_SYNTHESIS==='true';
const upgrade=process.env.BRAIN_UPGRADE_SNAPSHOT;
if(live && upgrade){
  try{
    const result=await protectUpgrade(vault,statePath,upgrade);
    if(!result||result.databases!==2||!result.files)throw Error('Existing service snapshot incomplete');
    console.info(JSON.stringify({event:'brain_backup_verified',...result}));
    if(process.env.BRAIN_RECONCILE_SNAPSHOT===upgrade){
      const summary=migrateServiceLedger(statePath,vault,upgrade);
      console.info(JSON.stringify({event:'brain_migration',...summary}));
    }
  }catch{throw Error('Upgrade verification failed before service startup. Check the snapshot and reconciliation state.');}
}
const authDb = live ? new DatabaseSync(resolve(statePath,'auth.sqlite')) : undefined;
const auth = authSettings && authDb ? await createAuthService(authDb, authSettings) : undefined;
const accepted = (process.env.AUTO_ACCEPT || '').split(',').filter(Boolean);
if (accepted.some(v => !['new', 'update', 'promote'].includes(v))) throw Error('AUTO_ACCEPT supports only new,update,promote');
const writeMode=process.env.BRAIN_WRITE_MODE||'direct';
if(writeMode!=='direct'&&writeMode!=='inbox-first')throw Error('BRAIN_WRITE_MODE supports only direct or inbox-first');
const allowPrivatePersonalStorage=process.env.BRAIN_ALLOW_PRIVATE_PERSONAL_STORAGE==='true';
const store = live ? new BrainStore({ vault, intakePolicy, allowPrivateSynthesis, privateScopes:process.env.BRAIN_PRIVATE_SCOPES?.split(',').map(s=>s.trim()), data: resolve(process.env.STATE_PATH || 'data/state'), judge: createJevJudge(process.env.JEV_API_KEY || '', process.env.JEV_MODEL || 'jev-latest'), writeAssessor:createWriteAssessor(process.env.JEV_API_KEY,process.env.JEV_MODEL), recallJudge: createRecallJudge(process.env.JEV_API_KEY, process.env.JEV_MODEL), connectionJudge: createConnectionJudge(process.env.JEV_API_KEY, process.env.JEV_MODEL), accept: accepted,writeMode,allowPrivatePersonalStorage }) : undefined;
if(store && upgrade)console.info(JSON.stringify({event:'brain_inventory',...inventory(store.db)}));
const stopMemory=store?await startMemoryRuntime(store,process.env,authDb):async()=>{};
const stopSearchCheck=store?startSearchCheck(store):async()=>{};
const security = createSecurityGuard({report: summary => console.info(JSON.stringify(summary))});
const securityTimer = live ? setInterval(security.flush,60_000).unref() : undefined;
const handle = store && auth ? createHandler(store, { auth, bridgeKey, security }) : async () => json({ error: 'The private brain service is not configured yet.' }, 503);
const stopSync = store && process.env.SYNC_ENABLED === 'true' ? scheduleSync(store, Math.max(10000, Number(process.env.SYNC_INTERVAL_MS) || 30000)) : () => {};
const dist = resolve('dist');
const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', origin);
    if (!['GET', 'HEAD', 'POST', 'DELETE', 'OPTIONS'].includes(req.method || 'GET')) { res.writeHead(405); res.end(); return; }
    if (/^\/(api\/|mcp(?:\/|$)|oauth\/|\.well-known\/|healthz$)/.test(url.pathname)) {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 300000) { res.writeHead(413); res.end(); return; } chunks.push(bytes); }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
      const request = new Request(new URL(url.pathname + url.search, origin), { method: req.method, headers, body: !['GET', 'HEAD'].includes(req.method || 'GET') ? Buffer.concat(chunks).toString('utf8') : undefined });
      const response = await handle(request);
      res.statusCode = response.status;
      for (const [name, value] of response.headers) if (name !== 'set-cookie') res.setHeader(name, value);
      const cookies = response.headers.getSetCookie(); if (cookies.length) res.setHeader('Set-Cookie', cookies);
      if (req.method !== 'HEAD' && response.body) for await (const chunk of response.body as any) { if (res.destroyed) break; res.write(Buffer.from(chunk)); }
      res.end(); return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    const asset = url.pathname.startsWith('/assets/') || url.pathname === '/favicon.svg';
    const path = asset ? resolve(dist, '.' + decodeURIComponent(url.pathname)) : resolve(dist, /^\/docs\/?$/.test(url.pathname) ? 'docs.html' : 'index.html');
    if (!path.startsWith(dist + '/')) { res.writeHead(404); res.end(); return; }
    const bytes = await readFile(path);
    res.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  } catch { if (!res.headersSent) res.writeHead(404); res.end(); }
});
server.requestTimeout = 30000;
server.headersTimeout = 15000;
server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Brain listening on port ${port}; ${live ? 'private API enabled' : 'demo only at /demo'}`));
async function shutdown() { stopSync(); await stopMemory(); await stopSearchCheck(); if(securityTimer)clearInterval(securityTimer); server.close(() => { security.flush(); if (store) void store.exclusive(async () => { store.close(); authDb?.close(); }); }); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
