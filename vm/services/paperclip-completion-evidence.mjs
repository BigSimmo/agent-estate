import { createHash } from 'node:crypto';

export const PROOF_LINE = /^[ \t]*\[PROOF\]/i;
const NON_FINAL = /^[ \t]*(?:\[[a-z0-9-]+\][ \t]*)?(?:\[ack(?:[- ]only)?\]|ack(?:[- ]only)?(?=[\s:.,!;–—-]|$)|acknowledged\b|acknowledg(?:e)?ment[- ]only\b|status\s*:\s*(?:pending|running|waiting|blocked|failed|incomplete|cancelled|canceled|unverified)\b|no work (?:was )?(?:done|performed)\b|(?:i |we )?(?:did not|have not|could not) (?:complete|finish|perform)\b)/im;
// Wording that says work is not finished. "Unsure" counts as unfinished: a wrongly held task costs one look, a wrongly
// closed one is lost. Each row is one kind of sentence.
const LIVE = "(?:live|deployed|installed|released|rolled out|shipped|published|switched on|turned on|activated|merged|(?:in|on) (?:production|prod))";
const DONE = "(?:done|finished|completed?|fixed|resolved|solved|working|tested|verified|confirmed|implemented|started|ready|passing|built)";
const HELD = "(?:running|applied|pushed|committed|saved|written|in place|taken effect|loading|restarted|come back|switched)";
const WORK = "(?:deploy(?:ment|ing)?|releases?|roll-?out|install(?:ation)?|merge|reviews?|approvals?|sign-?off|verification|testing|tests?|confirmation|migration|restart|go-?live|work|task|job|steps?|items?|change|fix|pr(?: ?#?\\d+)?|it|this|that|ci|checks?)(?: #?\\d+)?";
const SHIP = "(?:deploy(?:ment|ing)?|release|roll-?out|install(?:ation)?|merge|review|approval|sign-?off|verification|testing|confirmation|migration|restart|go-?live|switch-?on)";
const OWNER = "(?:josh|you|the owner|him)";
const NONE = "(?:none|nothing|nil|no|zero|0|n/a)";
// "Fixed the pending badge" names a thing on a page; it does not say the work is pending.
const NOT_A_LABEL = "(?!\\s+(?:badges?|labels?|lists?|queue|pages?|buttons?|status|columns?|tabs?|banner|messages?|text|count(?:er)?|icon|state|filter|view|screen|section|heading|cards?|flag|tag|rows?|bug|errors?|warning|field|chip|items|tasks|jobs)\\b)";
const row = (source) => new RegExp(`\\b${source}`, "gi");
// A plain "not" beside a finished word. These never count as "nothing is pending".
const NEGATED = [
  `(?:(?:could|can|did) not(?: be)?|not|never)(?: (?:yet|been|currently|fully|actually|quite|completely|entirely|properly|gone|even|all|now|really|still|a)){0,3} (?:${LIVE}|${DONE}|${HELD})\\b${NOT_A_LABEL}`,
  "not\\b[^.;:\\n]{0,60}\\byet\\b",
  `none of\\b[^.;\\n]{0,50}\\b(?:is|are|has|have|was|were)(?: (?:been|yet))? (?:${LIVE}|${DONE})\\b`,
  `(?:(?:could|did) not|(?:i|we) can not|unable to|not able to|failed to)(?: (?:yet|fully|actually|quite))? (?:deploy|install|release|merge|finish|complete|verify|test|run|confirm|check|access|connect|log ?in|sign in|open|reach|push|fix|solve|build|start|work|respond|load|save|succeed|pass|appear|return|restart|come|go|take|get|have)\\b(?! any)`,
  "(?:has|have) not (?:yet )?(?!chang|touch|alter|edit|delet|remov|sent\\b|need|any\\b|yet\\b)\\w",
  "(?:nobody|no one) (?:has|have|is|was|will|can|could)\\b",
  "(?:no|without|lack|denied) (?:access|permission|login)\\b",
  `(?:but|however|though|although)\\b[^.;\\n]{0,60} (?:not|nobody|no one|still|only)\\b${NOT_A_LABEL}`,
].map(row);
const OPEN = [
  `${WORK}(?: (?:is|are|was|were|still|now|currently|remains?|has|been)){0,3} (?:pending|outstanding|incomplete|unfinished|in progress|under ?way|waiting|to follow|to come|blocked|stuck|on hold|paused|stalled)\\b${NOT_A_LABEL}`,
  "(?:i|we) (?:(?:am|are|was|were|still|now|currently|got) ){1,2}(?:blocked|stuck|waiting|on hold|paused)\\b",
  `(?:pending|subject to|depends on) (?:(?:a|an|the|your|his|final|josh's|owner) ){0,2}(?:${SHIP}|${OWNER}|go-ahead|decision|access|answer|reply|input|key|login|password)\\b${NOT_A_LABEL}`,
  `(?:awaiting|waiting (?:for|on)) (?:(?:a|an|the|your|his|final|josh's|owner) ){0,2}(?:${SHIP}|${OWNER}|go-ahead|decision|access|answer|reply|input|key|login|password|ci|tests?|checks?)\\b${NOT_A_LABEL}`,
  `(?:is|are|am|still|now|currently|remains?) (?:awaiting|waiting (?:for|on|until|to)|in (?:progress|review|draft))\\b${NOT_A_LABEL}`,
  "remains? (?:outstanding|in progress|unfinished|pending|incomplete|to be|undone|blocked|to do)\\b",
  `still (?:\\w+ )?(?:pending|outstanding|in progress|to do|to be|needs?|working (?:on|through)|open|failing|fails|broken|blocked|missing|red|unfinished|incomplete|has to|have to|must)\\b${NOT_A_LABEL}`,
  "(?:tests?|build|ci|job|checks?|deploy\\w*|migration|it|import|sync)(?: (?:is|are))? still running\\b",
  "still (?!(?:works?|working|pass(?:es|ing)?|live|running|loads?|opens?|valid|green|the same|there|in place|available|correct|holds?|appl(?:y|ies)|true|and|on|fine|ok|safe|match(?:es)?|intact)\\b)\\w",
  "old(?:er)? \\w+ (?:is|are|was|were) still\\b",
  "(?:has|have|needs?) to (?:deploy|install|merge|release|approve|review|sign|finish|complete|restart|switch|confirm|decide)\\b",
  "needs? (?:a|an|one) (?:second|another|human|fresh|final|proper)\\b",
  "(?:draft (?:pr|pull request)|(?:pr|pull request)(?: #?\\d+)? (?:is|are) (?:now |still )?(?:open|up|ready|green|waiting))\\b",
  "(?:works?|working|tested|passes) (?:only )?(?:locally|on my)\\b",
  "on (?:my|a|the|its) (?:own )?branch\\b",
  "will (?:\\w+ )?(?:go|ship|land|happen|follow|roll|take effect|finish|complete)\\b",
  "(?:crashed|aborted|hung|gave up|interrupted|cut off)\\b",
  "most of (?:it|them|the way)\\b",
  "yet to\\b",
  `no (?:deploy|release|install|approval|review|reply|answer|merge|access|result)\\w*[^.;\\n]{0,20} yet\\b`,
  `(?:needs?|has|have|waiting|left) to be (?:${LIVE}|${DONE}|reviewed|approved|checked|written|added|moved|run|made)\\b`,
  `needs? (?:deploying|deployment|installing|merging|testing|review(?:ing)?|approval|finishing|checking|sign-?off|a (?:restart|deploy|review\\w*|decision))\\b${NOT_A_LABEL}`,
  `needs? (?:${OWNER}|your|josh's|someone|a human)\\b`,
  `needs?\\b[^.;\\n]{0,40} from ${OWNER}\\b`,
  "please (?!(?:note|see|find|ignore)\\b)\\w",
  "(?:shall i|should i|may i|can you|could you|ok(?:ay)? to|want me to)\\b[^.!?\\n]{0,120}\\?",
  `(?:i|we)(?:'ll| will| shall| plan to| intend to| need to| have to| must| (?:am|are) going to)(?: (?:now|then|next|also|still))? (?:deploy|install|finish|complete|merge|release|test|verify|continue|start|do|fix|carry on|pick|resume|run|check|push|roll|come back|return|add|write|follow)\\b`,
  `(?:will|shall|would|can|should|must|has to|is to)(?: (?:then|now|soon|also))? (?:be|go) (?:${LIVE}|done|finished|completed|tested|verified|fixed)\\b`,
  "(?:deploy(?:ment)?|release|roll-?out|install(?:ation)?|merge|go-?live)(?: is| are)? (?:will|follows|scheduled|planned|booked|due|happens|tomorrow|tonight|next|later)\\b",
  "(?:goes|going) live (?:tomorrow|tonight|on|at|after|once|when|next|later|soon|with)\\b",
  `ready (?:for|to)(?: be)? (?:deploy|merg|install|release|review|go live|publish|test|approv|sign-?off|switch|roll)\\w*\\b${NOT_A_LABEL}`,
  "(?:once|until|unless|when) (?:it|this|that|the (?:pr|fix|change|build)|josh|you|ci|pr #?\\d+|checks?|tests?)\\b[^.;\\n]{0,30} (?:merges|deploys|approves?|pass(?:es)?|lands|goes live|(?:is|are) (?:merged|deployed|live|approved|green)|signs?|confirms?|reviews?)\\b",
  `next(?: steps?)?(?:\\s*[:\\u2013\\u2014-]| is| are)\\s*(?!${NONE}(?!\\w))\\S`,
  `(?:remaining|outstanding|left|to-?do|tbd|tbc)(?: (?:work|steps?|tasks?|items?|jobs?|to do))?(?:\\s*:| is| are)\\s*(?!${NONE}(?!\\w))\\S`,
  `wip\\b${NOT_A_LABEL}`,
  "(?:steps?|items?|tasks?|work|parts?|pages?|files?|tests?|things?|jobs?|one|two|three)(?: \\d+)?(?: (?:is|are|still))? (?:left(?! (?!to do|undone)\\w)|remain(?:s|ing)?|to go|outstanding|to do)\\b(?!\\s*:)",
  `(?:i (?:think|believe|guess|assume)|probably|possibly|perhaps|maybe|might|hopefully|presumably|should|seems?|appears?|looks|likely)\\b[^.;\\n]{0,50} (?:${LIVE}|${DONE}|works?|pass(?:es)?|take effect|appear)\\b`,
  "(?:not (?:sure|certain|confident)|unsure|uncertain|can not tell)\\b",
  `(?:partly|partially|half|halfway|mostly|nearly|almost|largely|\\d\\d?%)[ -](?:\\w+ )?(?:${LIVE}|${DONE}|there|through)\\b`,
  `only (?:part|half|some|the first|one|two|three|\\d+)\\b[^.;\\n]{0,40} (?:${LIVE}|${DONE}|checked|reviewed|covered|read)\\b`,
  "(?<!\\bnow )(?:shows?|gives?|returns?|throws?|gets?|getting|hits?) (?:an?|the) (?:\\w+ )?(?:error|failure)\\b(?! (?:when|if)\\b)",
  `(?:${LIVE}|${DONE}|pass(?:es|ed)?|works?|all|every\\w*)\\b[^.;\\n]{0,30} (?:except|apart from|other than|aside from|save for)\\b`,
  "all but\\b",
  `(?:tests?|build|deploy\\w*|install\\w*|ci|checks?|migration|roll-?out|release|merge|restart)(?: (?:has|have|is|are|was|were|still|all|just|then|now|also)){0,2} (?:failed|failing|fails|broken|red|timed out)\\b(?! now)${NOT_A_LABEL}`,
  "(?:ran out of (?:time|credit|budget|tokens|quota)|had to (?:revert|roll|undo|stop|back out)|stopped (?:before|short|early|half|part|here|there))\\b",
  "skipped (?:the )?(?:deploy\\w*|tests?|verification|checks?|install\\w*)\\b",
  `(?:left|leave|leaving|hand(?:ed|ing)?|pass(?:ed|ing)?)(?: (?:this|it|that|them|the rest|the deploy\\w*))?(?: over)? (?:to|for|with) (?:${OWNER}|the next|another|someone|later)\\b`,
  "left undone\\b",
  "(?<!fix(?:ed|es)? (?:the |all |those )?)[1-9]\\d* (?:tests? |checks? |jobs? )?(?:failed|failing|failures?|errors?|errored)\\b",
  `(?:${OWNER}|you) (?:must|should|needs? to|has to|have to|will|can|to) (?!see\\b|now\\b)\\w`,
  "(?:rolled|rolling|backed|roll) (?:it |this |that |the \\w+ )?(?:back|out of)\\b(?! (?:test|script|step|plan|drill))",
  `${SHIP} (?:errored|crashed|broke|stalled|was (?:refused|rejected|cancelled))\\b`,
  "ready (?:on my|when you)\\b",
  "handing over\\b",
  "(?:best guess|guess(?:ed|ing))\\b",
  "i am (?!closing|marking|attaching|leaving)\\w+ing\\b",
  `(?:is|are) (?:missing|wrong|broken|incorrect|blank)\\b${NOT_A_LABEL}`,
  "(?:does nothing|with an error|half of|separate (?:job|task)|will (?:need|have) to|(?:has|have|on|runs?|using) the old)\\b",
  `${SHIP} (?:is|are) due\\b`,
  "(?:undeployed|unfinished|unmerged|unverified|untested|unreleased|unresolved|unpublished|incomplete)(?=\\s*(?:[.,;:!)]|$| (?:and|but|so|on|until|because)\\b))",
  "(?:only|still|just|currently) (?:\\w+ ){0,2}(?:on|in) (?:(?:a|the|my|its) )?(?:branch|draft|staging)\\b",
].map(row);
const STATUS_OPEN = /(?:^|\n)[^\w\n]*(?:(?:final|task|overall|current)[ \t]+)*(?:status|outcome)[ \t]*[:=|-]+[ \t]*(?:in[ _-]?(?:review|progress)|needs?\b|not\b|partial|partly|waiting|awaiting|pending|blocked|failed|incomplete|paused|on hold|draft\b|ready (?:for|to)\b|unfinished|unclear|unsure|unknown)/i;
const NOTHING_BEFORE = /\b(?:no|none|nothing|nobody|zero|0|without|never|neither|nor|not|no longer)\b(?:(?!\b(?:but|and|although|though|however|so|yet)\b)[^,;:.!?\n]){0,45}$/i;
const ONLY_IF = /\b(?:if|whenever|in case|for when|what happens when)\b[^.;,\n]{0,25}$/i;
const PAST = /\b(?:was|were|had|did|could|failed|being|got|timed out|crashed|aborted|hung|interrupted)\b/i;
const FIXED_WHERE = /\b(?:(?:fix(?:ed|es)|resolved|repaired|corrected|solved|removed|replaced)\b[^.;,\n]{0,60}\b(?:where|when|that|which|whose|causing|leaving)|explain(?:ed|s)?\b[^.;,\n]{0,40}\bwhy)\b(?:(?!\b(?:but|and)\b)[^.;,\n])*$/i;
const SWITCHED_OFF = /\b(?:(?:turn(?:ed)?|switch(?:ed)?|t(?:ook|aken)|shut)\b[^.;\n]{0,40}\b(?:off|down)|disabled|retired|uninstalled)\b(?:(?!\b(?:but|although|though|however|new)\b)[^.;\n]){0,60}$/i;
const NOW_GOOD = new RegExp(`\\bnow (?:(?:all|both|fully|been) )?(?:${LIVE}|${DONE}|pass(?:es|ed)?|works?|green|clean|runs?|loads?|opens?)\\b|\\b(?:${LIVE}|${DONE}|pass(?:es|ed)?|works?|runs?|green) now\\b|\\b(?:retr(?:y|ied)|re-?r[au]n|again|second (?:try|time|run))\\b[^.;,\\n]{0,30} (?:succeeded|passed|worked|${LIVE})\\b`, "i");
const SAME_SUBJECT = /^\W*(?:it|this|that|they|these|both|all|everything|now|since|then|after|pass\w*|works?|worked|succeeded|is|are|has|have|i|we|re-?r[au]n|retr\w+|the (?:fix|change|same|deploy\w*|retry|re-?run|second))\b/i;

