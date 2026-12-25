import type {Note,Source} from '../src/shared.ts';

type Correction={edits:{find:string;replace:string}[];newer?:string;reason:string;source:Source;at:Date};
export const localDay=(at:Date)=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Manila',dateStyle:'short'}).format(at);
const wordsOf=(text:string)=>text.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[];
// Share of a note's words that an edit would drop, wherever they stood.
function lost(before:string,after:string):number {
  const left=new Map<string,number>(),words=wordsOf(before);
  for(const w of wordsOf(after))left.set(w,(left.get(w)??0)+1);
  let gone=0;
  for(const w of words){const n=left.get(w)??0;if(n)left.set(w,n-1);else gone++;}
  return words.length?gone/words.length:0;
}
const lineOf=(text:string)=>text.replace(/\s+/g,' ').trim();

// Sets one top-level front matter field and leaves every other byte alone.
function withField(header:string,name:string,value:string):string {
  if(!header)return `---\n${name}: ${value}\n---\n`;
  const nl=header.includes('\r\n')?'\r\n':'\n',lines=header.split(/\r?\n/);
  const end=lines.indexOf('---',1),at=lines.findIndex((l,i)=>i<end&&new RegExp(`^(["']?)${name}\\1\\s*:`).test(l));
  if(at<0){lines.splice(end,0,`${name}: ${value}`);return lines.join(nl);}
  let next=at+1;while(next<end&&/^(?:\s|-\s)/.test(lines[next]))next++;
  lines.splice(at,next-at,`${name}: ${value}`);
  return lines.join(nl);
}
// Adds one dated line to the note's Changes list, starting it when absent.
function withChange(body:string,entry:string):string {
  const lines=body.trimEnd().split('\n');
  // Lines inside a code fence are examples, never the note's own list.
  let fence='';
  const code=lines.map(line=>{
    const mark=line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if(!mark)return !!fence;
    if(!fence)fence=mark;else if(mark[0]===fence[0]&&mark.length>=fence.length)fence='';
    return true;
  });
  const head=lines.findIndex((l,i)=>!code[i]&&/^## Changes\s*$/.test(l));
  if(head<0)return lines.join('\n')+'\n\n## Changes\n'+entry+'\n';
  let last=head;
  for(let i=head+1;i<lines.length&&(code[i]||!/^#{1,6}\s/.test(lines[i]));i++){
    // An entry keeps its indented details, also after a blank line, and any
    // text that runs on directly below it.
    const item=!code[i]&&/^[-*+]\s/.test(lines[i]),detail=last>head&&(/^\s+\S/.test(lines[i])||(!!lines[i].trim()&&last===i-1));
    if(item||detail)last=i;
  }
  lines.splice(last+1,0,entry);
  return lines.join('\n')+'\n';
}
export function correctedMarkdown(note:Note,change:Correction):string {
  let header=note.markdown.slice(0,note.markdown.length-note.body.length),body=note.body;
  for(const [i,{find,replace}] of change.edits.entries()){
    const at=body.indexOf(find);
    if(at<0)throw Error(`Edit ${i+1}: the text to find is not in the note body`);
    if(body.indexOf(find,at+1)>=0)throw Error(`Edit ${i+1}: the text to find appears more than once; include more of the line`);
    if(find===replace)throw Error(`Edit ${i+1} changes nothing`);
    body=body.slice(0,at)+replace+body.slice(at+find.length);
  }
  if(note.body.length>400&&lost(note.body,body)>.5)throw Error('This would remove more than half of the note. Make smaller edits, or set supersededBy to the note that replaces it');
  const day=localDay(change.at);
  const title=lineOf(change.source.title).replace(/[\[\]]/g,''),uri=change.source.uri.replace(/\(/g,'%28').replace(/\)/g,'%29');
  body=withChange(body,`- ${day}: ${lineOf(change.reason)} ([${title}](${uri}))`);
  header=withField(header,'updated',day);
  if(change.newer)header=withField(header,'superseded_by',`"[[${change.newer.replace(/\.md$/,'')}]]"`);
  return header+body;
}
