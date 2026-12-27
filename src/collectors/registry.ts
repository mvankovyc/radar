import type { AdapterId } from '../schemas/config.ts';
import { arxivCollector } from './arxiv.ts';
import { htmlCollector } from './html.ts';
import { huggingFaceCollector } from './huggingface.ts';
import { rssCollector } from './rss.ts';
import type { Collector } from './types.ts';

export const collectors: Record<AdapterId, Collector> = {
  arxiv: arxivCollector,
  'huggingface-daily': huggingFaceCollector,
  rss: rssCollector,
  html: htmlCollector,
};
