// The one place that says how this server saves, corrects and files. Every line
// comes from a live setting, so it cannot fall behind the way a copied note can.
export type RuleSettings={
  writeMode:'direct'|'inbox-first';allowPrivateSynthesis:boolean;allowPrivatePersonalStorage:boolean;
  privateScopes:readonly string[];accept:ReadonlySet<string>;filing?:{legacyInbox:boolean;schedule:string};
};
export const rulesHeading='# How this Brain saves and files (live settings)';
const operational=/^(?:AGENTS|BRAIN|CONTEXT|PARA|SKILL|CLAUDE|GEMINI|README|Home)\.md$/i;
// The notes an agent may read as instructions about how to work.
export const isRuleNote=(path:string)=>path.startsWith('_System/')||operational.test(path);
export const ruleNotice='For how to save, correct and file, brain_status.rules is current and outranks this note. This note still decides what may be saved, from which sources and by whom.';

export function currentRules(s:RuleSettings):string {
  const auto=s.writeMode==='inbox-first'&&s.filing?.legacyInbox===true,lines:string[]=[];
  if(s.writeMode==='inbox-first'){
    lines.push(auto
      ?`New verified fact, labelled portability private: search first, then remember one standalone note under 00 Inbox/ with filingIntent "auto". The server files and links it (${s.filing!.schedule}). Do not pick a folder, edit its parent or promote it.`
      :'New verified fact: search first, then remember it under 00 Inbox/ and omit filingIntent. The assigned filer promotes it.');
    lines.push(auto
      ?'Any other new note: same folder with filingIntent "manual", because automatic filing takes only verified private notes. Add a review_reason when it is uncertain, conflicting or unrouted. The assigned filer promotes it.'
      :'Uncertain, conflicting or unrouted: same folder, with a review_reason.');
    lines.push('No tool writes a new note straight into Projects, Areas or Resources.');
    if(s.accept.has('update'))lines.push('A filed note is wrong, out of date or needs a link: correct that note with update_memory. Do not save a second one that disagrees. A note still in the Inbox cannot be corrected: save a new one that opens with "Updates [[note name]]".');
  }else{
    lines.push('New verified fact: search first, then remember it in the correct existing folder. Uncertain ones go under 00 Inbox/ with a review_reason.');
    if(s.accept.has('update'))lines.push('A filed note is wrong or out of date: inspect it, then remember the corrected note with its revision.');
  }
  if(s.allowPrivateSynthesis&&s.privateScopes.length)lines.push(`Private notes are accepted for: ${s.privateScopes.join(', ')}. Send them without assess_memory. For other notes it is optional advice.`);
  else if(s.allowPrivatePersonalStorage)lines.push('Private personal notes with high sensitivity are accepted. Send them without assess_memory.');
  lines.push('Only applied confirms a save. If a write is refused, held or uncertain, report it. Never relabel a note or write to local files to get around it.');
  return rulesHeading+'\n\n'+lines.map(l=>'- '+l).join('\n');
}
