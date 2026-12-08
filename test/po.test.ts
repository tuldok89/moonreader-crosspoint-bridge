import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatPo, isPoPath, parsePo, parsePoFilename, titleKey } from '../src/moonreader/po.js';
import { crossPointToPo, poToCrossPointProgress } from '../src/moonreader/position.js';

describe('.po codec', () => {
  it('parses and formats valid .po strings', () => {
    const parsed = parsePo('1700000000000*2@0#105:40.0%\n');
    assert.ok(parsed);
    assert.equal(parsed.id, '1700000000000');
    assert.equal(parsed.chapter, 2);
    assert.equal(parsed.unknownN, 0);
    assert.equal(parsed.charOffset, 105);
    assert.equal(parsed.percentage, 0.4);

    assert.equal(
      formatPo({
        id: parsed.id,
        chapter: parsed.chapter,
        unknownN: parsed.unknownN,
        charOffset: parsed.charOffset,
        percentage: parsed.percentage,
      }),
      '1700000000000*2@0#105:40.0%'
    );
  });

  it('falls back to id "0" when missing or non-numeric and rejects invalid strings', () => {
    assert.equal(
      formatPo({ chapter: 3, charOffset: 107, percentage: 0.9 }),
      '0*3@0#107:90.0%'
    );
    assert.equal(parsePo(''), null);
    assert.equal(parsePo('not-a-po-file'), null);
    assert.equal(isPoPath('Book.epub.po'), true);
    assert.equal(isPoPath('Book.epub.PO'), true);
    assert.equal(isPoPath('Book.epub.an'), false);
  });

  it('normalizes title keys and parses .po filenames with rsplit semantics', () => {
    assert.equal(titleKey("Test: Book&#39;s Title!"), 'testbookstitle');

    const standard = parsePoFilename('Test Books Title - Some Author.epub.po');
    assert.equal(standard.bookFilename, 'Test Books Title - Some Author.epub');
    assert.equal(standard.title, 'Test Books Title');
    assert.equal(standard.author, 'Some Author');
    assert.equal(standard.titleKey, 'testbookstitle');

    const multiDash = parsePoFilename('Part One - Subtitle - Author Name.epub.po');
    assert.equal(multiDash.title, 'Part One - Subtitle');
    assert.equal(multiDash.author, 'Author Name');

    const noAuthor = parsePoFilename('Standalone Title.pdf.po');
    assert.equal(noAuthor.bookFilename, 'Standalone Title.pdf');
    assert.equal(noAuthor.title, 'Standalone Title');
    assert.equal(noAuthor.author, null);
    assert.equal(noAuthor.titleKey, 'standalonetitle');
  });
});

describe('position mapping without local EPUBs', () => {
  it('round-trips Moon+ positions via synthetic moonreader: progress strings', () => {
    const parsed = parsePo('1700000000000*4@0#250:55.5%')!;
    const encoded = poToCrossPointProgress(parsed);
    assert.equal(encoded, 'moonreader:4@0#250');

    const restored = crossPointToPo({
      progress: encoded,
      percentage: parsed.percentage,
      moonId: parsed.id,
    });
    assert.equal(restored, '1700000000000*4@0#250:55.5%');
  });

  it('maps KOReader DocFragment XPointers to 0-based Moon+ chapters', () => {
    assert.equal(
      crossPointToPo({
        progress: '/body/DocFragment[16]/body/div[1]/p[143]',
        percentage: 0.2853,
      }),
      '0*15@0#0:28.5%'
    );
    assert.equal(
      crossPointToPo({
        progress: '/body/DocFragment/body/p[1]',
        percentage: 0.05,
        moonId: '42',
      }),
      '42*0@0#0:5.0%'
    );
  });

  it('falls back to chapter 0 and offset 0 for non-XPath progress strings', () => {
    assert.equal(
      crossPointToPo({
        progress: '12',
        percentage: 0.333,
      }),
      '0*0@0#0:33.3%'
    );
  });
});
