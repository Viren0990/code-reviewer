import 'dotenv/config';
import {
  appJwtClaims,
  createAppJwt,
  parsePrivateKey,
} from '../src/github/app-jwt';
import { GITHUB_API, GITHUB_HEADERS } from '../src/github/github-api';

// Day 7's "done when": authenticate as the GitHub App and ask GitHub who we are.
// Usage: npm run github:whoami

async function main() {
  const appId = process.env.GITHUB_APP_ID;
  const rawKey = process.env.GITHUB_PRIVATE_KEY;
  if (!appId || !rawKey)
    throw new Error(
      'Set GITHUB_APP_ID and GITHUB_PRIVATE_KEY in apps/api/.env',
    );

  const now = new Date();
  const jwt = createAppJwt(appId, parsePrivateKey(rawKey), now);
  const { iat, exp } = appJwtClaims(appId, now);
  console.log(
    `JWT issued for App ${appId}: iat ${new Date(iat * 1000).toISOString()}, exp ${new Date(exp * 1000).toISOString()}`,
  );

  const res = await fetch(`${GITHUB_API}/app`, {
    headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${jwt}` },
  });
  const serverDate = res.headers.get('date');
  if (serverDate) {
    const skew = Math.round(
      (now.getTime() - new Date(serverDate).getTime()) / 1000,
    );
    console.log(
      `Clock skew vs GitHub: ${skew}s ${Math.abs(skew) > 30 ? '⚠ large: fix the system clock' : '(fine)'}`,
    );
  }
  if (!res.ok)
    throw new Error(`GitHub answered ${res.status}: ${await res.text()}`);

  const app = (await res.json()) as {
    id: number;
    slug: string;
    name: string;
    owner: { login: string } | null;
    permissions: Record<string, string>;
    events: string[];
    installations_count?: number;
  };
  console.log(
    `\n✅ Authenticated as "${app.name}" (slug ${app.slug}, id ${app.id}), owned by ${app.owner?.login}`,
  );
  console.log('Permissions:', app.permissions);
  console.log('Events:', app.events.join(', ') || '(none)');
  console.log('Installations:', app.installations_count ?? 0);
}

main().catch((error) => {
  console.error(`✗ ${(error as Error).message}`);
  process.exit(1);
});
