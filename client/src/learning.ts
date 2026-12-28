import leven from "./vendor/leven.js";

type SearchableWord = {
  korean: string;
  chinese: string;
  romanization: string;
  etymology: string;
};

function searchKey(text: string) {
  return text.replace(/\s+/gu, "").normalize("NFC").toLowerCase();
}

// Require two shared characters. A two-character query can skip one
// character (猫垫 → 猫窝垫), but a lone shared syllable isn't a typo match.
function nearName(name: string, query: string): boolean {
  if (name.length < 2 || query.length < 2) return false;
  if (name.length === 2 && query.length === 2) return false;
  if (Math.abs(name.length - query.length) <= 1 && leven(name, query) === 1) return true;
  // Also find a misspelling inside a longer name, e.g. 体重器 → 电子体重秤.
  if (query.length >= 3 && name.length > query.length) {
    for (let start = 0; start <= name.length - query.length; start++) {
      if (leven(name.slice(start, start + query.length), query) === 1) return true;
    }
  }
  return false;
}

export function searchWords<T extends SearchableWord>(words: T[], query: string) {
  const q = searchKey(query);
  if (!q) return { words, hint: "" };
  const exact: T[] = [];
  const partial: T[] = [];
  const related: T[] = [];
  const chinese = /^\p{Script=Han}+$/u.test(q);
  const candidates: { word: T; terms: string[] }[] = [];
  for (const word of words) {
    const ko = searchKey(word.korean);
    const zh = searchKey(word.chinese);
    const aliases = zh.split(/[；;、，,／/|]+/u);
    if (ko === q || zh === q || aliases.includes(q)) exact.push(word);
    else if (ko.includes(q) || zh.includes(q)) partial.push(word);
    else if (searchKey(word.romanization).includes(q) || searchKey(word.etymology).includes(q)) related.push(word);
    else if (q.length >= 2) candidates.push({ word, terms: chinese ? aliases : [ko] });
  }
  const direct = exact.concat(partial, related);
  if (direct.length) return { words: direct, hint: "" };

  // Only broaden the search on a miss. Keep guesses out of the word's definition.
  const close = candidates.filter(({ terms }) => terms.some(name => nearName(name, q)));
  if (close.length) return { words: close.map(hit => hit.word), hint: "你可能在找" };

  // A shared prefix alone (猫抓板 → 猫窝垫) doesn't imply a translation.
  if (chinese && q.length >= 3) {
    for (const prefix of [q.slice(0, 2), q.slice(0, 1)]) {
      const hits = candidates.filter(({ terms }) => terms.some(name => name.startsWith(prefix)));
      if (hits.length) return { words: hits.map(hit => hit.word), hint: `没找到原词，以下以「${prefix}」开头` };
    }
  }
  return { words: [], hint: "" };
}

const punctuation = /[,.;:?!，。；：？！…]+["'”’)\]」』]*/gu;
const endsPhrase = /[,.;:?!，。；：？！…]["'”’)\]」』]*$/u;

function isNumberSeparator(text: string, mark: string, index: number): boolean {
  return /^[.,:，：]$/.test(mark) && /\d/.test(text[index - 1] ?? "") && /\d/.test(text[index + 1] ?? "");
}

export function sentenceTokens(text: string): string[] {
  return text.replace(punctuation, (mark, i) => isNumberSeparator(text, mark, i) ? mark : mark + " ")
    .trim().split(/\s+/).filter(Boolean);
}

export function sliceToPunctuation(tokens: string[], startIndex: number) {
  let endIndex = startIndex;
  while (endIndex < tokens.length - 1 && !endsPhrase.test(tokens[endIndex] ?? "")) endIndex++;
  return { endIndex, text: tokens.slice(startIndex, endIndex + 1).join(" ") };
}

// Both Muse TTS contracts limit a single request to 200 UTF-16 code units.
export function speechChunks(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > 200) {
    const prefix = rest.slice(0, 200);
    let cut = 0;
    for (const match of rest.matchAll(punctuation)) {
      const end = match.index + match[0].length;
      if (end > 200) break;
      if (!isNumberSeparator(rest, match[0], match.index)) cut = end;
    }
    if (!cut) cut = prefix.lastIndexOf(" ");
    if (cut <= 0) cut = /[\uD800-\uDBFF]$/.test(prefix) ? 199 : 200;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

const clean = (s: string) => s.normalize("NFC").replace(/[^\p{L}\p{N}]/gu, "");
const particle = /^(?:은|는|이|가|을|를|에|에서|에게|으로|로|의|과|와|도|만|부터|까지|처럼|보다|한테|이나|나)?(?:도|만|는|은)?$/;

export function targetTokens(tokens: string[], target: string): Set<number> {
  const matches = new Set<number>();
  const head = clean(target);
  if (!head) return matches;
  const words = tokens.map(clean);
  for (let i = 0; i < words.length; i++) {
    let phrase = "";
    for (let j = i; j < words.length; j++) {
      phrase += words[j];
      const suffix = phrase.slice(head.length);
      if (phrase.startsWith(head) && (particle.test(suffix) || /^(이에요|예요|입니다)$/.test(suffix))) {
        for (let k = i; k <= j; k++) matches.add(k);
        break;
      }
      if (!head.startsWith(phrase) || endsPhrase.test(tokens[j] ?? "")) break;
    }
  }
  return matches;
}
