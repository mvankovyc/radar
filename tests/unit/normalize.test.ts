import { describe, expect, it } from 'vitest';
import {
  htmlToText, normalizeDoi, normalizeUrl, parseArxivRef, titleAuthorSignature, titleSimilarity,
} from '../../src/services/normalize.ts';
import { parseSourceDate } from '../../src/util/time.ts';

describe('parseArxivRef', () => {
  it.each([
    ['2401.01234', { id: '2401.01234', version: null }],
    ['2401.01234v3', { id: '2401.01234', version: 3 }],
    ['http://arxiv.org/abs/2401.01234v2', { id: '2401.01234', version: 2 }],
    ['https://arxiv.org/pdf/2401.0123v1', { id: '2401.0123', version: 1 }],
    ['arXiv:2312.99999', { id: '2312.99999', version: null }],
    ['http://arxiv.org/abs/hep-ex/0307015v1', { id: 'hep-ex/0307015', version: 1 }],
    ['math.GT/0309136', { id: 'math.GT/0309136', version: null }],
  ])('parses %s', (input, expected) => {
    expect(parseArxivRef(input)).toEqual(expected);
  });

  it.each(['not-an-identifier', '2413.01234', 'http://arxiv.org/abs/', '12345'])('rejects %s', (input) => {
    expect(parseArxivRef(input)).toBeNull();
  });
});

describe('normalizeDoi', () => {
  it('extracts and lowercases DOIs from URLs and text', () => {
    expect(normalizeDoi('https://doi.org/10.1145/ABC.123')).toBe('10.1145/abc.123');
    expect(normalizeDoi('doi: 10.5555/X.1).')).toBe('10.5555/x.1');
    expect(normalizeDoi('no doi here')).toBeNull();
    expect(normalizeDoi(null)).toBeNull();
  });
});

describe('normalizeUrl', () => {
  it('canonicalizes scheme, host, tracking params, fragment and trailing slash', () => {
    expect(normalizeUrl('http://WWW.Example.com/post/?utm_source=feed&b=2&a=1#top')).toBe('https://example.com/post?a=1&b=2');
    expect(normalizeUrl('https://example.com/a/b/')).toBe('https://example.com/a/b');
    expect(normalizeUrl('https://example.com/')).toBe('https://example.com/');
  });
  it('rejects non-web URLs', () => {
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeUrl('not a url')).toBeNull();
  });
});

describe('parseSourceDate', () => {
  it('normalizes to UTC ISO and never invents a date', () => {
    expect(parseSourceDate('2026-12-18T17:00:00-05:00')).toBe('2026-12-18T22:00:00.000Z');
    expect(parseSourceDate('Fri, 18 Dec 2026 10:00:00 GMT')).toBe('2026-12-18T10:00:00.000Z');
    expect(parseSourceDate('')).toBeNull();
    expect(parseSourceDate('yesterday')).toBeNull();
    expect(parseSourceDate(undefined)).toBeNull();
    expect(parseSourceDate('1970-01-01T00:00:00Z')).toBeNull();
  });
});

describe('htmlToText', () => {
  it('drops scripts and tags and decodes entities', () => {
    expect(htmlToText('<p>Hi &amp; bye</p><script>alert("x")</script><b>ok</b>&#x27;')).toBe("Hi & bye ok '");
  });
});

describe('title signatures and similarity', () => {
  it('builds order-independent author signatures', () => {
    expect(titleAuthorSignature('A Study of Agents', ['Ada Lovelace', 'Alan Turing'])).toBe(titleAuthorSignature('a study of AGENTS!', ['Alan Turing', 'Ada Lovelace']));
    expect(titleAuthorSignature('Short', ['X'])).toBeNull();
    expect(titleAuthorSignature('A Study of Agents', [])).toBeNull();
  });
  it('scores near-identical titles high and unrelated titles low', () => {
    expect(titleSimilarity('Replay Harnesses for Agents', 'Replay Harness for Agent')).toBe(1);
    expect(titleSimilarity('Replay Harnesses for Agents', 'Graph Coloring Bounds')).toBe(0);
  });
});
