import { z } from 'zod';
import type { HfParams } from '../schemas/config.ts';
import { sourceRecordSchema } from '../schemas/records.ts';
import { cleanText, parseArxivRef } from '../services/normalize.ts';
import { DAY_MS, parseSourceDate } from '../util/time.ts';
import { fetchLogged, recordFailure } from './fetch.ts';
import { countFields, emptyResult, type CollectionRequest, type CollectionResult, type Collector } from './types.ts';

/**
 * Hugging Face Daily Papers (verified 2026-12-24).
 * - Endpoint and query parameters: Hub OpenAPI spec (huggingface.co/.well-known/openapi.md),
 *   `GET /api/daily_papers` with optional `p`, `limit`, `date`, `week`, `month`, `submitter`, `sort`.
 *   The spec gives no response schema.
 * - Response fields: the official client `huggingface_hub` (`HfApi.list_daily_papers`, `PaperInfo`)
 *   reads `paper.id` (arXiv id), `paper.authors[].name`, `paper.summary`, `paper.upvotes`,
 *   `paper.publishedAt` (paper publication), `title`; the listing date is `paper.submittedOnDailyAt`
 *   (the client also falls back to top-level `publishedAt`, which live data shows is the paper's
 *   publication time, not the listing date). Defaults: page `p` 0, `limit` 50; `p` pages by `limit`.
 * Live check 2026-12-24: 2026-12-22 had 54 papers (50 + 4 on p=1), so pagination is required.
 * Fields stay optional because no schema is published; `radar health --source hf-daily-papers`
 * checks a live response (parse share, field coverage) without storing it.
 */
export const HF_DAILY_PAPERS_API = 'https://huggingface.co/api/daily_papers';
/** Documented client default page size; a full page means another page may exist. */
export const HF_PAGE_SIZE = 50;
/** Bound on pages per day (5 × 50 papers), well above observed daily volumes. */
const HF_MAX_PAGES = 5;

const hfEntrySchema = z.looseObject({
  paper: z.looseObject({
    id: z.string(),
    title: z.string().optional(),
    summary: z.string().optional(),
    publishedAt: z.string().optional(),
    upvotes: z.number().optional(),
    authors: z.array(z.looseObject({ name: z.string().optional() })).optional(),
    submittedOnDailyAt: z.string().optional(),
  }),
  title: z.string().optional(),
  publishedAt: z.string().optional(),
});

/** UTC calendar dates covered by the window, newest first. */
export function windowDates(start: string, end: string, maxDays: number): string[] {
  const out: string[] = [];
  const startDay = Date.parse(start.slice(0, 10));
  for (let t = Date.parse(end.slice(0, 10)); t >= startDay && out.length < maxDays; t -= DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export const huggingFaceCollector: Collector = {
  async collect(request: CollectionRequest, signal: AbortSignal): Promise<CollectionResult> {
    const params = request.source.params as HfParams;
    // Daily lists can legitimately be empty (weekends), so no structural minimum per run.
    const result = emptyResult(0);
    const dates = windowDates(request.window.start, request.window.end, params.maxDays);
    const allDays = windowDates(request.window.start, request.window.end, 366);
    if (allDays.length > dates.length) {
      result.truncated = true;
      result.notes.push(`window spans ${allDays.length} days; fetched the latest ${dates.length} (maxDays)`);
    }

    try {
      for (const date of dates) {
        if (result.records.length >= request.source.maxItems) {
          result.truncated = true;
          result.notes.push(`stopped at maxItems=${request.source.maxItems}`);
          break;
        }
        for (let page = 0; page < HF_MAX_PAGES; page++) {
          const query: Record<string, string> = { date, limit: String(HF_PAGE_SIZE) };
          if (page > 0) query.p = String(page);
          const url = `${HF_DAILY_PAPERS_API}?${new URLSearchParams(query).toString()}`;
          const response = await fetchLogged(request, url, { accept: 'application/json', conditional: true }, result.fetches, signal);
          if (response.kind === 'not_modified') {
            result.signals.documentsNotModified++;
            break;
          }
          result.signals.documentsFetched++;

          let json: unknown;
          try {
            json = JSON.parse(response.body);
          } catch {
            throw new Error(`invalid JSON from ${url}`);
          }
          const list = z.array(z.unknown()).safeParse(json);
          if (!list.success) throw new Error(`unexpected response shape from ${url} (expected array)`);
          result.signals.unitsFound += list.data.length;

          for (const raw of list.data) {
            const entry = hfEntrySchema.safeParse(raw);
            if (!entry.success) {
              result.rejected.push({ key: `${date}:?`, reason: 'entry does not match expected shape' });
              continue;
            }
            const paper = entry.data.paper;
            const ref = parseArxivRef(paper.id);
            const title = cleanText(paper.title ?? entry.data.title ?? '');
            const record = sourceRecordSchema.safeParse({
              sourceId: request.source.id,
              type: 'paper',
              title,
              abstract: paper.summary === undefined || cleanText(paper.summary) === '' ? null : cleanText(paper.summary),
              authors: (paper.authors ?? []).map((a) => cleanText(a.name ?? '')).filter((n) => n !== ''),
              originalUrl: `https://huggingface.co/papers/${encodeURIComponent(paper.id)}`,
              arxivId: ref?.id ?? null,
              arxivVersion: null,
              doi: null,
              publishedAt: parseSourceDate(paper.publishedAt),
              versionDate: null,
              // The listing date. Top-level `publishedAt` is NOT it: live responses carry the paper's
              // publication time there (observed 2026-12-24), so it is not used.
              sourceUpdatedAt: parseSourceDate(paper.submittedOnDailyAt),
              categories: [],
              popularity: paper.upvotes === undefined ? {} : { upvotes: paper.upvotes },
              reviewStatus: 'unknown',
              sourceItemKey: `${date}:${paper.id}`,
            });
            if (!record.success) {
              result.rejected.push({ key: `${date}:${paper.id}`, reason: record.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
              continue;
            }
            result.signals.unitsParsed++;
            countFields(result.signals, [record.data]);
            result.records.push(record.data);
            if (result.records.length >= request.source.maxItems) break;
          }
          if (list.data.length < HF_PAGE_SIZE || result.records.length >= request.source.maxItems) break;
          if (page === HF_MAX_PAGES - 1) {
            result.truncated = true;
            result.notes.push(`${date}: stopped after ${String(HF_MAX_PAGES)} pages of ${String(HF_PAGE_SIZE)}`);
          }
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
      recordFailure(result, error);
    }
    return result;
  },
};
