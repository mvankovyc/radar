import { z } from 'zod';

/** `research_post`: official research write-up by a lab/vendor (evidence tier 1 for its own claims, vendor-reported). */
export const itemTypeSchema = z.enum(['paper', 'research_post', 'engineering_post', 'release', 'review', 'other']);
export type ItemType = z.infer<typeof itemTypeSchema>;

export const reviewStatusSchema = z.enum(['preprint', 'submitted', 'accepted', 'peer_reviewed', 'unknown']);

const isoOrNull = z.iso.datetime().nullable();

/**
 * One record as observed at one source, after adapter-level parsing but before
 * canonicalization. Every adapter must produce this shape; it is validated before persistence.
 */
export const sourceRecordSchema = z.strictObject({
  sourceId: z.string().min(1),
  type: itemTypeSchema,
  title: z.string().min(1).max(1000),
  abstract: z.string().max(20_000).nullable(),
  authors: z.array(z.string().min(1).max(300)).max(500),
  originalUrl: z.url({ protocol: /^https?$/ }),
  /** arXiv identifier without version suffix, e.g. 2401.01234 or hep-th/9901001. */
  arxivId: z.string().nullable(),
  /** arXiv version number (2 for "v2") when the source states it. */
  arxivVersion: z.int().min(1).nullable(),
  doi: z.string().nullable(),
  /** First publication date (arXiv: v1 submission). */
  publishedAt: isoOrNull,
  /** Date of the observed version (arXiv: this version's submission). */
  versionDate: isoOrNull,
  /** When the source says it last changed the entry (feed/API metadata), if distinct. */
  sourceUpdatedAt: isoOrNull,
  categories: z.array(z.string()).max(50),
  /** Popularity signals as reported by the source (discovery only, never quality). */
  popularity: z.record(z.string(), z.number()),
  reviewStatus: reviewStatusSchema,
  /** Adapter-specific identifier for the observation (feed guid, entry id). */
  sourceItemKey: z.string().min(1).max(2000),
});
export type SourceRecord = z.infer<typeof sourceRecordSchema>;
