import test from 'node:test';
import assert from 'node:assert/strict';
import { createSecurityGuard } from '../server/security-guard.ts';

test('registration burst limit does not throttle token refresh, MCP, or health', () => {
 let now=0;
 const guard=createSecurityGuard({now:()=>now,report:()=>{}});
 for(let i=0;i<30;i++) assert.equal(guard.retryAfter('/api/auth/oauth2/register','POST'),0);
 assert.equal(guard.retryAfter('/api/auth/oauth2/register','POST'),60);
 for(const path of ['/api/auth/oauth2/token','/mcp','/healthz']) assert.equal(guard.retryAfter(path,'POST'),0);
 now=59001;
 assert.equal(guard.retryAfter('/api/auth/oauth2/register','POST'),1);
 now=60000;
 assert.equal(guard.retryAfter('/api/auth/oauth2/register','POST'),0);
});

test('security reports contain bounded counts, not client-controlled details', () => {
 let now=0;
 const reports: object[]=[];
 const guard=createSecurityGuard({now:()=>now,report:event=>reports.push(event)});
 guard.observe('/api/auth/oauth2/register',201);
 for(let i=0;i<20;i++) guard.observe('/mcp',401);
 guard.observe('/mcp',200);
 guard.observe('/api/auth/callback/google',303);
 guard.observe('/api/other-sensitive-path',403);
 guard.observe('/api/auth/oauth2/token',429);
 guard.flush();
 guard.flush();
 assert.deepEqual(reports,[{event:'brain_security',counts:{oauth_registration_accepted:1,mcp_auth_rejected:20,oauth_rate_limited:1}}]);
 now=60000;
 guard.observe('/mcp',403);
 guard.flush();
 assert.deepEqual(reports[1],{event:'brain_security',counts:{mcp_auth_rejected:1}});
});
