// Fetches Claude.ai usage stats (session/weekly quota utilization) using a
// headless Chromium session, the same trick claude-usage-widget uses: plain
// server-side HTTP requests get Cloudflare-blocked, but a real browser
// carrying the sessionKey cookie sails through.
import { chromium } from 'playwright';
import { env } from '$env/dynamic/private';

const CHROME_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const CACHE_TTL_MS = 55_000;

const BLOCKED_SIGNATURES = [
  { pattern: 'Just a moment', error: 'CloudflareBlocked' },
  { pattern: 'Enable JavaScript and cookies to continue', error: 'CloudflareChallenge' },
  { pattern: '<html', error: 'UnexpectedHTML' }
];

function parseResponseBody(bodyText) {
  for (const sig of BLOCKED_SIGNATURES) {
    if (bodyText.includes(sig.pattern)) {
      throw new Error(`${sig.error}: ${bodyText.substring(0, 200)}`);
    }
  }
  try {
    return JSON.parse(bodyText);
  } catch {
    throw new Error('InvalidJSON: ' + bodyText.substring(0, 200));
  }
}

let browserPromise = null;
function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({ headless: true });
  }
  return browserPromise;
}

async function fetchUsageData() {
  const sessionKey = env.CLAUDE_SESSION_KEY;
  const organizationId = env.CLAUDE_ORG_ID;
  if (!sessionKey || !organizationId) {
    throw new Error('MissingCredentials: run `node scripts/claude-login.js` to set CLAUDE_SESSION_KEY / CLAUDE_ORG_ID');
  }

  const browser = await getBrowser();
  const context = await browser.newContext({ userAgent: CHROME_USER_AGENT });
  try {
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
    const usageUrl = `https://claude.ai/api/organizations/${organizationId}/usage`;
    await page.goto(usageUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const bodyText = await page.evaluate(() => document.body.innerText || document.body.textContent);
    return parseResponseBody(bodyText);
  } finally {
    await context.close();
  }
}

let cachedData = null;
let cachedAt = 0;
let inFlight = null;

export function getClaudeUsage() {
  const now = Date.now();
  if (cachedData && now - cachedAt < CACHE_TTL_MS) {
    return Promise.resolve(cachedData);
  }
  if (inFlight) return inFlight;

  inFlight = fetchUsageData()
    .then((data) => {
      cachedData = data;
      cachedAt = Date.now();
      return data;
    })
    .catch((err) => {
      if (cachedData) return cachedData; // serve stale data over a hard failure
      throw err;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}
