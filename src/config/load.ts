import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import {
  curriculumFileSchema,
  modelsFileSchema,
  schedulesFileSchema,
  settingsSchema,
  sourcesFileSchema,
  topicsFileSchema,
  type CurriculumFile,
  type ModelsFile,
  type SchedulesFile,
  type Settings,
  type SourceConfig,
  type TopicsFile,
} from '../schemas/config.ts';
import { sha256Hex } from '../util/hash.ts';

export interface AppConfig {
  sources: SourceConfig[];
  topics: TopicsFile;
  settings: Settings;
  schedules: SchedulesFile;
  /** config/curriculum.json: the Sunday Claude Code lessons, easiest first. */
  curriculum: CurriculumFile;
  /** config/models.json, or null when the user has not supplied one (live LLM calls refused). */
  models: ModelsFile | null;
  /** Hash of all config files; part of idempotency keys in later phases. */
  configVersion: string;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

function parseFile<S extends z.ZodType>(dir: string, file: string, schema: S): { value: z.infer<S>; raw: string } {
  const path = join(dir, file);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ConfigError(`Cannot read ${path}: ${String(error)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON: ${String(error)}`);
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new ConfigError(`${path} is invalid:\n${issues}`);
  }
  return { value: result.data, raw };
}

function assertTimeZone(tz: string, where: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new ConfigError(`${where}: unknown time zone "${tz}"`);
  }
}

export function loadConfig(dir: string): AppConfig {
  const sources = parseFile(dir, 'sources.json', sourcesFileSchema);
  const topics = parseFile(dir, 'topics.json', topicsFileSchema);
  const settings = parseFile(dir, 'settings.json', settingsSchema);
  const schedules = parseFile(dir, 'schedules.json', schedulesFileSchema);
  const curriculum = parseFile(dir, 'curriculum.json', curriculumFileSchema);
  const models = existsSync(join(dir, 'models.json')) ? parseFile(dir, 'models.json', modelsFileSchema) : null;

  assertTimeZone(settings.value.timezone, 'settings.json');
  assertTimeZone(schedules.value.timezone, 'schedules.json');
  if (settings.value.timezone !== schedules.value.timezone) {
    throw new ConfigError('settings.json and schedules.json must use the same timezone');
  }
  const topicIds = new Set(topics.value.topics.map((t) => t.id));
  for (const source of sources.value.sources) {
    for (const topic of source.topics) {
      if (!topicIds.has(topic)) throw new ConfigError(`source ${source.id} references unknown topic ${topic}`);
    }
  }

  return {
    sources: sources.value.sources,
    topics: topics.value,
    settings: settings.value,
    schedules: schedules.value,
    curriculum: curriculum.value,
    models: models?.value ?? null,
    configVersion: sha256Hex([sources.raw, topics.raw, settings.raw, schedules.raw, curriculum.raw, models?.raw ?? ''].join('\n')).slice(0, 16),
  };
}
