import {
  AutoTokenizer,
  type PreTrainedTokenizer,
} from '@huggingface/transformers';
import { REVIEW_TOKENIZER } from './review-context.config';

// Loaded once per process (a few MB, downloaded on first use and cached on disk).
let tokenizerPromise: Promise<PreTrainedTokenizer> | null = null;

/** Counts tokens the way the reviewing model will, without the special tokens it adds once per message. */
export async function reviewTokenCounter(): Promise<(text: string) => number> {
  tokenizerPromise ??= AutoTokenizer.from_pretrained(REVIEW_TOKENIZER);
  tokenizerPromise.catch(() => (tokenizerPromise = null)); // a failed download must not be cached forever
  const tokenizer = await tokenizerPromise;
  return (text) => tokenizer.encode(text, { add_special_tokens: false }).length;
}
