import si from 'systeminformation';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);
const UPDATE_INTERVAL = 1000;
const LLAMA_PROXY = 'http://127.0.0.1:8000';
const LLAMA_SERVER = 'http://127.0.0.1:8001';
const VLLM_SERVER = 'http://127.0.0.1:8100';

// Tracks how long the currently-loaded model has been running per engine
const modelRunTracker = {
  llama: { model: null, since: null },
  vllm: { model: null, since: null }
};

// Tracks cumulative vLLM generation token counts to derive a live tok/s rate
const vllmTokenTracker = { lastTotal: null, lastTime: null };

function computeVllmTokensPerSec(currentTotal) {
  const now = Date.now();
  let tokensPerSec = null;
  if (vllmTokenTracker.lastTotal != null && currentTotal >= vllmTokenTracker.lastTotal) {
    const deltaTokens = currentTotal - vllmTokenTracker.lastTotal;
    const deltaSeconds = (now - vllmTokenTracker.lastTime) / 1000;
    if (deltaSeconds > 0) tokensPerSec = deltaTokens / deltaSeconds;
  }
  vllmTokenTracker.lastTotal = currentTotal;
  vllmTokenTracker.lastTime = now;
  return tokensPerSec;
}

function trackModelRun(engine, isRunning, model) {
  const tracker = modelRunTracker[engine];
  const key = isRunning ? (model || 'unknown') : null;
  if (key) {
    if (tracker.model !== key) {
      tracker.model = key;
      tracker.since = Date.now();
    }
  } else {
    tracker.model = null;
    tracker.since = null;
  }
  return tracker.since ? Math.floor((Date.now() - tracker.since) / 1000) : null;
}

// Read live CPU frequency from cpufreq sysfs (per-core + governor)
async function getCPUFrequency() {
  try {
    const { stdout } = await execAsync('cat /sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq 2>/dev/null');
    const perCoreMHz = stdout.trim().split('\n').map(v => Math.round(parseInt(v) / 1000)).filter(n => !isNaN(n));
    if (perCoreMHz.length === 0) return { currentMHz: null, minMHz: null, maxMHz: null, governor: null, perCoreMHz: [] };

    const [govRes, minRes, maxRes] = await Promise.all([
      execAsync('cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor 2>/dev/null').catch(() => ({ stdout: '' })),
      execAsync('cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_min_freq 2>/dev/null').catch(() => ({ stdout: '' })),
      execAsync('cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq 2>/dev/null').catch(() => ({ stdout: '' }))
    ]);

    return {
      currentMHz: Math.round(perCoreMHz.reduce((a, b) => a + b, 0) / perCoreMHz.length),
      minMHz: minRes.stdout.trim() ? Math.round(parseInt(minRes.stdout) / 1000) : null,
      maxMHz: maxRes.stdout.trim() ? Math.round(parseInt(maxRes.stdout) / 1000) : null,
      governor: govRes.stdout.trim() || null,
      perCoreMHz
    };
  } catch (e) {
    return { currentMHz: null, minMHz: null, maxMHz: null, governor: null, perCoreMHz: [] };
  }
}

// Aggregate disk read/write throughput
async function getDiskIO() {
  try {
    const io = await si.fsStats();
    return {
      readMBps: parseFloat(((io.rx_sec || 0) / (1024 ** 2)).toFixed(2)),
      writeMBps: parseFloat(((io.wx_sec || 0) / (1024 ** 2)).toFixed(2))
    };
  } catch (e) {
    return { readMBps: 0, writeMBps: 0 };
  }
}

// Known-noise units that shouldn't page anyone on this box: NFS mounts to a
// host that's frequently offline, suspend hooks that don't apply to an
// always-on server, and Ubuntu's crash-report notifier.
const IGNORED_FAILED_UNIT_PATTERNS = [
  /^mnt-hub-/,
  /suspend/,
  /^update-notifier-crash\.service$/
];

function isIgnoredUnit(name) {
  return IGNORED_FAILED_UNIT_PATTERNS.some(re => re.test(name));
}

