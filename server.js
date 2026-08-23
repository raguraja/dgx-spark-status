import express from 'express';

process.loadEnvFile(new URL('./.env', import.meta.url));

// Dynamic import so the .env load above completes before SvelteKit's
// server module graph evaluates and snapshots process.env into private_env.
const { handler } = await import('./build/handler.js');

const app = express();

// Use SvelteKit handler (includes SSE endpoint at /api/metrics)
app.use(handler);

const PORT = 9000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
  console.log(`SSE endpoint available at http://0.0.0.0:${PORT}/api/metrics`);
});
