import { json } from '@sveltejs/kit';
import { getClaudeUsage } from '$lib/server/claudeUsage.js';

export async function GET() {
  try {
    const data = await getClaudeUsage();
    return json(data);
  } catch (err) {
    return json({ error: err.message }, { status: 502 });
  }
}
