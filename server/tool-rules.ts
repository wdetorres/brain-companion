import type {BrainStore} from './store.ts';

// What the saving tools tell agents. Built from the live settings, because
// notes, skills and prompts that repeat a saving rule fall behind it.
type Settings=Pick<BrainStore,'writeMode'|'intakePolicy'|'filing'>;
export function savingRules(s:Settings){
  // Direct-mode servers and restricted clients keep the general descriptions.
  if(s.writeMode!=='inbox-first'||s.intakePolicy)return;
  const auto=s.filing?.legacyInbox===true;
  return {
    remember:'Save new knowledge as one Markdown note with its evidence. Search first, so nothing is saved twice. New notes go only under 00 Inbox/: a save straight into Projects, Areas or Resources is refused, and any older note, skill or prompt that says to file directly is out of date. '
      +(auto
        ?`Verified standalone private note: filingIntent auto, null expectedRevision, and frontmatter with type, status inbox, confidence verified and no review_reason. The server files and links it (${s.filing!.schedule}); do not pick a folder or promote it. Any other new note: filingIntent manual, with a review_reason when uncertain or conflicting. `
        :'Omit filingIntent, and add a review_reason when uncertain or conflicting. The assigned filer promotes it. ')
      +'Status applied means the note is saved, even while it waits in the Inbox; any other status is not a save. To change a filed note, use update_memory. Optional assessment:{id,claimToken,reason} attaches advisory feedback; scores never veto. Inspect operationId for the result. Retry with the same content and key.',
    promote:auto?'Only for Inbox notes saved with filingIntent manual: the server files the automatic ones itself and refuses this for them. ':'',
    reading:'For how to save, correct or file, follow the tool descriptions: a note that says to file directly is out of date. ',
  };
}
