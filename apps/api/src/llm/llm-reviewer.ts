import type {
  CountTokens,
  ReviewContext,
} from '../review-context/build-review-context';
import {
  LlmGenerationError,
  type ChatResponse,
  type ChatUsage,
  type LlmClient,
} from './llm.client';
import { REVIEW_TEMPERATURE } from './llm.config';
import {
  REVIEW_SCHEMA,
  reviewMessages,
  SEVERITIES,
  type Severity,
} from './review-prompt';

/** A comment as the model wrote it. Day 17 checks it against the diff before anything is posted. */
export interface GeneratedComment {
  path: string;
  line: number;
  severity: Severity;
  body: string;
  /** 1-based batch it came from. */
  batch: number;
}

export interface BatchUsage extends ChatUsage {
  batch: number;
  /** Our count of the prompt (Day 15's tokenizer), to compare with the provider's promptTokens. */
  estimatedPromptTokens: number;
  finishReason: string;
  ms: number;
  /** Set when this batch produced no usable answer (cut off, or not the agreed JSON). */
  problem?: string;
  /** Set when the first reply was unusable and a repair request was sent (Day 17). */
  repaired?: boolean;
}

export interface GeneratedReview {
  model: string;
  comments: GeneratedComment[];
  usage: BatchUsage[];
}

/**
 * One model call per Day 15 batch, in order (the per-minute token limit makes them
 * sequential anyway). A batch whose answer is cut off or malformed is recorded and
 * skipped; the other batches' comments still count.
 */
export async function generateReview(
  llm: LlmClient,
  context: ReviewContext,
  count: CountTokens,
  model = llm.provider.model,
): Promise<GeneratedReview> {
  const comments: GeneratedComment[] = [];
  const usage: BatchUsage[] = [];

  for (const [i, batch] of context.batches.entries()) {
    const others = context.batches
      .flatMap((b) => b.files)
      .filter((f) => !batch.files.includes(f));
    const messages = reviewMessages(batch.prompt, [...new Set(others)]);
    const estimatedPromptTokens = messages.reduce(
      (n, m) => n + count(m.content),
      0,
    );
    let response: ChatResponse;
    try {
      response = await llm.chat({
        model,
        messages,
        schema: REVIEW_SCHEMA,
        maxOutputTokens: llm.provider.maxOutputTokens,
        temperature: REVIEW_TEMPERATURE,
        reasoningEffort: llm.provider.reasoningEffort,
        estimatedTokens: estimatedPromptTokens,
      });
    } catch (error) {
      // Twice a reply that broke the schema: lose this batch, keep the others.
      if (!(error instanceof LlmGenerationError)) throw error;
      usage.push({
        batch: i + 1,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        estimatedPromptTokens,
        finishReason: 'json_validate_failed',
        ms: 0,
        problem: `the reply broke the JSON schema twice; it began: ${JSON.stringify(error.failedGeneration.slice(0, 200))}`,
      });
      continue;
    }

    let parsed = parseReview(response.content, response.finishReason);
    const batchUsage: BatchUsage = {
      batch: i + 1,
      ...response.usage,
      estimatedPromptTokens,
      finishReason: response.finishReason,
      ms: response.ms,
    };

    // One repair request (Day 17) when the reply isn't usable JSON at all. Not for a
    // cut-off reply: asking again would hit the same output limit.
    if (parsed.unusable && response.finishReason !== 'length') {
      const repair = await llm.chat({
        model,
        messages: [
          ...messages,
          { role: 'assistant', content: response.content },
          { role: 'user', content: REPAIR_REQUEST },
        ],
        schema: REVIEW_SCHEMA,
        maxOutputTokens: llm.provider.maxOutputTokens,
        temperature: 0,
        reasoningEffort: llm.provider.reasoningEffort,
        estimatedTokens: estimatedPromptTokens + count(response.content),
      });
      const again = parseReview(repair.content, repair.finishReason);
      batchUsage.promptTokens += repair.usage.promptTokens;
      batchUsage.completionTokens += repair.usage.completionTokens;
      batchUsage.reasoningTokens += repair.usage.reasoningTokens;
      batchUsage.ms += repair.ms;
      batchUsage.finishReason = repair.finishReason;
      batchUsage.repaired = true;
      parsed = again.unusable
        ? {
            ...again,
            problem: `${again.problem} (also after a repair request)`,
          }
        : again;
    }
    if (parsed.problem) batchUsage.problem = parsed.problem;
    usage.push(batchUsage);
    comments.push(...parsed.comments.map((c) => ({ ...c, batch: i + 1 })));
  }
  return { model, comments, usage };
}

/**
 * The reply as comments, or why it can't be used. Strict structured output makes the
 * shape nearly certain; "nearly" is why it's still checked (a cut-off reply isn't JSON).
 * Deeper checks (is that line in the diff?) are Day 17's.
 */
export function parseReview(
  content: string,
  finishReason = 'stop',
): ParsedReview {
  if (finishReason === 'length')
    return {
      comments: [],
      problem: 'the reply hit the output limit and was cut off',
      unusable: true,
    };
  const data = parseJsonLoosely(content);
  if (data === undefined)
    return { comments: [], problem: 'the reply was not JSON', unusable: true };
  const list = (data as { comments?: unknown })?.comments;
  if (!Array.isArray(list))
    return {
      comments: [],
      problem: 'the reply has no comments list',
      unusable: true,
    };
  const comments = (list as unknown[]).filter(isComment);
  // Keep the good ones: one malformed comment shouldn't cost the batch's others.
  if (comments.length < list.length)
    return {
      comments,
      problem: `${list.length - comments.length} comments did not match the schema`,
    };
  return { comments };
}

export interface ParsedReview {
  comments: Omit<GeneratedComment, 'batch'>[];
  problem?: string;
  /** Nothing in the reply could be read: worth one repair request. */
  unusable?: boolean;
}

/** Sent after an unusable reply, with that reply as the assistant's turn (Day 17). */
export const REPAIR_REQUEST =
  'Your reply above could not be read as the JSON object the instructions describe. ' +
  'Reply again with only that JSON object: no prose and no code fence. ' +
  'If you found no problems, reply {"comments": []}.';

/**
 * The repairs that cost nothing: JSON in a ```json fence, or after a sentence. Without
 * strict structured output (DeepSeek's json_object mode) models still do both sometimes.
 */
export function parseJsonLoosely(content: string): unknown {
  const attempts = [
    content,
    content.replace(/^\s*```(?:json)?\s*\n?|\n?```\s*$/g, ''),
    content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1),
  ];
  for (const text of attempts) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // try the next
    }
  }
  return undefined;
}

/** The model's output is untrusted data: check every field, assume nothing. */
function isComment(value: unknown): value is Omit<GeneratedComment, 'batch'> {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.path === 'string' &&
    Number.isInteger(c.line) &&
    SEVERITIES.includes(c.severity as Severity) &&
    typeof c.body === 'string' &&
    c.body.trim() !== ''
  );
}

/** One line for logs. */
export function describeGeneratedReview({
  comments,
  usage,
}: GeneratedReview): string {
  const tokens = usage.reduce(
    (n, u) => n + u.promptTokens + u.completionTokens,
    0,
  );
  const bySeverity = SEVERITIES.map(
    (s) => `${comments.filter((c) => c.severity === s).length} ${s}`,
  ).join(', ');
  const problems = usage
    .filter((u) => u.problem)
    .map((u) => `batch ${u.batch}: ${u.problem}`);
  return `${comments.length} comments (${bySeverity}) from ${usage.length} calls, ${tokens} tokens${problems.length ? `; ${problems.join('; ')}` : ''}`;
}
