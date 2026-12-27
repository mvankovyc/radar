import { XMLParser } from 'fast-xml-parser';
import { SyntaxValidator } from 'fast-xml-validator';

const ARRAY_TAGS = new Set(['entry', 'item', 'author', 'link', 'category', 'dc:creator']);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

const validator = new SyntaxValidator({ multipleRoots: false, docType: { maxEntityCount: 0 } });

export class XmlParseError extends Error {
  override name = 'XmlParseError';
}

/** Parse untrusted XML into plain objects. No DTD/external entity resolution. */
export function parseXml(text: string): Record<string, unknown> {
  if (/<!DOCTYPE[^>]*\[/i.test(text) || /<!ENTITY/i.test(text)) throw new XmlParseError('DTD/entity declarations are not accepted');
  try {
    validator.validate(text);
  } catch (error) {
    // fast-xml-validator 1.4.4 declares ValidationError in its types but does not export it at runtime.
    if (error instanceof Error && error.name === 'ValidationError') {
      const line = (error as Error & { line?: unknown }).line;
      throw new XmlParseError(`malformed XML: ${error.message}${typeof line === 'number' ? ` (line ${line})` : ''}`);
    }
    throw error;
  }
  const parsed: unknown = parser.parse(text);
  if (parsed === null || typeof parsed !== 'object') throw new XmlParseError('XML root is not an element');
  return parsed as Record<string, unknown>;
}

/** Text content of a parsed node that may be a string or `{ '#text': ... }`. */
export function textOf(node: unknown): string | null {
  if (typeof node === 'string') return node;
  if (node !== null && typeof node === 'object' && '#text' in node) {
    const text = node['#text'];
    return typeof text === 'string' ? text : null;
  }
  return null;
}

export function attr(node: unknown, name: string): string | null {
  if (node === null || typeof node !== 'object') return null;
  const value = (node as Record<string, unknown>)[`@_${name}`];
  return typeof value === 'string' ? value : null;
}

export function asArray(node: unknown): unknown[] {
  if (node === undefined || node === null) return [];
  return Array.isArray(node) ? node : [node];
}

export function child(node: unknown, name: string): unknown {
  if (node === null || typeof node !== 'object') return undefined;
  return (node as Record<string, unknown>)[name];
}
