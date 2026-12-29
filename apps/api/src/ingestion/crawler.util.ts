import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const MAX_TOTAL_SIZE = 500 * 1024 * 1024; // 500MB
const MAX_FILE_SIZE = 500 * 1024; // 500KB

const BLOCKED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.vscode',
  '.idea',
  'vendor',
  '__pycache__',
]);

const BLOCKED_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.exe',
  '.dll',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp4',
  '.mp3',
]);

/** Build output and source maps: generated, so nobody reviews them. */
const GENERATED_FILE_PATTERN = /\.(min|bundle)\.(js|mjs|cjs|css)$|\.map$/i;

/** Minified code puts a whole program on a few lines. */
const MAX_LINE_LENGTH = 1000;
const MAX_AVERAGE_LINE_LENGTH = 200;

/**
 * Minifiers strip whitespace; prose keeps it. Measured: minified jQuery, lodash, React
 * and Bootstrap lines are 0.9–5.2% whitespace, an unwrapped JSDoc paragraph in ky's
 * HTTPError.ts is 14.7%. A long line only counts as minified below this ratio.
 */
const MIN_WHITESPACE_RATIO = 0.1;

/** Prose can have long unwrapped paragraphs without being minified. */
const PROSE_EXTENSIONS = new Set(['.md', '.mdx', '.txt']);

const LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
};

export interface CrawledFile {
  filePath: string;
  extension: string;
  rawContent: string;
  language: string | null;
  size: number;
  contentHash: string;
}

/**
 * Checks if a buffer contains a null byte (\0).
 * Null bytes are a strong indicator of a binary file, even if it has a text-like extension.
 */
function isBinary(buffer: Buffer): boolean {
  for (let i = 0; i < buffer.length && i < 4096; i++) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

function whitespaceRatio(text: string): number {
  if (text.length === 0) return 1;
  let spaces = 0;
  for (const char of text)
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r')
      spaces++;
  return spaces / text.length;
}

/**
 * True for bundled or minified code, judged by line lengths since the name may not say
 * so. A long line alone isn't enough: a doc comment written as one long paragraph is
 * long too (it made the crawler drop ky's HTTPError.ts until Day 13). Minified code is
 * also dense: almost no whitespace.
 */
export function isMinified(content: string): boolean {
  const lines = content.split(/\r?\n/);
  const dense = (text: string) => whitespaceRatio(text) < MIN_WHITESPACE_RATIO;
  if (lines.some((line) => line.length > MAX_LINE_LENGTH && dense(line)))
    return true;
  return (
    content.length / lines.length > MAX_AVERAGE_LINE_LENGTH && dense(content)
  );
}

export async function crawlRepository(baseDir: string): Promise<CrawledFile[]> {
  const results: CrawledFile[] = [];
  let totalSize = 0;

  async function walk(currentPath: string, relativeDir: string) {
    const entries = await fs.readdir(currentPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      const relativePath = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;

      if (entry.isDirectory()) {
        if (!BLOCKED_DIRS.has(entry.name)) {
          await walk(fullPath, relativePath);
        }
      } else if (entry.isFile()) {
        // Skip explicitly blocked lockfiles
        if (
          entry.name === 'package-lock.json' ||
          entry.name === 'yarn.lock' ||
          entry.name === 'pnpm-lock.yaml'
        ) {
          continue;
        }

        const ext = path.extname(entry.name).toLowerCase();

        if (
          BLOCKED_EXTENSIONS.has(ext) ||
          GENERATED_FILE_PATTERN.test(entry.name)
        ) {
          continue;
        }

        const stats = await fs.stat(fullPath);

        if (stats.size === 0 || stats.size > MAX_FILE_SIZE) {
          continue;
        }

        // Read file to check for binary and extract content
        const buffer = await fs.readFile(fullPath);

        if (isBinary(buffer)) {
          continue;
        }

        const content = buffer.toString('utf-8');

        if (!PROSE_EXTENSIONS.has(ext) && isMinified(content)) {
          continue;
        }

        const language = LANGUAGE_MAP[ext] || null;

        totalSize += stats.size;
        // Checked per file so a single large directory can't blow past the limit
        if (totalSize > MAX_TOTAL_SIZE) {
          throw new Error('Repository exceeds the 500MB total size limit.');
        }

        const contentHash = crypto
          .createHash('sha256')
          .update(buffer)
          .digest('hex');

        results.push({
          filePath: relativePath,
          extension: ext,
          rawContent: content,
          language,
          size: stats.size,
          contentHash,
        });
      }
    }
  }

  await walk(baseDir, '');
  return results;
}
