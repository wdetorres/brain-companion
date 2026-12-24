import type { Note, RememberInput } from '../src/shared.ts';
import { resolveNoteLink } from '../src/links.ts';
import { folderFor, parseNote, rawLinks } from './vault.ts';
const stop = new Set('the and for with from that this are was have has not into your they their will should would could sources title observedat https markdown what which when where does how can who about'.split(' '));
const terms = (text: string) => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])].filter(t => !stop.has(t));

export function relatedNotes(input: RememberInput, notes: Note[]): Note[] {
  const query = terms(input.path + ' ' + parseNote(input.path,input.markdown,'').body).slice(0, 80);
  const linked = new Set(rawLinks(input.markdown).map(target => resolveNoteLink(notes, input.path, target)).filter(Boolean));
  const corpus = notes.filter(n => n.path !== input.path && n.assessmentAllowed !== false).map(n => ({ n, title: new Set(terms(n.title + ' ' + n.path)), body: new Set(terms(n.body)) }));
  const frequency = new Map(query.map(t => [t, corpus.filter(x => x.body.has(t) || x.title.has(t)).length]));
  return corpus.map(({ n, title, body }) => {
    const overlap = query.reduce((score, t) => score + (title.has(t) ? 4 : body.has(t) ? 1 : 0) * (1 + Math.log((corpus.length + 1) / (1 + (frequency.get(t) || 0)))), 0);
    const connection = linked.has(n.path) || n.links.includes(input.path) ? 20 : 0;
    return { n, score: overlap + connection + (overlap > 0 && n.folder === folderFor(input.path) ? 1 : 0) };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.n.path.localeCompare(b.n.path)).slice(0, 5).map(x => x.n);
}

export function shortlist(query: string, notes: Note[], limit = 8): Note[] {
  const words = terms(query).slice(0, 40);
  return notes.map(n => {
    const title = new Set(terms(n.title)), body = new Set(terms(n.body));
    return { n, score: words.reduce((score, word) => score + (title.has(word) ? 5 : 0) + (body.has(word) ? 1 : 0), 0) };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.n.path.localeCompare(b.n.path)).slice(0, limit).map(x => x.n);
}

// Words that carry no subject. Left in, they let long unrelated notes win.
const common=new Set(`a about after again all also am an and any are as at be been before being but by can could did do does doing done for from get gets getting
  give go going got had has have having he her here his how i if in into is it its just let like many me more most much my need no not now of off on one only or other
  our out over own please she should so some still such tell than that the their them then there these they this those to too under until up us use very was we were
  what whats when where which while who why will with would you your`.split(/\s+/));
export function queryWords(text:string):string[] {
  const words=[...new Set(text.toLowerCase().replace(/['’]s\b/g,'').match(/[\p{L}\p{N}]{2,}/gu)||[])];
  const subject=words.filter(w=>!common.has(w));
  return (subject.length?subject:words).slice(0,40);
}
// Limits an index query to what a note itself says, leaving out the wording
// that past questions taught.
export const ownWords=(match:string)=>'{title body extra} : ('+match+')';
export const titleWords=(path:string)=>path.split('/').pop()!.replace(/\.md$/,'').replace(/[-_]+/g,' ');
// Navigation pages and run logs repeat every subject without answering it.
// Archives stay searchable but should not outrank the live note.
export function attention(n:Note,replaced:boolean):number {
  const system=n.folder==='system'||n.path.startsWith('04 Archives/Brain/')||/^(?:log|home|agents|brain|context|para|claude|skill)\.md$/i.test(n.path);
  return (system?.4:n.index?.5:n.folder==='archives'?.75:1)*(replaced||n.status==='superseded'?.5:1);
}
// Picks the parts of a note that match, from text where \u0001 and \u0002 wrap
// each matching word. Short notes come back whole; longer ones keep their
// opening, the best lines with their heading, and what stands beside them.
export function passageFrom(marked:string,size:number):string {
  const clean=(s:string)=>s.replace(/[\u0001\u0002]/g,'');
  if(clean(marked).length<=size)return clean(marked);
  const hits=(s:string)=>[...s.matchAll(/\u0001([^\u0002]*)\u0002/g)].map(m=>m[1].toLowerCase());
  const counts=new Map<string,number>();
  for(const w of hits(marked))counts.set(w,(counts.get(w)??0)+1);
  const weight=(w:string)=>1/(1+Math.log(counts.get(w)!));
  const lines=marked.split('\n').map(raw=>{
    if(clean(raw).length<=600)return raw;
    // One very long line: keep the stretch around its first match.
    const at=Math.max(0,raw.indexOf('\u0001')-150);
    return (at?'… ':'')+raw.slice(at,at+560)+(at+560<raw.length?' …':'');
  });
  const heading=(i:number)=>{for(let j=i;j>=0;j--)if(/^#{1,6}\s/.test(lines[j]))return j;};
  const chosen=new Set<number>();let used=0;
  const take=(i:number|undefined)=>{
    if(i===undefined||chosen.has(i)||i<0||i>=lines.length)return;
    const cost=clean(lines[i]).length+3;
    if(used+cost>size)return;
    chosen.add(i);used+=cost;
  };
  const opening=lines.findIndex(l=>l.trim()&&!/^#{1,6}\s/.test(l));
  if(opening>=0&&clean(lines[opening]).length<=size/3){take(heading(opening));take(opening);}
  const seen=new Set<string>(),best:number[]=[];
  const candidates=lines.map((line,i)=>({i,words:[...new Set(hits(line))],title:/^#{1,6}\s/.test(line)})).filter(x=>x.words.length);
  while(candidates.length&&used<size*.9){
    const score=(x:{words:string[];title:boolean})=>x.words.reduce((n,w)=>n+weight(w)*(seen.has(w)?.25:1),0)*(x.title?.6:1);
    candidates.sort((a,b)=>score(b)-score(a)||a.i-b.i);
    const next=candidates.shift()!;
    take(next.i);
    if(chosen.has(next.i)){
      take(heading(next.i));next.words.forEach(w=>seen.add(w));best.push(next.i);
      if(next.title)take(next.i+1+lines.slice(next.i+1).findIndex(l=>l.trim()));
    }
    if(best.length>=12)break;
  }
  for(const i of best){take(i+1);take(i-1);}
  const order=[...chosen].sort((a,b)=>a-b);
  // Matched only by its title, file name or an alias: show how it opens.
  if(!best.length)return clean(marked).slice(0,size);
  return clean(order.map((line,k)=>(k&&line!==order[k-1]+1?'…\n':'')+lines[line]).join('\n'));
}
// Search matches words. When the best hit lacks some of them, the note may use
// other ones, so tell the caller to rephrase before it gives up.
export function rephraseHint(hits:{missing:string[]}[]):string|undefined {
  if(hits.length&&!hits[0].missing.length)return;
  const lacking=hits[0]?.missing.slice(0,5).join(', ');
  return `Search matches words, not meaning, and ${lacking?'the best match lacks: '+lacking:'nothing matched'}. Before you conclude anything, search again with alternatives: 2 or 3 other ways the note could put it.`;
}
