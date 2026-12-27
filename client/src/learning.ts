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

export function targetTokens(tokens: string[], target: string, language: "ko" | "en" = "ko"): Set<number> {
  const matches = new Set<number>();
  if (language === "en") {
    const normalize = (s: string) => s.toLowerCase().replace(/’/g, "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const parts = target.trim().split(/\s+/).map(normalize);
    const last = parts.at(-1);
    if (!last) return matches;
    const plural = /[^aeiou]y$/.test(last) ? last.slice(0, -1) + "ies"
      : /(?:s|x|z|ch|sh)$/.test(last) ? last + "es" : last + "s";
    const words = tokens.map(normalize);
    for (let i = 0; i <= words.length - parts.length; i++) {
      const found = parts.every((part, j) => j === parts.length - 1
        ? [last, plural, last + "'s"].includes(words[i + j] ?? "")
        : words[i + j] === part && !endsPhrase.test(tokens[i + j] ?? ""));
      if (found) parts.forEach((_, j) => matches.add(i + j));
    }
    return matches;
  }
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
