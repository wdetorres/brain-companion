const registrationPath='/api/auth/oauth2/register';
const periodMs=60_000;
const maxRegistrations=30;
type Counter='mcp_auth_rejected'|'oauth_registration_accepted'|'oauth_registration_rejected'|'oauth_rate_limited';
type Summary={event:'brain_security';counts:Partial<Record<Counter,number>>};

export function createSecurityGuard({now=Date.now,report=()=>{}}:{now?:()=>number;report?:(event:Summary)=>void}={}){
  const registrations:number[]=[];
  let counts:Summary['counts']={};
  function retryAfter(path:string,method:string){
    if(path!==registrationPath||method!=='POST')return 0;
    const time=now();
    while(registrations.length&&registrations[0]!<=time-periodMs)registrations.shift();
    if(registrations.length>=maxRegistrations)return Math.ceil((registrations[0]!+periodMs-time)/1000);
    registrations.push(time);return 0;
  }
  function observe(path:string,status:number){
    let counter:Counter|undefined;
    if(path==='/mcp'&&(status===401||status===403))counter='mcp_auth_rejected';
    if(path===registrationPath&&status>=200&&status<300)counter='oauth_registration_accepted';
    if(path===registrationPath&&status>=400&&status<500&&status!==429)counter='oauth_registration_rejected';
    if((path.startsWith('/api/auth/oauth2/')||path==='/api/auth/sign-in/social')&&status===429)counter='oauth_rate_limited';
    if(counter)counts[counter]=(counts[counter]??0)+1;
  }
  function flush(){
    if(!Object.keys(counts).length)return;
    const summary:Summary={event:'brain_security',counts};counts={};report(summary);
  }
  return {retryAfter,observe,flush};
}

export type SecurityGuard=ReturnType<typeof createSecurityGuard>;
