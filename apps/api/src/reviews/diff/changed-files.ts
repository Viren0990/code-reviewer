import {
  commentableLines,
  parsePatch,
  PatchParseError,
  type DiffHunk,
} from './patch';

/** One file of `GET /repos/{owner}/{repo}/pulls/{number}/files`, as GitHub returns it. */
export interface GithubPullRequestFile {
  filename: string;
  status:
    | 'added'
    | 'removed'
    | 'modified'
    | 'renamed'
    | 'copied'
    | 'changed'
    | 'unchanged';
  /** Set for renamed (and copied) files. */
  previous_filename?: string;
  additions: number;
  deletions: number;
  /** Missing for binary files, and when the file's diff is too large for GitHub to include. */
  patch?: string;
}

/** Why a file isn't sent for review. */
export type NotReviewedReason =
  'removed' | 'generated' | 'no-patch' | 'unparseable' | 'unchanged';

export interface ChangedFile {
  path: string;
  /** The path before a rename; null otherwise. */
  previousPath: string | null;
  status: GithubPullRequestFile['status'];
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  /** Null when the file is reviewed. */
  notReviewed: NotReviewedReason | null;
}

/** One added line, the unit Day 13 maps to symbols. */
export interface AddedLine {
  path: string;
  newLine: number;
  text: string;
}

// Lockfiles, build output, vendored code, snapshots, generated protobuf code: nobody
// reviews these line by line, and they'd crowd the real changes out of the context.
const GENERATED_PATTERNS: readonly RegExp[] = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|Cargo\.lock|go\.sum|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock)$/,
  /(^|\/)(node_modules|vendor|dist|build|out|coverage|\.next)\//,
  /(^|\/)__snapshots__\/|\.snap$/,
  /\.(min|bundle)\.(js|mjs|cjs|css)$|\.map$/,
  /\.pb\.go$|_pb2\.pyi?$|\.generated\.\w+$|\.g\.dart$/,
];

export function isGeneratedPath(path: string): boolean {
  return GENERATED_PATTERNS.some((pattern) => pattern.test(path));
}

export function toChangedFile(file: GithubPullRequestFile): ChangedFile {
  const base = {
    path: file.filename,
    previousPath: file.previous_filename ?? null,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
  };
  const skip = (
    notReviewed: NotReviewedReason,
    hunks: DiffHunk[] = [],
  ): ChangedFile => ({ ...base, hunks, notReviewed });

  let hunks: DiffHunk[] = [];
  if (file.patch) {
    try {
      hunks = parsePatch(file.patch);
    } catch (error) {
      if (error instanceof PatchParseError) return skip('unparseable');
      throw error;
    }
  }

  // A deleted file has no new lines to comment on; its removal shows up in the callers it breaks (Day 13).
  if (file.status === 'removed') return skip('removed', hunks);
  if (isGeneratedPath(file.filename)) return skip('generated', hunks);
  // A pure rename (or mode change) has no patch and nothing to review.
  if (file.additions + file.deletions === 0) return skip('unchanged', hunks);
  if (!file.patch) return skip('no-patch');
  return { ...base, hunks, notReviewed: null };
}

export function addedLines(file: ChangedFile): AddedLine[] {
  return file.hunks.flatMap((hunk) =>
    hunk.lines
      .filter((line) => line.type === 'add')
      .map((line) => ({
        path: file.path,
        newLine: line.newLine!,
        text: line.text,
      })),
  );
}

export function commentableLinesOf(file: ChangedFile): Set<number> {
  return commentableLines(file.hunks);
}

/** Above either limit the PR is SKIPPED: a useful review of it wouldn't fit any context window. */
export const MAX_REVIEWED_FILES = 50;
export const MAX_REVIEWED_LINES = 1500;

export interface DiffSummary {
  files: number;
  reviewedFiles: number;
  /** Added plus deleted lines in reviewed files. */
  reviewedLines: number;
  notReviewed: Partial<Record<NotReviewedReason, number>>;
}

export function summarize(files: readonly ChangedFile[]): DiffSummary {
  const reviewed = files.filter((f) => f.notReviewed === null);
  const notReviewed: DiffSummary['notReviewed'] = {};
  for (const file of files) {
    if (file.notReviewed)
      notReviewed[file.notReviewed] = (notReviewed[file.notReviewed] ?? 0) + 1;
  }
  return {
    files: files.length,
    reviewedFiles: reviewed.length,
    reviewedLines: reviewed.reduce(
      (sum, f) => sum + f.additions + f.deletions,
      0,
    ),
    notReviewed,
  };
}

/** Null if the PR can be reviewed, otherwise the reason it is skipped. */
export function skipReasonFor(summary: DiffSummary): string | null {
  if (summary.reviewedFiles === 0)
    return 'nothing to review: only removed, generated or unchanged files';
  if (summary.reviewedFiles > MAX_REVIEWED_FILES) {
    return `too large: ${summary.reviewedFiles} files to review (limit ${MAX_REVIEWED_FILES})`;
  }
  if (summary.reviewedLines > MAX_REVIEWED_LINES) {
    return `too large: ${summary.reviewedLines} changed lines (limit ${MAX_REVIEWED_LINES})`;
  }
  return null;
}
