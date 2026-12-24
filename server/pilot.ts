import type {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {intakePolicySchema,type Principal} from './policy.ts';
import type {BrainStore} from './store.ts';

const configuration=z.object({
  version:z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/),
  sources:z.array(z.string()).min(1),
  // One independently approved namespace for the optional model pilot.
  external:z.object({source:z.string().startsWith('https://'),scope:z.string()}).strict().optional()
}).strict();

// Freeze the existing single-owner client cohort once per explicit version.
// Consent is independently required on every later read, write and dispatch.
// Do not silently enroll a new registration or authorize it by a display name.
// An optional cohort name takes a fresh snapshot under the same policy version,
// so in-flight plans stay valid. Removing it restores the earlier cohort.
const cohortName=z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/);
export function pilotPolicy(store:BrainStore,auth:DatabaseSync,raw:string,cohortOverride?:string){
  const {version,sources,external}=configuration.parse(JSON.parse(raw));
  const cohortKey=cohortOverride===undefined||cohortOverride===''?version:version+'#'+cohortName.parse(cohortOverride);
  if(!store.allowPrivateSynthesis||store.intakePolicy||!store.privateScopes.length)throw Error('Pilot requires trusted private intake');
  const subjects=auth.prepare("SELECT DISTINCT a.userId FROM account a JOIN brainOwner o ON o.subject=a.accountId WHERE a.providerId='google'").all();
  if(subjects.length!==1||!subjects[0].userId)throw Error('Missing owner');
  const ownerId=String(subjects[0].userId);
  const clients=auth.prepare(`SELECT DISTINCT c.clientId FROM oauthConsent c JOIN brainClientUse u ON u.clientId=c.clientId
    WHERE c.userId=? AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(c.scopes) THEN c.scopes ELSE '[]' END) WHERE value='brain')`);
  const key='pilot:'+cohortKey,prev=store.db.prepare('SELECT value FROM metadata WHERE key=?').get(key);
  const cohort=prev?z.array(z.string()).parse(JSON.parse(String(prev.value))):clients.all(ownerId).map(x=>String(x.clientId));
  const active=(p:Principal)=>p.userId===ownerId&&cohort.includes(p.clientId)&&clients.all(ownerId).some(r=>r.clientId===p.clientId);
  if(external&&!store.privateScopes.includes(external.scope))throw Error('External pilot outside active scope');
  const grants=cohort.flatMap(clientId=>{
    const common={clientId,content:'approved_synthesis',profile:'v2'};
    return [{...common,scopes:store.privateScopes,sources,actions:['inbox','read','file']},
      ...(external?[{...common,scopes:[external.scope],sources:[external.source],actions:['inbox','read','file','claude']}]:[])];
  });
  const policy=intakePolicySchema.parse({version,ownerId,vaultReaders:cohort,grants});
  if(!prev)store.db.prepare('INSERT INTO metadata VALUES(?,?)').run(key,JSON.stringify(cohort));
  return {policy,active};
}