function plainWords(text) {
  return text.split(/\r?\n/).filter((line) => !PROOF_LINE.test(line) && !/^\s*>/.test(line)).join("\n")
    .replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/[*~]|(?<!\w)_+|_+(?!\w)/g, "").replace(/\bcannot\b/gi, "can not").replace(/\bcan't\b/gi, "can not")
    .replace(/\bwon't\b/gi, "will not").replace(/n't\b/gi, " not")
    .replace(new RegExp(`(?<!\\w)(["'\`])[^"'\`\\n]{1,40}\\1(?=\\s)${NOT_A_LABEL.replace("(?!", "(?=")}`, "gi"), "")
    .replace(/`/g, "").replace(/[ \t]+/g, " ").replace(/([a-z,]) ?\n(?=[a-z])/g, "$1 ");
}

// "Was not deployed; now live" is a finished story. Only a past fault can be cleared, and only by the same subject.
function pastAndCured(text, start, end) {
  const before = text.slice(0, start);
  if (SWITCHED_OFF.test(before) && new RegExp(`${LIVE}$`, "i").test(text.slice(start, end))) return true;
  if (!PAST.test(`${before.match(/(?:\S+\s+)?$/)[0]}${text.slice(start, end)}`)) return false;
  if (FIXED_WHERE.test(before)) return true;
  const [rest, ...later] = text.slice(end, end + 300).split(/[.!?;,\n]+|\b(?:but|and|then)\b/i);
  return NOW_GOOD.test(rest) || later.filter((part) => part.trim()).slice(0, 4)
    .some((part) => SAME_SUBJECT.test(part) && NOW_GOOD.test(part));
}

function saysUnfinished(raw) {
  const text = plainWords(raw);
  if (STATUS_OPEN.test(text)) return true;
  for (const [, some, all] of text.matchAll(/\b(\d+)(?: of | out of |\/)(\d+)\b[^.;,\n]{0,30}\b(?:done|finished|complete|completed|pass|passed|passing|live|deployed|installed|merged|fixed)\b/gi)) {
    if (Number(some) < Number(all)) return true;
  }
  const holds = (rules, guarded) => rules.some((re) => [...text.matchAll(re)].some((match) =>
    !(guarded && (NOTHING_BEFORE.test(text.slice(0, match.index)) || ONLY_IF.test(text.slice(0, match.index)))) &&
    !pastAndCured(text, match.index, match.index + match[0].length)));
  return holds(NEGATED, false) || holds(OPEN, true);
}
export const isNonFinalResult = text => {
  if (/^\[hermes-cloud\] (?:Cloud run \S+|Plan \S+) (?:returned a diagnostic receipt\b|is still running\b|did not return a verified result\b)/im.test(text)) return true;
  return NON_FINAL.test(text);
};
export const isNonFinalEvidence = text => isNonFinalResult(text) || saysUnfinished(text);

// A review is finished once its verdict is given, even when the verdict lists faults ("two tests failed"). This applies
// only to a review-only assignment that names the exact commit. It never waives the [PROOF] line, and an approval must
// still read as finished. Anything unusual falls back to the ordinary rules.
const REVIEW_TITLE = /\b(?:re-?)?review\b/i;
const OTHER_WORK = /\b(?:fix(?:es)?|merge|deploy|install|implement|build|write|update|resolve|release|reconcile|apply|add|remove|migrate|clinical|dos(?:e|es|ing))\b/i;
const REVIEW_ONLY = /^\W*(?:this is )?(?:a )?(?:review[- ]only|read[- ]only (?:\w+ )?review)\b/im;
const REVIEW_CUT_SHORT = /\b(?:cannot|can not|can't|could not|couldn't|did not|didn't|have not|haven't|unable to|not yet)\b[^.\n]{0,40}\breview(?:ed)?\b|\breview (?:(?:is|was|remains|still|only|now) )*(?:incomplete|unfinished|partial|in progress|not (?:yet )?(?:finished|complete))\b|\b(?:partial|unfinished|incomplete|interim|provisional) (?:review|verdict)\b|\bcannot-review\b/i;
// Work the reviewer says they did not do: "I could not run", "the tests were never run". The subject matters, because
// "the adapter does not check the hash" is a finding about the change, not a gap in the review.
const REVIEW_WORK = "(?:re-?)?(?:run|execute|test|check|verify|inspect|review|assess|examine|look|read|confirm|complete|finish|do|start|attempt|cover)";
const TESTS = "(?:tests?|test (?:files?|runs?|suites?)|suites?|checks|(?:required|requested|listed|remaining) check|CI)";
const REVIEWER_UNDONE = new RegExp([
  `\\b(?:I|we)(?: (?:also|still|have|had|could|can|did|do|was|were|am|are|will))* (?:not|never|unable to|failed to|(?:need|have|want) to)(?: (?:yet|been|able to|fully|get to))* ${REVIEW_WORK}\\b(?! (?:any |the |a )?live\\b)`,
  `(?:^|[.;:!?]\\s+|\\n\\W*)(?:(?:could|can|did|have|has|was|were) )?(?:not|never|unable to|yet to|still (?:need|have) to)(?: (?:yet|been|able to))* (?:${REVIEW_WORK}|ran|tested|checked|reviewed|verified)\\b(?! (?:any |the |a )?live\\b)`,
  `\\b${TESTS}\\b(?: \\w+){0,3} (?:(?:has|have|was|were|did|could)(?: (?:not|never))(?: be(?:en)?)? (?:run|start|finish|complete|execute|do)\\w*|(?:was|were|got) skipped|(?:(?:is|are|was|were|remains?|still) )+(?:pending|outstanding|blocked|unavailable|incomplete|unfinished|running|to be)|timed out|to follow)\\b`,
  "(?:\\b(?:I|we|(?:the|this|my) (?:review|reviewer|session|run)) |^\\W*|[.;:!?]\\s+)(?:(?:have|has|had|was|were|got) )?(?:ran out of|run out of|out of (?:time|budget|tokens|context|turns)|hit (?:the|my|a) (?:\\w+ )?(?:limit|budget|cap)|reached (?:the|my|a) (?:\\w+ )?(?:limit|budget|cap)|stopped (?:early|before|after|at|there|here)|cut (?:short|off)|interrupted|timed out)\\b",
  "(?:^\\W*|[.;:!?]\\s+|\\b)(?:time|token|context|turn|review) (?:limit|budget|window) (?:was |is )?(?:reached|exhausted|exceeded|spent|used up|ran out)\\b",
  "\\bonly (?:(?:the|a|an) )?(?:first|one|two|three|\\d+|part|parts|half|some|most|few)\\b[^.;\\n]{0,50}\\b(?:reviewed|checked|read|tested|inspected|examined|covered)\\b",
  "\\b(?:reviewed|checked|read|inspected|examined|covered|looked at) (?:only|just) (?:(?:the|a|an) )?(?:first|one|two|three|\\d+|part|parts|half|some|few)\\b",
  "\\bpartial(?:ly)? (?:reviewed|coverage|checked)\\b|\\b(?:the )?(?:rest|remainder|remaining files?|other files?|others)\\b[^.;\\n]{0,20}\\b(?:unreviewed|unread|not (?:been )?(?:reviewed|checked|read|inspected))\\b",
  "\\bskipped (?:the |one |two |some |\\d+ )?(?:\\w+ )?tests?\\b", "\\bmore to come\\b",
].join("|"), "im");

/** "APPROVE" or "CHANGES" when this reply is the finished verdict on this review-only assignment. */
export function reviewVerdict(text, issue) {
  const title = String(issue?.title ?? '');
  const description = String(issue?.description ?? '');
  if (!REVIEW_TITLE.test(title) || OTHER_WORK.test(title.replace(/\([^()]*\)/g, '')) || !REVIEW_ONLY.test(description)) return;
  const lines = String(text).split(/\r?\n/).map((line) => line.trim());
  // Adapters put their own header lines first, so the status line may follow them.
  const statuses = lines.filter((line) => /^\W*status\W*:/i.test(line));
  if (statuses.length !== 1 || !/^status: done$/i.test(statuses[0])) return;
  const verdicts = lines.filter((line) => /^\W*REVIEW\W*:/i.test(line));
  const verdict = verdicts.length === 1 && verdicts[0].match(/^REVIEW: (APPROVE|CHANGES) ([0-9a-f]{40})$/);
  if (!verdict || lines.filter((line) => /^REVIEWER: [\w-]+$/.test(line)).length !== 1) return;
  // The task must ask about this commit and only one pull request, so one verdict covers all of it.
  if (!`${title}\n${description}`.includes(verdict[2])) return;
  if (new Set([...`${title}\n${description}`.matchAll(/(?:\bPR ?#?|\/pull\/|#)(\d+)\b/gi)].map((match) => match[1])).size !== 1) return;
  if (REVIEW_CUT_SHORT.test(text) || REVIEWER_UNDONE.test(plainWords(String(text))) || isNonFinalResult(text)) return;
  return verdict[1];
}
const TRANSPORT = /^(?:verify-adapter-completion|read-prior-adapter-result|openclaw-gateway|hermes-cloud-bridge|dispatch-cloud(?:\.ps1)?|ask-cloud(?:\.ps1)?)$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

function acceptanceItems(description) {
  const items = [];
  let found = false, numberingGap = false, nextNumber = 1, acceptanceDepth, fence;
  const lines = description.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^ {0,3}(#{1,6})\s+/);
    const underline = /^\w/.test(line.trim()) && lines[index + 1]?.match(/^ {0,3}(=+|-+)\s*$/);
    const depth = heading?.[1].length ?? (underline ? (underline[1][0] === '=' ? 1 : 2) : undefined);
    const label = line.trim().replace(/^#{1,6}\s+|\s+#+$/g, '').replace(/\*\*|__/g, '');
    if (/^acceptance(?: criteria| checks| requirements)?(?:\s*:.*)?$/i.test(label)) {
      found = true;
      acceptanceDepth = depth ?? 7;
      nextNumber = 1;
    } else if (depth <= acceptanceDepth || (acceptanceDepth === 7 && /^[\w -]+:$/.test(label))) {
      acceptanceDepth = undefined;
    } else if (acceptanceDepth !== undefined) {
      const item = line.match(/^\s*(?:[-*+]|(\d+)[.)])\s+(?:\[[ xX]\]\s+)?(\S.*)$/);
      if (item) {
        if (item[1] === undefined) nextNumber = 1;
        else if (Number(item[1]) !== nextNumber++) numberingGap = true;
        items.push(item[2].trim());
      }
    }
  }
  return found ? { items, numberingGap } : undefined;
}

function coordinatedTitle(title) {
  // Quoted labels are opaque. Only infer structure from conjunctions outside them.
  const separators = [...title.matchAll(/`[^`]*`|"[^"]*"|(?<!\w)'[^']*'|\s*;\s*|,?\s+(?:(?:and\s+)?then|and|or)\s+/gi)]
    .filter(match => !/^[`"']/.test(match[0]));
  const parts = separators.map((match, index) => title.slice(index ? separators[index - 1].index + separators[index - 1][0].length : 0, match.index).trim());
  const last = separators.at(-1);
  parts.push(title.slice(last ? last.index + last[0].length : 0).trim());

  const criteria = [parts[0]];
  let ambiguous = false;
  for (const [index, match] of separators.entries()) {
    const left = criteria.at(-1), right = parts[index + 1];
    const separator = match[0].trim().toLowerCase();
    const action = /^[a-z][\w-]*\s+(?:the|an?|this|that|these|those|our|your|its)\s+\S/i.test(right);
    const object = /^\S+\s+\S/.test(left) && (
      /^(?:the|an?|this|that|these|those|our|your|its)\s+\S+(?:\s+\S+)?$/i.test(right) ||
      /^(?:`[^`]+`|"[^"]+"|'[^']+')$/.test(right));
    const namedObject = /^\S+\s+(?:the|an?|this|that)\s+[A-Z][\w-]*(?:\s+[A-Z][\w-]*)*$/.test(left) &&
      /^[A-Z][\w-]*(?:\s+[A-Z][\w-]*)*\s+(?:page|screen|view|panel|menu|tab|dialog|section|dashboard|file|folder)$/.test(right);
    const sharedMenu = /^\S+\s+(?:the|an?|this|that)\s+[a-z][\w-]*$/i.test(left) && /^[a-z][\w-]*\s+menu$/i.test(right);
    if (!left || !right || separator === 'or') ambiguous = true;
    else if (separator !== 'and' || action) {
      criteria.push(right);
    } else if (object || namedObject || sharedMenu) {
      criteria[criteria.length - 1] = `${left} and ${right}`;
    } else ambiguous = true;
  }
  return { criteria, ambiguous };
}

export function assignmentEvidencePlan(issue, runId = issue?.checkoutRunId ?? issue?.executionRunId) {
  const title = String(issue?.title ?? '');
  const description = String(issue?.description ?? '');
  const declared = Array.isArray(issue?.acceptanceCriteria)
    ? issue.acceptanceCriteria.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()) : [];
  const digest = createHash('sha256').update(JSON.stringify([issue?.id, title, description, declared, runId])).digest('hex');
  const titlePlan = coordinatedTitle(title);
  const acceptance = declared.length ? undefined : acceptanceItems(description);
  const listedCriteria = declared.length ? declared : acceptance?.items;
  // A shorter rubric cannot account for every explicit step in the title.
  if (listedCriteria?.length > 1) {
    return { criteria: listedCriteria, ambiguous: Boolean(acceptance?.numberingGap) || listedCriteria.length < titlePlan.criteria.length, digest };
  }
  if (declared.length || acceptance) {
    const plan = coordinatedTitle(listedCriteria[0] ?? '');
    return { criteria: plan.criteria, ambiguous: !listedCriteria.length || acceptance?.numberingGap ||
      plan.criteria.length < titlePlan.criteria.length || plan.ambiguous || titlePlan.ambiguous, digest };
  }

  // Unstructured prose has no reliable semantic rubric; infer only structural steps.
  const enumeration = /(?:^|[\s.;])(?:milestone|step|criterion)\s+\d+\s*:\s*|^\s*(?:[-*]\s+\[[ xX]\]|\d+[.)])\s+/gim;
  const listed = [...description.matchAll(enumeration)];
  const numbered = listed.length > 1 ? listed.map((match, index) => description
    .slice(match.index + match[0].length, listed[index + 1]?.index ?? description.length).trim()) : [];
  const ordered = description.split(/[,;]\s*(?:and\s+)?then\s+/i).map(part => part.trim()).filter(Boolean);
  const explicit = numbered.length >= ordered.length ? numbered : ordered;
  if (explicit.length > 1 && explicit.length >= titlePlan.criteria.length) return { criteria: explicit, digest };
  return { ...titlePlan, digest };
}

