export const LIMITS = { text: 40000, question: 600, title: 100, chunks: 80 };
export const WINDOW = 192;
export const OVERLAP = 24;

// Count word and punctuation units. Bound unbroken strings and handle CJK individually.
const units =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{M}\p{N}]{1,12}|[^\s]/gu;

export function chunkDocument(text, title) {
  const sections = [];
  let start = 0;
  let heading = title;
  for (const match of text.matchAll(/^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*$/gm)) {
    if (match.index > start)
      sections.push({ start, end: match.index, heading });
    start = match.index + match[0].length;
    heading = match[1].trim().slice(0, 160);
  }
  sections.push({ start, end: text.length, heading });
  const chunks = [];
  for (const section of sections) {
    const content = text.slice(section.start, section.end);
    const tokens = Array.from(content.matchAll(units));
    for (let i = 0; i < tokens.length; ) {
      let stop = Math.min(i + WINDOW, tokens.length);
      // Long whitespace and unusual Unicode must also fit Vectorize's metadata limit.
      while (
        stop > i + 1 &&
        tokens[stop - 1].index + tokens[stop - 1][0].length - tokens[i].index >
          1400
      )
        stop--;
      const first = section.start + tokens[i].index;
      const last =
        section.start + tokens[stop - 1].index + tokens[stop - 1][0].length;
      chunks.push({
        section: section.heading,
        position: chunks.length + 1,
        start: first,
        end: last,
        text: text.slice(first, last),
      });
      if (stop === tokens.length) break;
      i = stop - Math.min(OVERLAP, Math.floor((stop - i) / 8));
    }
  }
  return chunks;
}
