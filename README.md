# DGX Spark Status Dashboard

Real-time system monitoring dashboard for NVIDIA DGX Spark (GB10) with comprehensive GPU, CPU, memory metrics and inference engine management.

![Dashboard Screenshot](docs/dashboard-screenshot.png)

## Features

### System Monitoring
- **CPU Metrics** - Real-time CPU usage with per-core monitoring, brand info, thread count, and live clock speed (current/min/max MHz + active governor)
- **Memory Tracking** - Total, used, free, and active memory with percentage gauges
- **GPU Monitoring** - NVIDIA GPU utilization, memory, temperature, power draw, and live clock speed (current/max MHz) via nvidia-smi
- **Disk Usage** - Multi-partition disk monitoring with usage percentages
- **Network I/O** - Real-time network throughput (upload/download speeds)
- **Process Monitoring** - Top memory-consuming processes with CPU usage
- **System Uptime** - Days, hours, and minutes since boot

### Inference Engine Integration
- **llama.cpp** - Server status monitoring (port 8001), loaded model info
- **vLLM** - Container-based model serving status, running model detection
- **Ollama** - Model management: load/unload, pull, delete models

### UI Features
- **Circular Gauges** - Clean visualization with yellow (70%) and red (90%) threshold indicators
- **Live Updates** - Server-Sent Events (SSE) for real-time metrics streaming (1s interval)
- **Responsive Grid** - Auto-fitting card layout that adapts to screen size
- **Dark Theme** - Professional dark interface optimized for 24/7 monitoring
- **Model Cards** - Visual model inventory across all inference engines

## Prerequisites

- **Node.js** v20+ (via nvm recommended)
- **NVIDIA GPU** with nvidia-smi installed
- **Linux** - Tested on Ubuntu 24.04 (ARM64 / DGX Spark GB10)
- **Ollama** (optional) - For LLM model management features

## One-Click Install

Installs Node dependencies, builds the production bundle, and registers a `systemd --user` service (auto-restart on failure, survives logout via `loginctl enable-linger`):

```bash
curl -fsSL https://raw.githubusercontent.com/raguraja/dgx-spark-status/master/install.sh | bash
```

Re-run the same command any time to pull the latest changes, rebuild, and restart the service. The dashboard will be available at `http://localhost:9000`.

Manage it with:
```bash
systemctl --user status dgx-spark-status.service
systemctl --user restart dgx-spark-status.service
journalctl --user -u dgx-spark-status.service -f
```

## Manual Install

```bash
# Clone the repository
git clone https://github.com/raguraja/dgx-spark-status.git
cd dgx-spark-status

# Install dependencies
npm install

# Start development server
npm run dev
```

Dashboard will be available at `http://localhost:9000`

### Production

```bash
npm run build
node server.js
```

### Systemd Service (manual)

If you don't use `install.sh`, register the same `systemd --user` service by hand:

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/dgx-spark-status.service <<EOF
[Unit]
Description=DGX Spark Status Dashboard
After=network.target

[Service]
Type=simple
WorkingDirectory=$(pwd)
ExecStart=$(command -v node) $(pwd)/server.js
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production
Environment=PORT=9000

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now dgx-spark-status.service
```

## Configuration

### Update Interval
Modify `UPDATE_INTERVAL` in `dev-server.js`:
```javascript
const UPDATE_INTERVAL = 1000; // milliseconds
```

### Port
Development server runs on port 9000 by default. Change in `dev-server.js`:
```javascript
server: { host: '0.0.0.0', port: 9000 }
```

### Inference Engines
Configure endpoints in `dev-server.js`:
```javascript
const OLLAMA_API = 'http://localhost:11434';
// llama.cpp: port 8001
// vLLM: auto-detected via Docker containers
```

## Technology Stack

- **SvelteKit 2** - Full-stack framework with SSR
- **Svelte 5** - Reactive UI with modern runes syntax
- **Vite 7** - Fast build tool and dev server
- **Express** - SSE middleware
- **systeminformation** - Cross-platform system metrics
- **nvidia-smi** - Direct GPU querying
- **Server-Sent Events** - Real-time streaming protocol

## Project Structure

```
dgx-spark-status/
├── src/
│   ├── lib/
│   │   ├── SystemMetrics.svelte  # Main dashboard component
│   │   ├── Gauge.svelte          # Circular gauge component
│   │   └── websocket.js          # SSE client handler
│   └── routes/
│       └── api/
│           ├── metrics/+server.js  # SSE metrics endpoint
│           └── ollama/+server.js   # Ollama management API
├── dev-server.js           # Development server with SSE
├── server.js              # Production server
├── start.sh              # Startup script with nvm
└── package.json
```

## API Endpoints

### GET /api/metrics
Server-Sent Events stream providing real-time system metrics every second.

### POST /api/ollama
Ollama model management endpoint.

**Actions:** `pull` | `delete` | `load` | `unload`

## Credits

Originally created by [Phanes](https://github.com/Viroscope) @ [OnticEntia.ai](https://github.com/Viroscope)
Extended with inference engine integration (llama.cpp, vLLM) and UI improvements by [thx0701](https://github.com/thx0701)
CPU/GPU live clock speed monitoring and one-click installer added by [raguraja](https://github.com/raguraja)

## License

MIT