// Surface systemd degraded state + failed units (system + user scope)
async function getSystemdHealth() {
  const parseFailed = (out) => out.trim().split('\n').filter(Boolean).map(line => line.trim().split(/\s+/)[0]);

  let rawState = 'unknown';
  try {
    const { stdout } = await execAsync('systemctl is-system-running 2>&1');
    rawState = stdout.trim();
  } catch (e) {
    rawState = (e.stdout || '').trim() || 'unknown';
  }

  const [sysFailed, userFailed] = await Promise.all([
    execAsync("systemctl --failed --no-legend --plain 2>/dev/null").catch(() => ({ stdout: '' })),
    execAsync("systemctl --user --failed --no-legend --plain 2>/dev/null").catch(() => ({ stdout: '' }))
  ]);

  const allFailed = [...parseFailed(sysFailed.stdout || ''), ...parseFailed(userFailed.stdout || '')];
  const failedUnits = allFailed.filter(u => !isIgnoredUnit(u));
  const ignoredUnits = allFailed.filter(u => isIgnoredUnit(u));

  // systemctl counts ignored units toward "degraded" too; override so the
  // dashboard only flags degraded when something actionable is failing.
  const state = failedUnits.length > 0 ? 'degraded' : (rawState === 'degraded' ? 'running' : rawState);

  return {
    state,
    failedUnits,
    failedCount: failedUnits.length,
    ignoredUnits,
    ignoredCount: ignoredUnits.length
  };
}

// Get all available models on disk
async function getAvailableModels() {
  const models = { llama: [], vllm: [] };

  // Scan switch-model.sh for llama.cpp model definitions
  try {
    const { stdout } = await execAsync("grep -E '^MODELS\\[' /usr/local/bin/switch-model.sh 2>/dev/null");
    const ctxOut = (await execAsync("grep -E '^CTX\\[' /usr/local/bin/switch-model.sh 2>/dev/null").catch(() => ({ stdout: '' }))).stdout;
    const ctxMap = {};
    for (const line of ctxOut.trim().split('\n')) {
      const m = line.match(/^CTX\[(\w+)\]="?(\d+)"?/);
      if (m) ctxMap[m[1]] = parseInt(m[2]);
    }
    for (const line of stdout.trim().split('\n')) {
      const m = line.match(/^MODELS\[(\w+)\]="([^"]+)"/);
      if (m) {
        const key = m[1];
        const path = m[2];
        const filename = path.split('/').pop().replace(/\.gguf.*/, '');
        // Get size
        let sizeGB = null;
        try {
          const target = path.includes('-00001-of-') ? path.substring(0, path.lastIndexOf('/')) : path;
          const { stdout: sizeOut } = await execAsync(`du -sb "${target}" 2>/dev/null | cut -f1`);
          const bytes = parseInt(sizeOut.trim());
          if (bytes > 1e9) sizeGB = parseFloat((bytes / (1024 ** 3)).toFixed(1));
        } catch (e) {}
        models.llama.push({
          key,
          name: filename,
          path,
          sizeGB,
          ctx: ctxMap[key] || null
        });
      }
    }
  } catch (e) {}

  // Scan HuggingFace cache for vLLM models
  try {
    const { stdout } = await execAsync("ls -d /root/.cache/huggingface/hub/models--*/ 2>/dev/null");
    for (const dir of stdout.trim().split('\n').filter(Boolean)) {
      const dirClean = dir.replace(/\/+$/, '');
      const basename = dirClean.split('/').pop();
      const name = basename.replace(/^models--/, '').replace(/--/g, '/');
      // Skip tiny/vocab files
      let sizeGB = null;
      try {
        const { stdout: sizeOut } = await execAsync(`du -sb "${dir}" 2>/dev/null | cut -f1`);
        const bytes = parseInt(sizeOut.trim());
        if (bytes < 1e9) continue; // skip small files
        sizeGB = parseFloat((bytes / (1024 ** 3)).toFixed(1));
      } catch (e) { continue; }
      models.vllm.push({ name, sizeGB, path: dir });
    }
  } catch (e) {}

  return models;
}

