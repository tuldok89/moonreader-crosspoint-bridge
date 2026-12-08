import { formatPo, type ParsedPo } from './po.js';

const MOONREADER_PROGRESS_RE = /^moonreader:(\d+)@(\d+)#(\d+)$/;
const DOC_FRAGMENT_RE = /^\/body(?:\[1\])?\/DocFragment(?:\[(\d+)\])?(?=[/.]|$)/;

export interface CrossPointToPoInput {
  progress: string;
  percentage: number;
  moonId?: string;
}

/**
 * Encodes a Moon+ position into a CrossPoint-compatible progress string.
 * Because there is no local EPUB to resolve exact DOM XPaths, we store the
 * Moon+ coordinates losslessly in a synthetic marker while relying on
 * `percentage` for CrossPoint seeking and comparison.
 */
export function poToCrossPointProgress(po: ParsedPo): string {
  return `moonreader:${po.chapter}@${po.unknownN}#${po.charOffset}`;
}

/**
 * Converts a CrossPoint progress payload back into a Moon+ `.po` string.
 * - Restores lossless `moonreader:<chapter>@<n>#<offset>` coordinates if present.
 * - Maps KOReader `/body/DocFragment[N]...` spine indices to 0-based chapters.
 * - Falls back to chapter 0, offset 0 with exact percentage otherwise.
 */
export function crossPointToPo(input: CrossPointToPoInput): string {
  let chapter = 0;
  let unknownN = 0;
  let charOffset = 0;

  const moonMatch = MOONREADER_PROGRESS_RE.exec(input.progress);
  if (moonMatch) {
    chapter = Number.parseInt(moonMatch[1], 10);
    unknownN = Number.parseInt(moonMatch[2], 10);
    charOffset = Number.parseInt(moonMatch[3], 10);
  } else {
    const docMatch = DOC_FRAGMENT_RE.exec(input.progress);
    if (docMatch) {
      const docIndex = Number.parseInt(docMatch[1] ?? '1', 10);
      chapter = Math.max(0, docIndex - 1);
    }
  }

  return formatPo({
    id: input.moonId,
    chapter,
    unknownN,
    charOffset,
    percentage: input.percentage,
  });
}
