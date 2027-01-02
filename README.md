# ECG chat

Run the Eko agent repo and this website repo in their own environments.
They communicate over localhost (or over an HTTPS tunnel when hosting `web/` on Vercel).
No shared checkout or Python path is required.

For a fresh checkout, copy the following files from this repo into the Eko repo once if they
aren't already present:

| Destination | Files |
| --- | --- |
| Eko root | `agent.py`, `website_server.py` |

`website_server.py` contains the HTTP handler and XML reader. The website itself
needs only `server.py` and `web/` and runs with standard Python.

### Agent

Keep SGLang serving `Qwen/Qwen3.8-27B` on port 30001, as in Eko's
`scripts/run_sglang.sh`. Use an image-capable server for plots.
Eko runs Python in its existing Linux Bubblewrap (`bwrap`) sandbox.

From `eko/`, with its environment active, run

```bash
source scripts/common.sh
python agent.py \
  --classifier-checkpoint "$W2V_CHECKPOINT" \
  --delineator-checkpoint "$RUNET_CHECKPOINT"
```

The adapter loads only the R-U-Net delineator (`ecg_delineator`) and the W2V
classifier (`ecg_classifier`) once. Both checkpoints are required so both tools
are ready to use. Eko's CodeAct loop uses a general prompt and can answer
directly, call either tool, write and run its own Python/tools, or combine them.
Each request gets a fresh workspace. Use `--sglang-url`, `--model`, or `--port`
(`AGENT_PORT`, default `8001`) to change the endpoint, model, or listening port.

### Website (Local)

From `website/`, run `python3 server.py` and open [the website](http://127.0.0.1:8000).
The site opens on **Intro**. In **Chat**, select an example question to edit it before sending.
Attaching an ECG changes the suggested questions.
Use `--port` (`PORT`, default `8000`) and `--agent-port` (`AGENT_PORT`, default `8001`)
to configure ports. Use de-identified research examples.

### Hosting `web/` on Vercel with a remote GPU server

1. **Deploy the static frontend to Vercel** (only `web/` is uploaded via `vercel.json` and `.vercelignore`):
   ```bash
   npx vercel --prod
   ```
2. **On the GPU machine**, start SGLang, `agent.py`, and `server.py` as usual. Optionally lock `/api/*` behind a bearer token:
   ```bash
   python3 server.py --api-token "your-secret-token"
   ```
3. **Expose `server.py` over HTTPS** with a quick Cloudflare Tunnel (no account or sudo required):
   ```bash
   cloudflared tunnel --url http://127.0.0.1:8000
   ```
4. **Connect from Vercel** by opening **Chat** or **Interpret** on your Vercel site. Click **Connect server** in the top bar and paste the `https://....trycloudflare.com` URL (and token if set), or open `https://<your-vercel-url>/?api=https://....trycloudflare.com`.
   To hardcode a permanent tunnel domain later, set `apiBase` in `web/config.js`.

### Interpret tab (GE Marquette 12SL)

The **Interpret** tab provides a deterministic GE Marquette 12SL workflow in two modes.

- **Offline (Physician Review):** Pass `--responses /path/to/responses.jsonl` (and optional `--annotations /path/to/physician_annotations.jsonl`, default `<responses_dir>/physician_annotations.jsonl`) to `server.py`. Cases with errors, missing/invalid responses, missing ground truth or software reports, or missing waveforms are filtered out automatically. For each valid case, `server.py` opens the `.npy` to read its original waveform `file_path` (AGH MUSE XML or HEEDB WFDB) and plots it with the same 12-lead ECG renderer used everywhere else in the UI. Each case randomly displays either the GE software report or the unedited Eko agent report, lets the physician add, delete, and reorder statements from the full GE 12SL catalog, and saves the live annotation alongside the ground truth report, original GE software report, and unedited agent report only when **Verify & Save** is clicked.
- **Online (Live Eko 12SL):** Served by the same `agent.py` process on `/api/marquette` using Eko's `codeact_rules_only_runet` configuration (plotted 12-lead ECG image + GE 12SL rule tools with R-U-Net delineation). Accepts 12-lead GE MUSE XML only, outputs strictly the final GE 12SL diagnostic statements, and displays a live decision-path graph contrasting the agent's tool calls and overrides against the GE rule tools.

You can attach an ECG XML or image on any turn.

- The only signal format is 12-lead GE MUSE `RestingECG` XML with a continuous
  rhythm waveform, 16-bit samples and leads I, II and V1–V6 (or all 12 leads).
  The reader derives missing limb leads, converts to mV and ignores the report.
  Signals use PTB-XL order (`I, II, III, aVR, aVL, aVF, V1–V6`).
  Eko gets a 500 Hz `record.mat`.
- Agent also accepts text alone or any RGB image of any size or format supported
  by Pillow. The full-resolution RGB image is saved as `plot.png` for Python,
  and automatically encoded to fit Eko's 5 MB inline image transport limit for
  Qwen.

### Local HTTP protocol

The browser keeps the conversation in memory and sends the visible history
and per-turn attachments on each turn. The website forwards JSON to Eko (default port
`8001`). Both servers bind to `127.0.0.1` by default and accept `--host` and `--port`.

Send `POST /api/agent` with `Content-Type: application/json`.

```json
{
  "messages": [
    {
      "role": "user",
      "content": "What is the heart rate?",
      "file": {"type": "xml", "data": "<base64 file bytes>"}
    }
  ]
}
```

Use `"type": "image"` for images, or omit `file` for text alone. Top-level
`"file"` is also accepted as a shorthand for the first user message. Append the
assistant answer and next user question for follow-ups. Success returns
`{"answer":"..."}` and errors return `{"error":"..."}` with a non-2xx status.
