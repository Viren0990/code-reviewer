import type { CrawledFile } from './crawler.util';

export interface ExistingFile {
  id: string;
  filePath: string;
  contentHash: string;
}

export interface FileSyncPlan {
  added: CrawledFile[];
  /** Files whose row is kept (same id) but whose content is replaced. */
  changed: { id: string; file: CrawledFile }[];
  removedIds: string[];
  unchanged: number;
}

/**
 * What to do with each file, comparing the database with a fresh crawl (Day 11). Pure,
 * so the rules are tested without a database. Content hashes, not a git diff, decide
 * what changed: that needs no history, so a force-push or a missed webhook can't
 * confuse it.
 */
export function planFileSync(
  existing: readonly ExistingFile[],
  crawled: readonly CrawledFile[],
  full = false,
): FileSyncPlan {
  const byPath = new Map(existing.map((row) => [row.filePath, row]));
  const plan: FileSyncPlan = {
    added: [],
    changed: [],
    removedIds: [],
    unchanged: 0,
  };

  for (const file of crawled) {
    const row = byPath.get(file.filePath);
    byPath.delete(file.filePath);
    if (!row) plan.added.push(file);
    else if (full || row.contentHash !== file.contentHash)
      plan.changed.push({ id: row.id, file });
    else plan.unchanged++;
  }
  // What's left in the map wasn't in the crawl: deleted, renamed away, or now filtered out.
  plan.removedIds = [...byPath.values()].map((row) => row.id);
  return plan;
}
