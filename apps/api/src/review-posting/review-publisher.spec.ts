import { GithubRefusedError } from '../github/github.client';
import type { ReviewComment } from '../review-comments/validate-comments';
import {
  hasMarker,
  renderComment,
  renderFallbackBody,
  renderReviewBody,
  reviewMarker,
} from './render-review';
import { ReviewPublisher, type PublishRequest } from './review-publisher';

const HEAD = 'abcdef1234567890';
const comment = (over: Partial<ReviewComment> = {}): ReviewComment => ({
  path: 'src/a.ts',
  line: 3,
  severity: 'critical',
  body: 'The limit check is off by one.',
  batch: 1,
  alsoAt: [],
  ...over,
});
const request = (over: Partial<PublishRequest> = {}): PublishRequest => ({
  owner: 'o',
  name: 'r',
  prNumber: 7,
  reviewId: 'rev-1',
  headSha: HEAD,
  model: 'deepseek-flash',
  comments: [
    comment(),
    comment({
      path: 'src/b.ts',
      line: 9,
      severity: 'warning',
      body: 'A leak.',
    }),
  ],
  rejected: [],
  ...over,
});

describe('rendering', () => {
  it('summarizes the review, says what was left out, and hides the marker', () => {
    const body = renderReviewBody(
      request({
        rejected: [
          { comment: {}, rule: 'below-threshold', reason: '' },
          { comment: {}, rule: 'below-threshold', reason: '' },
          { comment: {}, rule: 'off-diff', reason: '' },
          { comment: {}, rule: 'duplicate', reason: '' }, // merged, not left out
        ],
      }),
    );
    expect(body).toContain('### 🤖 AI review of `abcdef1`');
    expect(body).toContain('2 comments: 1 critical, 1 warning.');
    expect(body).toContain(
      '3 more were left out (2 below the severity threshold, 1 not on a line of this diff).',
    );
    expect(body).toContain('It can be wrong');
    expect(body.endsWith(reviewMarker('rev-1'))).toBe(true);
    expect(hasMarker(body, 'rev-1')).toBe(true);
    expect(hasMarker(body, 'rev-2')).toBe(false);
  });

  it('labels each line comment with its severity', () => {
    expect(renderComment(comment())).toBe(
      '🔴 **Critical**\n\nThe limit check is off by one.',
    );
  });

  it('lists the comments in the body when they cannot go on their lines, keeping the marker', () => {
    const body = renderFallbackBody(request(), 'Line could not be <resolved>');
    expect(body).toContain('(Line could not be resolved)');
    expect(body).toContain('- 🔴 **Critical** `src/a.ts:3`');
    expect(body).toContain('- 🟠 **Warning** `src/b.ts:9`');
    expect(hasMarker(body, 'rev-1')).toBe(true);
  });
});

describe('ReviewPublisher', () => {
  const github = {
    listPullRequestReviews: jest.fn(),
    getPullRequest: jest.fn(),
    createPullRequestReview: jest.fn(),
  };
  const publisher = new ReviewPublisher(github as never);

  beforeEach(() => {
    jest.resetAllMocks();
    github.listPullRequestReviews.mockResolvedValue([
      { id: 1n, body: 'a human review', commitId: HEAD },
    ]);
    github.getPullRequest.mockResolvedValue({ headSha: HEAD, state: 'open' });
    github.createPullRequestReview.mockResolvedValue(99n);
  });

  it('posts one review with a line comment per validated comment, pinned to the reviewed commit', async () => {
    await expect(publisher.publish(request(), 'tok')).resolves.toEqual({
      kind: 'posted',
      githubReviewId: 99n,
      inline: true,
    });
    const [owner, name, pr, review, token] = github.createPullRequestReview.mock
      .calls[0] as [
      string,
      string,
      number,
      { commitId: string; body: string; comments: unknown[] },
      string,
    ];
    expect([owner, name, pr, token]).toEqual(['o', 'r', 7, 'tok']);
    expect(review.commitId).toBe(HEAD);
    expect(hasMarker(review.body, 'rev-1')).toBe(true);
    expect(review.comments).toEqual([
      {
        path: 'src/a.ts',
        line: 3,
        body: '🔴 **Critical**\n\nThe limit check is off by one.',
      },
      { path: 'src/b.ts', line: 9, body: '🟠 **Warning**\n\nA leak.' },
    ]);
  });

  it('never posts twice: a review with our marker already on the PR is returned instead', async () => {
    github.listPullRequestReviews.mockResolvedValue([
      { id: 1n, body: 'a human review', commitId: HEAD },
      {
        id: 55n,
        body: `### 🤖 AI review\n${reviewMarker('rev-1')}`,
        commitId: HEAD,
      },
    ]);
    // Even if the PR has moved on since: that review is still ours, already posted.
    github.getPullRequest.mockResolvedValue({ headSha: 'new' });
    await expect(publisher.publish(request(), 'tok')).resolves.toEqual({
      kind: 'already-posted',
      githubReviewId: 55n,
    });
    expect(github.createPullRequestReview).not.toHaveBeenCalled();
  });

  it("does not mistake another review's marker for its own", async () => {
    github.listPullRequestReviews.mockResolvedValue([
      { id: 55n, body: reviewMarker('rev-0'), commitId: 'old' },
    ]);
    await expect(publisher.publish(request(), 'tok')).resolves.toMatchObject({
      kind: 'posted',
    });
  });

  it('posts nothing, and asks GitHub nothing, when there is nothing to say', async () => {
    await expect(
      publisher.publish(request({ comments: [] }), 'tok'),
    ).resolves.toEqual({ kind: 'nothing-to-post' });
    expect(github.listPullRequestReviews).not.toHaveBeenCalled();
  });

  it('does not post on a PR whose head moved on, or that is gone', async () => {
    github.getPullRequest.mockResolvedValueOnce({ headSha: 'newer' });
    await expect(publisher.publish(request(), 'tok')).resolves.toEqual({
      kind: 'superseded',
      headSha: 'newer',
    });
    github.getPullRequest.mockResolvedValueOnce(null);
    await expect(publisher.publish(request(), 'tok')).resolves.toEqual({
      kind: 'gone',
    });
    expect(github.createPullRequestReview).not.toHaveBeenCalled();
  });

  it('when GitHub cannot place the line comments (422), posts them in the review body instead', async () => {
    github.createPullRequestReview
      .mockRejectedValueOnce(
        new GithubRefusedError(422, 'Line could not be resolved'),
      )
      .mockResolvedValueOnce(100n);
    await expect(publisher.publish(request(), 'tok')).resolves.toEqual({
      kind: 'posted',
      githubReviewId: 100n,
      inline: false,
      refusal: 'Line could not be resolved',
    });
    const fallback = (
      github.createPullRequestReview.mock.calls as unknown[][]
    )[1][3] as {
      body: string;
      comments: unknown[];
    };
    expect(fallback.comments).toEqual([]);
    expect(fallback.body).toContain('`src/a.ts:3`');
    expect(hasMarker(fallback.body, 'rev-1')).toBe(true);
  });

  it('lets other refusals and outages through (the worker decides: fail now, or retry)', async () => {
    github.createPullRequestReview.mockRejectedValueOnce(
      new GithubRefusedError(403, 'Resource not accessible by integration'),
    );
    await expect(publisher.publish(request(), 'tok')).rejects.toThrow(
      'Resource not accessible',
    );
    github.createPullRequestReview.mockRejectedValueOnce(new Error('502'));
    await expect(publisher.publish(request(), 'tok')).rejects.toThrow('502');
    expect(github.createPullRequestReview).toHaveBeenCalledTimes(2);
  });
});
