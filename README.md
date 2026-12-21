# ECG chat

Run the three repos anywhere on the same computer, each in its own environment.
They communicate over localhost. No shared checkout or Python path is required.

For a fresh checkout, copy the following files from this repo once if they
aren't already present in the model repos.

| Destination | Files |
| --- | --- |
| Eko root | `agent.py`, `website_server.py` |
| TorchTitan root | `orah.py`, `website_server.py` |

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

### ECG Language Model

From `torchtitan/`, in the Orah evaluation environment, run

```bash
python orah.py /path/to/checkpoint/step-N --model 9B
```

Choose `4B` or `9B` to match the checkpoint. Use `CUDA_VISIBLE_DEVICES` to
select a free GPU and `--port` (`ORAH_PORT`, default `8002`) to change the
listening port. Orah loads once and uses its evaluation tokenizer, chat
template and greedy decoder. As in evaluation, `ORAH_TOKENIZER` can point to
local tokenizer files. Resampling non-250 Hz XML requires SciPy.

### Website

From `website/`, run `python3 server.py` and open [the chat](http://127.0.0.1:8000).
Use `--port` (`PORT`, default `8000`), `--agent-port` (`AGENT_PORT`, default `8001`),
and `--orah-port` (`ORAH_PORT`, default `8002`) to configure ports.
Either model can run independently. Use de-identified research examples.

### Interpret tab (GE Marquette 12SL)

The second tab (**Interpret**) provides a deterministic GE Marquette 12SL workflow in two modes:

- **Offline (Physician Review):** Pass `--responses /path/to/responses.jsonl` (and optional `--annotations /path/to/physician_annotations.jsonl`, default `<responses_dir>/physician_annotations.jsonl`) to `server.py`. Cases with errors, missing/invalid responses, missing ground truth or software reports, or missing waveforms are filtered out automatically. For each valid case, `server.py` opens the `.npy` to read its original waveform `file_path` (AGH MUSE XML or HEEDB WFDB) and plots it with the same 12-lead ECG renderer used everywhere else in the UI. Each case randomly displays either the GE software report or the unedited Eko agent report, lets the physician add, delete, and reorder statements from the full GE 12SL catalog, and saves the live annotation alongside the ground truth report, original GE software report, and unedited agent report only when **Verify & Save** is clicked.
- **Online (Live Eko 12SL):** Served by the same `agent.py` process on `/api/marquette` using Eko's `codeact_rules_only_runet` configuration (plotted 12-lead ECG image + GE 12SL rule tools with R-U-Net delineation). Accepts 12-lead GE MUSE XML only, outputs strictly the final GE 12SL diagnostic statements, and displays a live decision-path graph contrasting the agent's tool calls and overrides against the GE rule tools.

For Orah, attach an ECG XML on the first turn only; follow-ups reuse it
(start a new chat to change recordings). For Agent, you can attach an ECG XML
or image on any turn.

- The only signal format is 12-lead GE MUSE `RestingECG` XML with a continuous
  rhythm waveform, 16-bit samples and leads I, II and V1–V6 (or all 12 leads).
  The reader derives missing limb leads, converts to mV and ignores the report.
  Signals use PTB-XL order (`I, II, III, aVR, aVL, aVF, V1–V6`).
  Eko gets a 500 Hz `record.mat`. Orah is limited to 12-lead XML and always
  aligns the signal to `(12, 2500)` at 250 Hz (resampling and truncating or
  right zero-padding to match Orah's encoder `segment_length`).
- Agent also accepts text alone or any RGB image of any size or format supported
  by Pillow. The full-resolution RGB image is saved as `plot.png` for Python,
  and automatically encoded to fit Eko's 5 MB inline image transport limit for
  Qwen.
- Orah accepts 12-lead XML (first turn only) or text. Its responses show the final answer.

### Local HTTP protocol

The browser keeps the conversation in memory and sends the visible history
and per-turn attachments on each turn. The website forwards JSON to Eko (default port
`8001`) or Orah (default port `8002`). All three servers bind to `127.0.0.1`
by default and accept `--host` and `--port`.

Send `POST /api/agent` or `POST /api/orah` with `Content-Type: application/json`.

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
`"file"` is also accepted as a shorthand for the first user message. For Orah,
files are only accepted on the first turn. Append the assistant answer and next
user question for follow-ups. Success returns `{"answer":"..."}` and errors
return `{"error":"..."}` with a non-2xx status.