// Get llama.cpp server info
async function getLlamaInfo() {
  try {
    const [healthRes, propsRes] = await Promise.allSettled([
      fetch(`${LLAMA_SERVER}/health`, { signal: AbortSignal.timeout(2000) }),
      fetch(`${LLAMA_SERVER}/props`, { signal: AbortSignal.timeout(2000) })
    ]);

    const healthy = healthRes.status === 'fulfilled' && healthRes.value.ok;
    let model = 'unknown';
    let ctxSize = null;

    if (propsRes.status === 'fulfilled' && propsRes.value.ok) {
      const props = await propsRes.value.json();
      ctxSize = props?.default_generation_settings?.params?.n_ctx || null;
    }

    // Get model name from systemd service
    try {
      const { stdout } = await execAsync("systemctl show llama-server -p ExecStart --value 2>/dev/null | grep -oP '(?<=--model )\\S+' | xargs basename | sed 's/\\.gguf.*//'");
      model = stdout.trim() || 'unknown';
    } catch (e) {
      // Try from process
      try {
        const { stdout } = await execAsync("ps aux | grep llama-server | grep -oP '(?<=--model )\\S+' | head -1 | xargs basename | sed 's/\\.gguf.*//'");
        model = stdout.trim() || 'unknown';
      } catch (e2) {}
    }

    // Get active model key from switch-model
    let activeModel = '';
    try {
      const { stdout } = await execAsync("systemctl show llama-server -p Description --value 2>/dev/null");
      const match = stdout.match(/\(([^)]+)\)/);
      activeModel = match ? match[1] : '';
    } catch (e) {}

    return {
      engine: 'llama.cpp',
      available: healthy,
      status: healthy ? 'running' : 'stopped',
      model: activeModel || model,
      ctxSize,
      port: 8001,
      proxyPort: 8000
    };
  } catch (error) {
    return {
      engine: 'llama.cpp',
      available: false,
      status: 'stopped',
      model: null,
      ctxSize: null,
      port: 8001,
      proxyPort: 8000
    };
  }
}

// Get vLLM server info (bare process or docker container, either works)
async function getVllmInfo() {
  let containers = [];
  try {
    const { stdout } = await execAsync("docker ps --filter 'name=vllm' --format '{{.Names}}|{{.Status}}|{{.Ports}}' 2>/dev/null");
    const running = stdout.trim();
    if (running) {
      containers = running.split('\n').map(line => {
        const [name, status, ports] = line.split('|');
        return { name, status, ports };
      });
    }
  } catch (e) {}

  // The server itself is the source of truth for availability, since vLLM
  // may run as a bare process (not just in a named docker container).
  let model = null;
  let available = false;
  try {
    const { stdout: modelsOut } = await execAsync(`curl -s --max-time 2 ${VLLM_SERVER}/v1/models 2>/dev/null`);
    const data = JSON.parse(modelsOut);
    model = data?.data?.[0]?.id || null;
    available = !!model;
  } catch (e) {}

  // Live tok/s from vLLM's Prometheus metrics: cumulative generation_tokens_total,
  // differenced against the previous poll (same technique as network throughput).
  let tokensPerSec = null;
  let requestsRunning = null;
  if (available) {
    try {
      const { stdout: metricsOut } = await execAsync(`curl -s --max-time 2 ${VLLM_SERVER}/metrics 2>/dev/null`);
      const genMatch = metricsOut.match(/^vllm:generation_tokens_total\{[^}]*\}\s+([\d.]+)/m);
      const runMatch = metricsOut.match(/^vllm:num_requests_running\{[^}]*\}\s+([\d.]+)/m);
      if (genMatch) tokensPerSec = computeVllmTokensPerSec(parseFloat(genMatch[1]));
      if (runMatch) requestsRunning = parseFloat(runMatch[1]);
    } catch (e) {}
  } else {
    // Server is down; reset the tracker so a stale delta isn't reused on restart.
    vllmTokenTracker.lastTotal = null;
    vllmTokenTracker.lastTime = null;
  }

  return {
    engine: 'vLLM',
    available,
    status: available ? 'running' : 'stopped',
    model,
    tokensPerSec,
    requestsRunning,
    containers
  };
}

