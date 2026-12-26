export interface ChunkOptions {
  maxChars?: number;
  overlapChars?: number;
}

export interface Chunk {
  index: number;
  text: string;
  start: number;
  end: number;
}

const DEFAULT_MAX_CHARS = 1000;
const DEFAULT_OVERLAP_CHARS = 150;

export function chunkText(text: string, options: ChunkOptions = {}): Chunk[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const overlapChars = Math.min(options.overlapChars ?? DEFAULT_OVERLAP_CHARS, Math.floor(maxChars / 2));

  const normalized = text.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").trim();
  if (!normalized) return [];

  const paragraphs: { text: string; start: number; end: number }[] = [];
  const pattern = /[^\n]+(?:\n(?!\s*\n)[^\n]*)*/g;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(normalized)) !== null) {
    const piece = match[0].trim();
    if (!piece) continue;
    const start = normalized.indexOf(piece, match.index);
    paragraphs.push({ text: piece, start, end: start + piece.length });
  }

  const chunks: Chunk[] = [];
  let current: { text: string; start: number; end: number } | null = null;

  const flush = () => {
    if (!current) return;
    chunks.push({ index: chunks.length, text: current.text, start: current.start, end: current.end });
    current = null;
  };

  for (const paragraph of paragraphs) {
    if (paragraph.text.length > maxChars) {
      flush();
      let offset = 0;
      while (offset < paragraph.text.length) {
        const sliceEnd = Math.min(paragraph.text.length, offset + maxChars);
        const text = paragraph.text.slice(offset, sliceEnd);
        chunks.push({
          index: chunks.length,
          text,
          start: paragraph.start + offset,
          end: paragraph.start + sliceEnd,
        });
        if (sliceEnd >= paragraph.text.length) break;
        offset = Math.max(offset + 1, sliceEnd - overlapChars);
      }
      continue;
    }

    if (!current) {
      current = { ...paragraph };
      continue;
    }

    if (current.text.length + 2 + paragraph.text.length <= maxChars) {
      current.text = `${current.text}\n\n${paragraph.text}`;
      current.end = paragraph.end;
    } else {
      const previousText: string = current.text;
      flush();
      const tail: string =
        overlapChars > 0
          ? previousText.slice(Math.max(0, previousText.length - overlapChars)).replace(/^\S*\s/, "")
          : "";
      const separator = tail ? 2 : 0;
      if (tail && tail.length + paragraph.text.length + separator <= maxChars) {
        current = {
          text: `${tail}\n\n${paragraph.text}`,
          start: Math.max(paragraph.start - tail.length, 0),
          end: paragraph.end,
        };
      } else {
        current = { ...paragraph };
      }
    }
  }

  flush();
  return chunks;
}
