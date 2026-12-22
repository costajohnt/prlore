// Actionability filter (issue #29). The extraction prompt already asks the model to
// skip praise and questions, but some get through, and one maintainer quote is
// enough to pass the recurrence floor. This lexical check catches the clear cases
// and keeps anything it isn't sure about: a real rule lost here is worse than a
// weak one kept.

// Something a reader can look up: code punctuation, a digit, a dotted name, camelCase.
const CODE_REFERENT = /[`"_/\\=<>{}()[\]$#@&|*+]|\d|\w\.\w|[a-z][A-Z]/;

const DIRECTIVE =
  /\b(?:must|should|shall|always|never|avoid|prefer|use|ensure|requires?|needs?|don't|do not|cannot|can't|not?|only|keep|add|remove|run|write|wait|instead|before|after|unless|until)\b/;

const PRAISE_OR_CHATTER =
  /\b(?:lgtm|looks? (?:good|great)|worth a look|(?:nice|good|great) (?:work|job|catch|find|point|idea)|well done|thanks|thank you)\b/;

// A bare topic such as "Jira ticket key analysis": a few words ending in the name of
// an activity, with neither a directive nor a verb that would make it a statement.
const TOPIC_NOUN = /\b(?:analysis|discussion|handling|improvements?|investigation|overview|review|summary)$/;
const STATEMENT_VERB = /\b(?:is|are|has|have|goes|go|gets?|lives?|belongs?|comes?|happens?|triggers?|skips?|blocks?)\b/;
const MAX_TOPIC_WORDS = 5;

// Words that name nothing in particular. A statement made only of these ("be cautious
// when modifying critical parts of the system") has no concrete referent.
const GENERIC_WORDS = new Set(
  ("a an the this these those that it its i me my we us our you your they them their to of in on at by for from " +
    "with and or as if when while where how what be is are was were do does don't not no all any every some more " +
    "very always never must should shall can may please make makes making sure sense ensure use using follow keep " +
    "write have has need needs avoid prefer consider remember try " +
    "careful carefully cautious caution mindful aware thoughtful attention pay take care extra " +
    "change changes changing modify modifying edit editing touch touching update updating work working " +
    "critical important sensitive part parts area areas section sections system systems codebase code project " +
    "thing things stuff good great nice clean simple better best quality proper properly appropriate " +
    "appropriately practice practices standard standards suggestion suggestions").split(" "),
);

/** False for praise, questions, bare topics, and advice that names nothing concrete. */
export function isActionable(statement: string): boolean {
  const text = statement.replace(/\u2019/g, "'").trim();
  if (/[?？]$/.test(text)) return false;
  const bare = text.replace(/[.!\s]+$/, "");
  const lower = bare.toLowerCase();
  const directive = DIRECTIVE.test(lower);
  if (PRAISE_OR_CHATTER.test(lower) && !directive) return false;
  if (CODE_REFERENT.test(bare)) return true;
  const words = lower.match(/[\p{L}\p{N}']+/gu) ?? [];
  if (words.length <= MAX_TOPIC_WORDS && TOPIC_NOUN.test(lower) && !directive && !STATEMENT_VERB.test(lower)) return false;
  return !words.every((w) => GENERIC_WORDS.has(w));
}