// Get top memory-consuming processes
async function getGPUProcesses(limit = 5) {
  try {
    const num = v => (v === '-' || v == null) ? 0 : (parseInt(v) || 0);

    // pmon → per-process SM% + type + command
    const pmonMap = {};
    try {
      const { stdout } = await execAsync('nvidia-smi pmon -c 1 2>/dev/null');
      for (const line of stdout.split('\n')) {
        if (line.startsWith('#') || !line.trim()) continue;
        const p = line.trim().split(/\s+/);
        if (p.length < 5 || p[1] === '-') continue;
        const pid = parseInt(p[1]);
        if (!pid) continue;
        pmonMap[pid] = {
          type:    p[2] === '-' ? 'C' : p[2],
          sm:      num(p[3]),
          command: p[p.length - 1] === '-' ? '?' : p[p.length - 1],
        };
      }
    } catch (_) {}

    // compute-apps → per-process VRAM (MiB) + full process name
    const procs = [];
    try {
      const { stdout } = await execAsync(
        'nvidia-smi --query-compute-apps=pid,process_name,used_gpu_memory --format=csv,noheader,nounits 2>/dev/null'
      );
      for (const line of stdout.trim().split('\n')) {
        if (!line.trim()) continue;
        const parts = line.split(',').map(s => s.trim());
        if (parts.length < 3) continue;
        const pid     = parseInt(parts[0]);
        if (!pid) continue;
        const name    = parts[1].split('/').pop().substring(0, 20);
        const mib     = parts[2] === '[N/A]' ? null : parseFloat(parts[2]);
        const vramGB  = mib != null && !isNaN(mib) ? parseFloat((mib / 1024).toFixed(2)) : null;
        const pm      = pmonMap[pid] || { type: 'C', sm: 0 };
        procs.push({ pid, command: name, type: pm.type, sm: pm.sm, vramGB });
      }
    } catch (_) {}

    // Sum total VRAM across ALL procs before slicing
    const totalVramGB = parseFloat(procs.reduce((s, p) => s + (p.vramGB || 0), 0).toFixed(2));

    // Sort: biggest VRAM first, then SM%
    procs.sort((a, b) => ((b.vramGB || 0) - (a.vramGB || 0)) || (b.sm - a.sm));
    return { processes: procs.slice(0, limit), totalVramGB };
  } catch (e) {
    return { processes: [], totalVramGB: 0 };
  }
}

async function getTopProcesses(limit = 10) {
  try {
    const { stdout } = await execAsync(
      `ps aux --sort=-%mem | head -n ${limit + 1} | tail -n ${limit}`
    );

    const processes = stdout.trim().split('\n').map(line => {
      const parts = line.trim().split(/\s+/);
      const user = parts[0];
      const pid = parseInt(parts[1]);
      const cpu = parseFloat(parts[2]);
      const mem = parseFloat(parts[3]);
      const vsz = parseInt(parts[4]);
      const rss = parseInt(parts[5]);
      const command = parts.slice(10).join(' ');

      return {
        user,
        pid,
        cpu,
        mem,
        memoryMB: (rss / 1024).toFixed(1),
        memoryGB: (rss / 1024 / 1024).toFixed(2),
        command: command.length > 80 ? command.substring(0, 77) + '...' : command
      };
    });

    return processes;
  } catch (error) {
    console.error('Error getting top processes:', error.message);
    return [];
  }
}

