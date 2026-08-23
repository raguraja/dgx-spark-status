<script>
  import { onMount, onDestroy } from 'svelte';

  const POLL_INTERVAL = 60_000;
  const WARN_THRESHOLD = 75;
  const DANGER_THRESHOLD = 90;

  let usage = $state(null);
  let errorMessage = $state(null);
  let timer = null;

  async function refresh() {
    try {
      const res = await fetch('/api/claude-usage');
      const data = await res.json();
      if (!res.ok) {
        errorMessage = data.error || 'Failed to fetch usage';
        return;
      }
      usage = data;
      errorMessage = null;
    } catch (err) {
      errorMessage = err.message;
    }
  }

  onMount(() => {
    refresh();
    timer = setInterval(refresh, POLL_INTERVAL);
  });

  onDestroy(() => {
    if (timer) clearInterval(timer);
  });

  function barClass(pct) {
    if (pct >= DANGER_THRESHOLD) return 'critical';
    if (pct >= WARN_THRESHOLD) return 'warning';
    return '';
  }

  function formatResetIn(resetsAt) {
    if (!resetsAt) return null;
    const diffMs = new Date(resetsAt).getTime() - Date.now();
    if (diffMs <= 0) return 'resetting...';
    const h = Math.floor(diffMs / 3600000);
    const m = Math.floor((diffMs % 3600000) / 60000);
    if (h > 0) return `resets in ${h}h ${m}m`;
    return `resets in ${m}m`;
  }
</script>

<div class="card claude-card">
  <div class="claude-header">
    <h2>Claude Usage</h2>
  </div>

  {#if errorMessage}
    <div class="claude-error" title={errorMessage}>
      {errorMessage.startsWith('MissingCredentials')
        ? 'Not connected — run scripts/claude-login.js'
        : 'Unable to fetch usage'}
    </div>
  {:else if !usage}
    <div class="claude-loading">Loading...</div>
  {:else}
    {@const sessionPct = usage.five_hour?.utilization ?? 0}
    {@const weeklyPct = usage.seven_day?.utilization ?? 0}
    <div class="claude-rows">
      <div class="claude-row">
        <div class="claude-row-top">
          <span class="claude-label session">Session</span>
          <span class="claude-pct">{Math.round(sessionPct)}%</span>
        </div>
        <div class="claude-bar-track">
          <div class="claude-bar-fill session {barClass(sessionPct)}" style="width: {Math.min(sessionPct, 100)}%"></div>
        </div>
        {#if formatResetIn(usage.five_hour?.resets_at)}
          <div class="claude-reset">{formatResetIn(usage.five_hour?.resets_at)}</div>
        {/if}
      </div>

      <div class="claude-row">
        <div class="claude-row-top">
          <span class="claude-label weekly">Weekly</span>
          <span class="claude-pct">{Math.round(weeklyPct)}%</span>
        </div>
        <div class="claude-bar-track">
          <div class="claude-bar-fill weekly {barClass(weeklyPct)}" style="width: {Math.min(weeklyPct, 100)}%"></div>
        </div>
        {#if formatResetIn(usage.seven_day?.resets_at)}
          <div class="claude-reset">{formatResetIn(usage.seven_day?.resets_at)}</div>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .claude-card {
    background: #1a1a1a;
    border: 1px solid #2a2a2a;
    border-radius: 8px;
    padding: 0.5rem;
    transition: border-color 0.2s;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    min-height: 0;
  }
  .claude-card:hover { border-color: #76b900; }

  .claude-header h2 {
    margin: 0;
    color: #76b900;
    font-size: 0.7rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .claude-error {
    color: #ff6b6b;
    font-size: 0.7rem;
  }

  .claude-loading {
    color: #888;
    font-size: 0.7rem;
  }

  .claude-rows {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .claude-row {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  .claude-row-top {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    font-size: 0.7rem;
  }

  .claude-label { font-weight: 600; }
  .claude-label.session { color: #8b5cf6; }
  .claude-label.weekly { color: #3b82f6; }

  .claude-pct { color: #fff; font-weight: 700; font-size: 0.9rem; }

  .claude-bar-track {
    width: 100%;
    height: 10px;
    background: #2a2a2a;
    border-radius: 5px;
    overflow: hidden;
  }

  .claude-bar-fill {
    height: 100%;
    transition: width 0.5s;
  }
  .claude-bar-fill.session { background: #8b5cf6; }
  .claude-bar-fill.weekly { background: #3b82f6; }
  .claude-bar-fill.warning { background: #ffc107; }
  .claude-bar-fill.critical { background: #f44336; }

  .claude-reset {
    color: #888;
    font-size: 0.6rem;
  }
</style>
