// One-off setup script: opens a real Chromium window so you can log into
// claude.ai normally, then captures the sessionKey cookie + your default
// organization ID and writes them to .env for the claude-usage panel.
//
// Run with: node scripts/claude-login.js
import { firefox } from 'playwright';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, '..', '.env');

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

async function waitForSessionKey(context, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cookies = await context.cookies('https://claude.ai');
    const sessionCookie = cookies.find((c) => c.name === 'sessionKey' && c.value);
    if (sessionCookie) return sessionCookie.value;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

async function main() {
  console.log('Launching browser — log into claude.ai in the window that opens...');
  const browser = await firefox.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('https://claude.ai/login');

  const sessionKey = await waitForSessionKey(context, 10 * 60 * 1000);
  if (!sessionKey) {
    console.error('Timed out waiting for login (10 min). Run the script again when ready.');
    await browser.close();
    process.exit(1);
  }
  console.log('Session detected, fetching organization ID...');

  // Fetch orgs in-page so we ride the authenticated browser session (same
  // trick the desktop widget uses — plain server-side HTTP gets Cloudflare-blocked).
  const orgsPage = await context.newPage();
  await orgsPage.goto('https://claude.ai/api/organizations');
  const bodyText = await orgsPage.evaluate(() => document.body.innerText || document.body.textContent);

  let orgs;
  try {
    orgs = JSON.parse(bodyText);
  } catch {
    console.error('Could not parse organizations response:', bodyText.slice(0, 200));
    await browser.close();
    process.exit(1);
  }

  const chatOrgs = (orgs || []).filter((o) => o.capabilities && o.capabilities.includes('chat'));
  if (chatOrgs.length === 0) {
    console.error('No chat-enabled organizations found on this account.');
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
  console.error('Login script failed:', err);
  process.exit(1);
});