function parseProof(line, checkoutAt) {
  if (line.length > 4000 || !PROOF_LINE.test(line) || /\[PROOF\]/i.test(line.replace(PROOF_LINE, ''))) return;
  // Parse the command before the fields, so a flag or quoted filename cannot
  // manufacture a successful exit, a timestamp or a criterion.
  // An unquoted executable may have balanced quoted arguments. Keep quotes
  // out of the executable token so transport names cannot be disguised.
  const parsed = line.trim().match(/^\[PROOF\]\s+command\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^"'\r\n])+?)?))\s+((?:exit_code|verified_at)\s*=.+)$/i);
  // The composite form does not interpret shell escapes. A quote preceded by
  // a backslash could be literal instead of separating an argument from proof.
  if (!parsed || (/["']/.test(parsed[3] ?? '') && /\\(?:["']|\s*$)/.test(parsed[3]))) return;
  const command = (parsed[1] ?? parsed[2] ?? parsed[3]).trim().replace(/\s+/g, ' ');
  const executable = command.split(' ')[0].split(/[/\\]/).at(-1);
  if (!executable || executable === '...' || /\b(?:command|scope|exit_code|verified_at|criterion|assignment_sha256|reply_sha256|pr_merged_url)\s*=/i.test(command)) return;
  if (TRANSPORT.test(executable)) return /\bscope\s*=\s*assignment\b/i.test(parsed[4]) ? undefined : { transport: true };
  const suffix = parsed[4].match(/^(?:(?:exit_code\s*=\s*(0))|(?:verified_at\s*=\s*(\S+)))(?:\s+verified_at\s*=\s*(\S+))?(?:\s+assignment_sha256=([a-f0-9]{64})\s+criterion=([1-9]\d*))?\s+scope=assignment$/i);
  if (!suffix || (suffix[2] && suffix[3])) return;
  const timestamp = suffix[2] ?? suffix[3];
  if (timestamp && (!ISO_TIME.test(timestamp) || !Number.isFinite(Date.parse(timestamp)) ||
      (Number.isFinite(checkoutAt) && Date.parse(timestamp) < checkoutAt))) return;
  return { command, digest: suffix[4], criterion: Number(suffix[5]) };
}

export function assignmentCompletionEvidence(text, issue, checkoutAt = Date.parse(issue?.executionLockedAt || issue?.startedAt),
  runId = issue?.checkoutRunId ?? issue?.executionRunId) {
  if (typeof text !== 'string' || !text) return;
  const verdict = issue && reviewVerdict(text, issue);
  if (verdict !== 'CHANGES' && isNonFinalEvidence(text)) return;
  // A reply that gives a verdict but calls its own review partial is not finished.
  if (/^\W*REVIEW\W*:/im.test(text) && REVIEW_CUT_SHORT.test(text)) return;
  if (!verdict && /^\W*REVIEW\W*:\W*CHANGES\b/im.test(text) && REVIEWER_UNDONE.test(plainWords(text))) return;
  let fence;
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
    } else if (!fence && PROOF_LINE.test(line)) {
      const receipt = parseProof(line, checkoutAt);
      if (!receipt) return;
      if (!receipt.transport) lines.push({ line, ...receipt });
    }
  }
  const bundle = lines.map(receipt => receipt.line).join('\n');
  if (!lines.length || bundle.length > 4000) return;
  // The transport can preflight the receipt shape without issue context; the
  // authoritative wrapper and sweeper always validate against the board snapshot.
  if (!issue) return bundle;
  const { criteria, ambiguous, digest } = assignmentEvidencePlan(issue, runId);
  if (ambiguous) return;
  if (criteria.length < 2 && lines.every(receipt => !receipt.digest)) return lines.length === 1 ? bundle : undefined;
  const count = Math.max(1, criteria.length);
  if (!runId || !Number.isFinite(checkoutAt) || lines.length !== count || new Set(lines.map(r => r.command)).size !== count ||
      new Set(lines.map(r => r.criterion)).size !== count ||
      lines.some(r => r.digest !== digest || r.criterion < 1 || r.criterion > count)) return;
  return bundle;
}
