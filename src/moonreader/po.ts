export const PO_RE = /^(\d+)\*(\d+)@(\d+)#(\d+):([\d.]+)%/;

const COMMON_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '\u00a9',
};

const KNOWN_BOOK_EXTENSIONS = new Set([
  '.epub',
  '.pdf',
  '.mobi',
  '.azw3',
  '.azw',
  '.fb2',
  '.txt',
  '.cbz',
  '.cbr',
  '.djvu',
  '.rtf',
  '.docx',
  '.html',
  '.htm',
]);

export interface ParsedPo {
  id: string;
  chapter: number;
  unknownN: number;
  charOffset: number;
  percentage: number;
  raw: string;
}

export interface FormatPoInput {
  id?: string;
  chapter: number;
  unknownN?: number;
  charOffset: number;
  percentage: number;
}

export interface ParsedPoFilename {
  poBasename: string;
  bookFilename: string;
  title: string;
  author: string | null;
  titleKey: string;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Decode common named and numeric HTML character references.
 */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    const mapped = COMMON_HTML_ENTITIES[entity.toLowerCase()];
    return mapped ?? full;
  });
}

export function isPoPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.po');
}

export function parsePo(content: string): ParsedPo | null {
  const raw = content.trim();
  const match = PO_RE.exec(raw);
  if (!match) return null;

  const pctValue = Number.parseFloat(match[5]);
  if (!Number.isFinite(pctValue)) return null;

  return {
    id: match[1],
    chapter: Number.parseInt(match[2], 10),
    unknownN: Number.parseInt(match[3], 10),
    charOffset: Number.parseInt(match[4], 10),
    percentage: clamp(Number((pctValue / 100).toFixed(6)), 0, 1),
    raw,
  };
}

export function formatPo(input: FormatPoInput): string {
  const id = input.id && /^\d+$/.test(input.id) ? input.id : '0';
  const chapter = Math.max(0, Math.trunc(input.chapter));
  const unknownN = Math.max(0, Math.trunc(input.unknownN ?? 0));
  const charOffset = Math.max(0, Math.trunc(input.charOffset));
  const pct = (clamp(input.percentage, 0, 1) * 100).toFixed(1);
  return `${id}*${chapter}@${unknownN}#${charOffset}:${pct}%`;
}

export function titleKey(title: string): string {
  return decodeHtmlEntities(title)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export function sanitizeMoonSegment(text: string): string {
  return decodeHtmlEntities(text)
    .replace(/[\\/:*?"<>|']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parsePoFilename(poBasename: string): ParsedPoFilename {
  const bookFilename = isPoPath(poBasename) ? poBasename.slice(0, -3) : poBasename;

  let stem = bookFilename;
  const dotIdx = bookFilename.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = bookFilename.slice(dotIdx).toLowerCase();
    if (KNOWN_BOOK_EXTENSIONS.has(ext)) {
      stem = bookFilename.slice(0, dotIdx);
    }
  }

  const sepIdx = stem.lastIndexOf(' - ');
  const title = (sepIdx === -1 ? stem : stem.slice(0, sepIdx)).trim();
  const author = sepIdx === -1 ? null : stem.slice(sepIdx + 3).trim() || null;

  return {
    poBasename,
    bookFilename,
    title,
    author,
    titleKey: titleKey(title),
  };
}