// Get NVIDIA GPU info using nvidia-smi
async function getNvidiaGPUInfo() {
  try {
    const { stdout } = await execAsync(
      'nvidia-smi --query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu,utilization.memory,temperature.gpu,power.draw,power.limit,clocks.sm,clocks.max.sm --format=csv,noheader,nounits'
    );

    const gpus = stdout.trim().split('\n').map(line => {
      const [index, name, memTotal, memUsed, memFree, utilGpu, utilMem, temp, powerDraw, powerLimit, clockSm, clockMaxSm] =
        line.split(',').map(s => s.trim());

      const parseValue = (val) => {
        if (val === '[N/A]' || val === 'N/A' || val === '') return null;
        const num = parseFloat(val);
        return isNaN(num) ? null : num;
      };

      return {
        index: parseInt(index),
        model: name,
        vendor: 'NVIDIA',
        memoryTotal: parseValue(memTotal),
        memoryUsed: parseValue(memUsed),
        memoryFree: parseValue(memFree),
        memoryTotalGB: memTotal === '[N/A]' ? null : parseFloat((parseValue(memTotal) || 0).toFixed(2)),
        memoryUsedGB: memUsed === '[N/A]' ? null : parseFloat((parseValue(memUsed) || 0).toFixed(2)),
        memoryFreeGB: memFree === '[N/A]' ? null : parseFloat((parseValue(memFree) || 0).toFixed(2)),
        utilizationGpu: parseValue(utilGpu),
        utilizationMemory: parseValue(utilMem),
        temperatureGpu: parseValue(temp),
        powerDraw: parseValue(powerDraw),
        powerLimit: parseValue(powerLimit),
        clockMHz: parseValue(clockSm),
        clockMaxMHz: parseValue(clockMaxSm),
        unifiedMemory: memTotal === '[N/A]'
      };
    });

    return gpus;
  } catch (error) {
    console.error('Error getting NVIDIA GPU info:', error.message);
    return [];
  }
}

