import 'dotenv/config';
import { spawn } from 'node:child_process';
import { createAppJwt, parsePrivateKey } from '../src/github/app-jwt';
import { GITHUB_API, GITHUB_HEADERS } from '../src/github/github-api';

// Forwards the App's webhooks from smee.io to the local API (Day 8). GitHub can't reach
// localhost, so it posts to a public smee.io channel, and this relay replays each event
// here, headers and body byte for byte, so the signature still verifies.
// Usage: npm run webhooks:relay   (with the API running: npm run start:dev)

async function main() {
  const jwt = createAppJwt(
    process.env.GITHUB_APP_ID!,
    parsePrivateKey(process.env.GITHUB_PRIVATE_KEY!),
  );
  const res = await fetch(`${GITHUB_API}/app/hook/config`, {
    headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok)
    throw new Error(
      `GitHub answered ${res.status} for the App's webhook config`,
    );

  const { url } = (await res.json()) as { url: string };
  if (!url.startsWith('https://smee.io/')) {
    throw new Error(
      `The App's webhook URL is ${url}, not a smee.io channel. Set it in the App settings on GitHub.`,
    );
  }

  const target = `http://localhost:${process.env.API_PORT ?? 3001}/webhooks/github`;
  console.log(`Relaying ${url} → ${target} (Ctrl+C to stop)`);
  const smee = spawn('npx', ['smee', '--url', url, '--target', target], {
    stdio: 'inherit',
  });
  smee.on('exit', (code) => process.exit(code ?? 0));
}

main().catch((error) => {
  console.error(`✗ ${(error as Error).message}`);
  process.exit(1);
});
