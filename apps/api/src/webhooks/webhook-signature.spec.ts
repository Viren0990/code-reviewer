import { signWebhookBody, verifyWebhookSignature } from './webhook-signature';

const secret = 'a'.repeat(64);
const body = Buffer.from('{"action":"opened","number":1}');

describe('verifyWebhookSignature', () => {
  it('accepts the HMAC of the exact body under our secret', () => {
    expect(
      verifyWebhookSignature(secret, body, signWebhookBody(secret, body)),
    ).toBe(true);
  });

  it("matches GitHub's documented example", () => {
    // From GitHub's docs, "Validating webhook deliveries": secret "It's a Secret to Everybody", payload "Hello, World!".
    const expected =
      'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
    expect(
      verifyWebhookSignature(
        "It's a Secret to Everybody",
        Buffer.from('Hello, World!'),
        expected,
      ),
    ).toBe(true);
  });

  it('rejects a body changed by even one byte', () => {
    const tampered = Buffer.from('{"action":"opened","number":2}');
    expect(
      verifyWebhookSignature(secret, tampered, signWebhookBody(secret, body)),
    ).toBe(false);
  });

  it('rejects the same JSON re-serialized: the signature covers bytes, not meaning', () => {
    const reformatted = Buffer.from(
      JSON.stringify(JSON.parse(body.toString()), null, 2),
    );
    expect(
      verifyWebhookSignature(
        secret,
        reformatted,
        signWebhookBody(secret, body),
      ),
    ).toBe(false);
  });

  it('rejects a signature made with another secret', () => {
    expect(
      verifyWebhookSignature(
        secret,
        body,
        signWebhookBody('b'.repeat(64), body),
      ),
    ).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    [
      'without the sha256= prefix',
      signWebhookBody(secret, body).slice('sha256='.length),
    ],
    ['the old SHA-1 format', 'sha1=0123456789abcdef0123456789abcdef01234567'],
    ['truncated', signWebhookBody(secret, body).slice(0, -1)],
  ])('rejects a header that is %s, without throwing', (_, header) => {
    expect(verifyWebhookSignature(secret, body, header)).toBe(false);
  });
});