// Collect system metrics
async function getSystemMetrics() {
  try {
    const [cpu, mem, currentLoad, cpuTemp, cpuFreq, osInfo, gpuData, processes, gpuResult, llamaInfo, vllmInfo, availableModels, fsSize, diskIO, time, networkStats, systemdHealth] = await Promise.all([
      si.cpu(),
      si.mem(),
      si.currentLoad(),
      si.cpuTemperature(),
      getCPUFrequency(),
      si.osInfo(),
      getNvidiaGPUInfo(),
      getTopProcesses(10),
      getGPUProcesses(5),
      getLlamaInfo(),
      getVllmInfo(),
      getAvailableModels(),
      si.fsSize(),
      getDiskIO(),
      si.time(),
      si.networkStats(),
      getSystemdHealth()
    ]);

    llamaInfo.runningSinceSeconds = trackModelRun('llama', llamaInfo.status === 'running', llamaInfo.model);
    vllmInfo.runningSinceSeconds = trackModelRun('vllm', vllmInfo.status === 'running', vllmInfo.model);

    return {
      timestamp: Date.now(),
      system: {
        platform: osInfo.platform,
        distro: osInfo.distro,
        hostname: osInfo.hostname,
        arch: osInfo.arch
      },
      cpu: {
        manufacturer: cpu.manufacturer,
        brand: cpu.brand,
        cores: cpu.cores,
        physicalCores: cpu.physicalCores,
        speed: cpu.speed,
        usage: parseFloat(currentLoad.currentLoad.toFixed(2)),
        perCore: currentLoad.cpus.map(core => ({
          load: parseFloat(core.load.toFixed(2))
        })),
        temperature: cpuTemp.main ?? null,
        temperatureMax: cpuTemp.max ?? null,
        currentMHz: cpuFreq.currentMHz,
        minMHz: cpuFreq.minMHz,
        maxMHz: cpuFreq.maxMHz,
        governor: cpuFreq.governor,
        perCoreMHz: cpuFreq.perCoreMHz
      },
      memory: {
        total: mem.total,
        free: mem.free,
        used: mem.used,
        active: mem.active,
        available: mem.available,
        usagePercent: parseFloat(((mem.active / mem.total) * 100).toFixed(2)),
        totalGB: parseFloat((mem.total / (1024 ** 3)).toFixed(2)),
        usedGB: parseFloat((mem.used / (1024 ** 3)).toFixed(2)),
        activeGB: parseFloat((mem.active / (1024 ** 3)).toFixed(2)),
        freeGB: parseFloat((mem.free / (1024 ** 3)).toFixed(2)),
        swapTotal: mem.swaptotal,
        swapUsed: mem.swapused,
        swapFree: mem.swapfree,
        swapUsagePercent: mem.swaptotal > 0 ? parseFloat(((mem.swapused / mem.swaptotal) * 100).toFixed(2)) : 0,
        swapTotalGB: parseFloat((mem.swaptotal / (1024 ** 3)).toFixed(2)),
        swapUsedGB: parseFloat((mem.swapused / (1024 ** 3)).toFixed(2))
      },
      gpu: gpuData,
      gpuVramUsedGB: gpuResult.totalVramGB,
      processes: processes,
      gpuProcesses: gpuResult.processes,
      diskIO,
      systemdHealth,
      inference: {
        llama: llamaInfo,
        vllm: vllmInfo,
        availableModels
      },
      disk: fsSize.map(disk => ({
        fs: disk.fs,
        type: disk.type,
        size: disk.size,
        used: disk.used,
        available: disk.available,
        usagePercent: parseFloat(disk.use.toFixed(2)),
        mount: disk.mount,
        sizeGB: parseFloat((disk.size / (1024 ** 3)).toFixed(2)),
        usedGB: parseFloat((disk.used / (1024 ** 3)).toFixed(2)),
        availableGB: parseFloat((disk.available / (1024 ** 3)).toFixed(2))
      })),
      uptime: {
        seconds: time.uptime,
        days: Math.floor(time.uptime / 86400),
        hours: Math.floor((time.uptime % 86400) / 3600),
        minutes: Math.floor((time.uptime % 3600) / 60)
      },
      network: (() => {
        const physical = networkStats.filter(n => n.iface !== 'lo' && !n.iface.startsWith('veth') && !n.iface.startsWith('br-'));
        const totalRx = physical.reduce((sum, n) => sum + (n.rx_sec || 0), 0);
        const totalTx = physical.reduce((sum, n) => sum + (n.tx_sec || 0), 0);
        const totalRxBytes = physical.reduce((sum, n) => sum + (n.rx_bytes || 0), 0);
        const totalTxBytes = physical.reduce((sum, n) => sum + (n.tx_bytes || 0), 0);
        return [{
          iface: 'all',
          rx_sec: totalRx,
          tx_sec: totalTx,
          rx_bytes: totalRxBytes,
          tx_bytes: totalTxBytes,
          rx_sec_mb: parseFloat((totalRx / (1024 ** 2)).toFixed(2)),
          tx_sec_mb: parseFloat((totalTx / (1024 ** 2)).toFixed(2))
        }, ...networkStats.filter(n => n.iface !== 'lo' && !n.iface.startsWith('veth') && !n.iface.startsWith('br-')).map(net => ({
          iface: net.iface,
          rx_sec: net.rx_sec,
          tx_sec: net.tx_sec,
          rx_bytes: net.rx_bytes,
          tx_bytes: net.tx_bytes,
          rx_sec_mb: parseFloat((net.rx_sec / (1024 ** 2)).toFixed(2)),
          tx_sec_mb: parseFloat((net.tx_sec / (1024 ** 2)).toFixed(2))
        }))];
      })()
    };
  } catch (error) {
    console.error('Error collecting metrics:', error);
    return null;
  }
}

export async function GET() {
  const encoder = new TextEncoder();
  let interval = null;
  let closed = false;

  const send = (controller, data) => {
    if (closed) return;
    try { controller.enqueue(encoder.encode(data)); }
    catch (_) { closed = true; if (interval) { clearInterval(interval); interval = null; } }
  };

  const stream = new ReadableStream({
    async start(controller) {
      send(controller, ':ok\n\n');

      try {
        const metrics = await getSystemMetrics();
        if (metrics) send(controller, `data: ${JSON.stringify(metrics)}\n\n`);
      } catch (error) {
        console.error('Error getting initial metrics:', error);
      }

      interval = setInterval(async () => {
        if (closed) { clearInterval(interval); interval = null; return; }
        try {
          const metrics = await getSystemMetrics();
          if (metrics) send(controller, `data: ${JSON.stringify(metrics)}\n\n`);
        } catch (error) {
          console.error('Error getting metrics:', error);
        }
      }, UPDATE_INTERVAL);
    },
    cancel() {
      closed = true;
      if (interval) { clearInterval(interval); interval = null; }
      console.log('SSE client disconnected');
    }
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    }
  });
}
