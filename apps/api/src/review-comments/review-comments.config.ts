import type { Severity } from '../llm/review-prompt';

/**
 * What a generated comment must pass before it may be posted (Day 17). Model output is
 * untrusted data, as much as the PR it read: every rule here is enforced in code, not
 * asked for in the prompt.
 */

/**
 * The lowest severity that is posted. Suggestions are the least precise and the most
 * like nitpicking, the kind of comment that teaches people to ignore a reviewer; and
 * Day 16 found precision is the weak spot. Raise it to 'critical' to post only the surest.
 */
export const MIN_SEVERITY: Severity = 'warning';

/** At most this many comments per review, most severe first. A review with 30 comments
 *  doesn't get read; the cap also bounds what an injected PR could make the bot post. */
export const MAX_COMMENTS = 10;

/**
 * A comment on an unchanged line of a hunk moves to the nearest changed line within this
 * many lines; further away it's about code the PR didn't change, and is dropped.
 */
export const SNAP_DISTANCE = 3;

/** Two comments on one file whose words overlap this much (Jaccard) say the same thing:
 *  they become one comment that lists the other lines. */
export const SAME_ISSUE_SIMILARITY = 0.6;

/** Bodies shorter than this say nothing useful ("Bug here."). */
export const MIN_BODY_CHARS = 25;

/** Longer bodies are cut at a sentence boundary; a review comment is not an essay. */
export const MAX_BODY_CHARS = 1_200;
