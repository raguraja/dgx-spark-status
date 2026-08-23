// Alternative setup path: takes a sessionKey cookie value you copied manually
// from an already-authenticated browser (DevTools > Storage/Application >
// Cookies > claude.ai > sessionKey), validates it, fetches the org ID via a
// headless browser (bypasses Cloudflare the same way the usage fetcher does),
// and writes both to .env.
//
// Usage: node scripts/claude-set-session.js <sessionKey>
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, '..', '.env');

const CHROME_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function upsertEnvVars(vars) {
  let lines = [];
  if (existsSync(envPath)) {
    lines = readFileSync(envPath, 'utf-8').split('\n').filter((l) => l.trim() !== '');
  }
  for (const [key, value] of Object.entries(vars)) {
    const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
    const line = `${key}=${value}`;
    if (idx >= 0) lines[idx] = line;
    else lines.push(line);
  }
  writeFileSync(envPath, lines.join('\n') + '\n');
}

async function main() {
  const sessionKey = process.argv[2];
  if (!sessionKey) {
    console.error('Usage: node scripts/claude-set-session.js <sessionKey>');
    process.exit(1);
  }

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ userAgent: CHROME_USER_AGENT });
  await context.addCookies([
    {
      name: 'sessionKey',
      value: sessionKey,
      domain: '.claude.ai',
      path: '/',
      secure: true,
      httpOnly: true
    }
  ]);

  const page = await context.newPage();
  await page.goto('https://claude.ai/api/organizations', { waitUntil: 'domcontentloaded', timeout: 15000 });
  const bodyText = await page.evaluate(() => document.body.innerText || document.body.textContent);

  let orgs;
  try {
    orgs = JSON.parse(bodyText);
  } catch {
    console.error('Could not parse organizations response (session key likely invalid/expired):');
    console.error(bodyText.slice(0, 300));
    await browser.close();
    process.exit(1);
  }

  const chatOrgs = (orgs || []).filter((o) => o.capabilities && o.capabilities.includes('chat'));
  if (chatOrgs.length === 0) {
    console.error('No chat-enabled organizations found for this session key.');
    await browser.close();
    process.exit(1);
  }
  const defaultOrg = chatOrgs.find((o) => o.raven_type === 'team') || chatOrgs[0];
  const organizationId = defaultOrg.uuid || defaultOrg.id;

  upsertEnvVars({ CLAUDE_SESSION_KEY: sessionKey, CLAUDE_ORG_ID: organizationId });
  console.log(`Saved credentials to ${envPath}`);
  console.log(`Organization: ${defaultOrg.name} (${organizationId})`);

  await browser.close();
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exit(1);
});
