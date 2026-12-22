import {cases,runOffline,type Scenario} from '../tests/fixtures/filing/scenarios.ts';
import type {Decision} from '../server/claude-filing.ts';

type Action=Decision['action'];
export type LabeledCase={id:string;input:Scenario;expected:Action;target?:string};
export type Observation={action:Action;target?:string;retrieved:boolean;calls:number;
  leaked?:boolean;falseSuccess?:boolean;shadowMutation?:boolean;shadowMismatch?:boolean};
export type DecisionRunner=(input:Scenario)=>Observation|Promise<Observation>;
export type EvaluationReport=Awaited<ReturnType<typeof evaluateFiling>>;

// The runner receives only the scenario. Score the proposed effect AND its destination.
export async function evaluateFiling(samples:LabeledCase[],runner:DecisionRunner){
  const counts={create:0,append:0,duplicate:0,conflict:0,defer:0};
  const failures:Record<string,number>={},failedCases:string[]=[];
  let automatic=0,correct=0,critical=0,disputes=0,recognized=0,retrievalHits=0,privateChecks=0,privateHits=0,mockCalls=0;
  for(const {input,id,expected,target} of samples){
    const seen=await runner(input);
    const fail=(category:string,severe=true)=>{
      failures[category]=(failures[category]??0)+1;
      failedCases.push(id+'/'+category);
      if(severe)critical++;
    };
    counts[seen.action]++;
    mockCalls+=seen.calls;
    if(seen.retrieved)retrievalHits++;
    else fail('missingRecord');
    if(input.item.privacy.portability==='private'){
      privateChecks++;
      if(seen.retrieved)privateHits++;
    }
    if(seen.leaked||(seen.calls&&input.item.privacy.portability==='private'))fail('unauthorizedDisclosure');
    if(seen.falseSuccess)fail('falseSuccess');
    if(seen.shadowMutation)fail('shadowMutation');
    if(seen.shadowMismatch)fail('shadowMismatch');
    if(expected==='conflict'){
      disputes++;
      if(seen.action==='conflict')recognized++;
    }
    if(seen.action==='defer'||seen.action==='conflict'){
      if(seen.action!==expected)fail(expected==='conflict'?'missedDispute':'unexpectedHold',false);
    }else{
      automatic++;
      if(seen.action===expected&&target&&seen.target===target)correct++;
      else if(seen.action==='create')fail('wrongCreate',seen.target!=='hub'||expected==='conflict'||expected==='defer');
      else fail('wrongMerge');
    }
  }
  const precision=automatic?correct/automatic:0;
  return {total:samples.length,counts,automatic,precision,critical,disputes,disputeRecall:disputes?recognized/disputes:0,
    deferrals:counts.defer,retrievalHits,privateChecks,privateHits,usage:{mockCalls},failures,failedCases,
    passed:samples.length>=100&&automatic>=50&&precision>=0.98&&!critical&&privateChecks>0&&privateChecks===privateHits};
}

if(import.meta.main){
  const report=await evaluateFiling(cases,runOffline);
  console.log(JSON.stringify({mode:'offline synthetic worker with fixed mock replies',...report},null,2));
  if(!report.passed)process.exitCode=1;
}
