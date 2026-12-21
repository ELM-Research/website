"""Serve the ECG chat and Marquette 12SL interpretation UI, proxy local model servers, and store offline annotations."""

import argparse
import base64
from datetime import datetime, timezone
import http.client
import io
import json
import os
from pathlib import Path
import random
import re
import struct
import threading
from urllib.parse import unquote
from xml.etree import ElementTree
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

WEB = Path(__file__).parent / "web"
FILES = {"/": "index.html", "/chat.js": "chat.js", "/interpret.js": "interpret.js", "/style.css": "style.css"}
UPSTREAM_HOST = "127.0.0.1"
MODELS = {"/api/agent": ("Eko", 8001), "/api/orah": ("Orah", 8002), "/api/marquette": ("Eko", 8001)}

LEADS = ("I", "II", "III", "aVR", "aVL", "aVF", "V1", "V2", "V3", "V4", "V5", "V6")
_LEAD_ALIASES = {lead.upper(): lead for lead in LEADS}
_UNIT_TO_MV = {"MV": 1.0, "MILLIVOLT": 1.0, "MILLIVOLTS": 1.0, "UV": 1e-3, "MICROVOLT": 1e-3, "MICROVOLTS": 1e-3, "V": 1e3}
_STATEMENTS_RE = re.compile(r"<statements>(.*?)</statements>", re.DOTALL | re.IGNORECASE)
_SEGMENT_RE = re.compile(r"_(\d+)$")

# Core GE Marquette 12SL adult statements (dataset phrasings from responses.jsonl are merged automatically).
BASE_CATALOG = (
    ("Rhythm", (
        "Normal sinus rhythm", "Sinus rhythm", "Sinus bradycardia", "Marked sinus bradycardia",
        "Sinus tachycardia", "Atrial fibrillation", "Atrial flutter", "Junctional rhythm",
        "Junctional bradycardia", "Accelerated Junctional rhythm", "Supraventricular tachycardia",
        "Wide QRS rhythm", "Wide QRS tachycardia", "Idioventricular rhythm", "Undetermined rhythm",
        "Unusual P axis, possible ectopic atrial rhythm", "Unusual P axis, possible ectopic atrial bradycardia",
        "Unusual P axis, possible ectopic atrial tachycardia",
        "Unusual P axis and short PR, probable junctional rhythm",
    )),
    ("Rhythm Modifiers", (
        "with sinus arrhythmia", "with marked sinus arrhythmia", "with 1st degree AV block",
        "with short PR", "with 2nd degree AV block (Mobitz I)", "with 2nd degree AV block (Mobitz II)",
        "with 2nd degree AV block", "with complete heart block", "with AV dissociation",
        "with variable AV block", "with 2:1 AV conduction", "with rapid ventricular response",
        "with slow ventricular response", "with occasional premature atrial complexes",
        "with frequent premature atrial complexes", "with occasional premature supraventricular complexes",
        "with frequent premature supraventricular complexes", "with occasional premature ventricular complexes",
        "with frequent premature ventricular complexes",
        "with premature ventricular or aberrantly conducted complexes",
        "with junctional escape complexes", "with ventricular escape complexes", "fusion complexes",
    )),
    ("Conduction", (
        "Right bundle branch block", "Incomplete right bundle branch block",
        "RSR' or QR pattern in V1 suggests right ventricular conduction delay",
        "Left bundle branch block", "Incomplete left bundle branch block",
        "Left anterior fascicular block", "Left posterior fascicular block",
        "*** Bifascicular block ***", "Nonspecific intraventricular block",
        "Nonspecific intraventricular conduction delay",
    )),
    ("Hypertrophy & Enlargement", (
        "Right atrial enlargement", "Left atrial enlargement", "Possible Left atrial enlargement",
        "Biatrial enlargement", "Right ventricular hypertrophy", "Possible Right ventricular hypertrophy",
        "Left ventricular hypertrophy", "Left ventricular hypertrophy with repolarization abnormality",
        "Left ventricular hypertrophy with QRS widening",
        "Left ventricular hypertrophy with QRS widening and repolarization abnormality",
        "Voltage criteria for left ventricular hypertrophy",
        "Minimal voltage criteria for LVH, may be normal variant",
        "Moderate voltage criteria for LVH, may be normal variant", "Biventricular hypertrophy",
    )),
    ("Axis & Voltage", (
        "Left axis deviation", "Rightward axis", "Right axis deviation",
        "Right superior axis deviation", "Indeterminate axis", "Low voltage QRS",
        "Pulmonary disease pattern",
    )),
    ("Infarction", (
        "Septal infarct, age undetermined", "Anterior infarct, age undetermined",
        "Anterior infarct, possibly acute", "Lateral infarct, age undetermined",
        "Inferior infarct, age undetermined", "Inferior infarct, possibly acute",
        "Anteroseptal infarct, age undetermined", "Anterolateral infarct, age undetermined",
        "Inferior-posterior infarct, age undetermined", "Posterior infarct, age undetermined",
        "Increased R/S ratio in V1, consider early transition or posterior infarct",
        "** ** ACUTE MI / STEMI ** **", "Consider right ventricular involvement in acute inferior infarct",
    )),
    ("Repolarization", (
        "Brugada pattern, type 1", "Nonspecific ST abnormality", "Nonspecific T wave abnormality",
        "Nonspecific ST and T wave abnormality",
        "Abnormal QRS-T angle, consider primary T wave abnormality",
        "Acute pericarditis", "Possible Acute pericarditis",
        "ST elevation, consider early repolarization, pericarditis, or injury",
        "ST elevation, consider anterior injury or acute infarct",
        "ST elevation, consider lateral injury or acute infarct",
        "ST elevation, consider inferior injury or acute infarct",
        "ST elevation, consider anterolateral injury or acute infarct",
        "ST elevation, consider inferolateral injury or acute infarct",
        "Junctional ST depression, probably normal", "Junctional ST depression, probably abnormal",
        "ST depression, consider subendocardial injury",
        "Marked ST abnormality, possible anterior subendocardial injury",
        "Marked ST abnormality, possible lateral subendocardial injury",
        "Marked ST abnormality, possible inferior subendocardial injury",
        "T wave abnormality, consider anterior ischemia", "T wave abnormality, consider lateral ischemia",
        "T wave abnormality, consider inferior ischemia", "T wave abnormality, consider anterolateral ischemia",
        "T wave abnormality, consider inferolateral ischemia", "Prolonged QT",
    )),
    ("Technical", (
        "*** Suspect arm lead reversal, interpretation assumes no reversal",
    )),
    ("ECG Classification", (
        "Normal ECG", "Otherwise normal ECG", "Borderline ECG", "Abnormal ECG",
    )),
)


def _norm(text):
    return " ".join(text.strip().casefold().split())


def _extract_agent_statements(row):
    for key in ("agent_statements", "predicted_statements"):
        if isinstance(val := row.get(key), list) and val:
            return [str(s).strip() for s in val if str(s).strip()]
    resp = row.get("response")
    if not isinstance(resp, str) or not resp.strip():
        return []
    cleaned = resp.rstrip().removesuffix("<done/>").strip()
    matches = _STATEMENTS_RE.findall(cleaned)
    block = matches[-1] if matches else cleaned
    return [line.strip() for line in block.splitlines() if line.strip()]


def _read_muse_xml_f32(path, segment_index=0):
    root = ElementTree.parse(path).getroot()
    rhythm = root.find("Waveform[WaveformType='Rhythm']")
    rate = int((rhythm.findtext("SampleBase") or "0").strip()) if rhythm is not None else 0
    if rhythm is None or rate <= 0:
        raise ValueError(f"Could not read Rhythm waveform from {path}")
    default_units = rhythm.findtext("LeadAmplitudeUnits")

    leads = {}
    for node in rhythm.findall("LeadData"):
        name = _LEAD_ALIASES.get((node.findtext("LeadID") or "").strip().upper())
        if not name:
            continue
        unit_key = (node.findtext("LeadAmplitudeUnits") or default_units or "MICROVOLTS").strip().upper().replace("Μ", "U")
        scale = float((node.findtext("LeadAmplitudeUnitsPerBit") or "1").strip()) * _UNIT_TO_MV.get(unit_key, 1e-3)
        raw = base64.b64decode("".join((node.findtext("WaveFormData") or "").split()))
        leads[name] = [v * scale for v in struct.unpack(f"<{len(raw) // 2}h", raw)]

    if "I" not in leads or "II" not in leads or any(k not in leads for k in LEADS[6:]):
        raise ValueError(f"Incomplete 12-lead ECG in {path}")
    l1, l2 = leads["I"], leads["II"]
    leads.setdefault("III", [b - a for a, b in zip(l1, l2)])
    leads.setdefault("aVR", [-(a + b) * 0.5 for a, b in zip(l1, l2)])
    leads.setdefault("aVL", [a - b * 0.5 for a, b in zip(l1, l2)])
    leads.setdefault("aVF", [b - a * 0.5 for a, b in zip(l1, l2)])

    seg_len, total = rate * 10, len(l1)
    start = segment_index * seg_len
    start, end = (start, start + seg_len) if total >= start + seg_len else (0, total)
    buf = io.BytesIO()
    for name in LEADS:
        buf.write(struct.pack(f"<{end - start}f", *leads[name][start:end]))
    return rate, buf.getvalue()


def _load_case_ecg(row, responses_dir):
    npy_path = row.get("npy_path") or ""
    m = _SEGMENT_RE.search(Path(npy_path).stem) if npy_path else None
    seg_idx = int(m.group(1)) if m else 0

    if npy_path and Path(npy_path).is_file():
        if npy_path.lower().endswith(".xml"):
            return _read_muse_xml_f32(npy_path, seg_idx)
        try:
            import numpy as np
        except ImportError as err:
            raise ValueError("Reading .npy ECG files requires numpy; run server.py in an environment with numpy.") from err
        raw = np.load(npy_path, allow_pickle=True)
        rec = raw.item() if isinstance(raw, np.ndarray) and raw.ndim == 0 else raw
        if isinstance(rec, dict):
            if rec.get("ecg") is not None:
                arr = np.asarray(rec["ecg"], dtype=np.float32)
                if arr.ndim == 2 and arr.shape[0] != 12 and arr.shape[1] == 12:
                    arr = arr.T
                if arr.ndim == 2 and arr.shape[0] == 12:
                    rate = int(rec.get("fs") or rec.get("sample_rate") or (500 if arr.shape[1] == 5000 else 250))
                    return rate, np.ascontiguousarray(arr, dtype="<f4").tobytes()
            fp = rec.get("file_path")
            if isinstance(fp, str) and fp.lower().endswith(".xml") and Path(fp).is_file():
                return _read_muse_xml_f32(fp, seg_idx)

    for cand in (row.get("xml_path"), row.get("file_path"), str(responses_dir / f"{row['case_id']}.xml")):
        if cand and str(cand).lower().endswith(".xml") and Path(cand).is_file():
            return _read_muse_xml_f32(cand, seg_idx)
    raise FileNotFoundError(f"Could not locate ECG waveform for case {row['case_id']}.")


class OfflineStore:
    def __init__(self, responses_path, annotations_path=None, seed=None):
        self.responses_path = Path(responses_path).expanduser().resolve()
        if not self.responses_path.is_file():
            raise FileNotFoundError(f"responses.jsonl not found: {self.responses_path}")
        self.annotations_path = (
            Path(annotations_path).expanduser().resolve()
            if annotations_path
            else self.responses_path.parent / "physician_annotations.jsonl"
        )
        self.lock = threading.Lock()
        self.cases, self.by_id, self.saved = [], {}, {}
        self._load(seed)

    def _load(self, seed):
        latest = {}
        with self.responses_path.open() as f:
            for line in f:
                if line.strip() and (cid := (row := json.loads(line)).get("case_id")):
                    latest[str(cid)] = row

        prior = {}
        if self.annotations_path.is_file():
            with self.annotations_path.open() as f:
                for line in f:
                    if line.strip() and (cid := (rec := json.loads(line)).get("case_id")):
                        prior[str(cid)] = rec

        rng = random.Random(seed) if seed is not None else random.SystemRandom()
        observed = set()
        for cid, row in latest.items():
            if row.get("status", "ok") != "ok":
                continue
            agent = _extract_agent_statements(row)
            sw = [str(s).strip() for s in (row.get("software_statements") or []) if str(s).strip()]
            gt = [str(s).strip() for s in (row.get("physician_statements") or []) if str(s).strip()]
            if not agent or not sw:
                continue
            observed.update(agent, sw, gt)

            existing = prior.get(cid)
            source = (
                existing["shown_source"]
                if existing and existing.get("shown_source") in ("software", "agent")
                else rng.choice(("software", "agent"))
            )
            case = {
                "case_id": cid,
                "dataset": row.get("dataset") or "",
                "npy_path": row.get("npy_path") or "",
                "xml_path": row.get("xml_path"),
                "file_path": row.get("file_path"),
                "shown_source": source,
                "initial_statements": sw if source == "software" else agent,
                "software_statements": sw,
                "ground_truth_statements": gt,
                "agent_statements": agent,
            }
            self.cases.append(case)
            self.by_id[cid] = case
            if existing and isinstance(existing.get("physician_live_statements"), list):
                self.saved[cid] = existing

        seen = {_norm(s) for _, items in BASE_CATALOG for s in items}
        extras = sorted({s for s in observed if _norm(s) not in seen}, key=str.casefold)
        self.catalog = [{"category": cat, "items": list(items)} for cat, items in BASE_CATALOG]
        if extras:
            self.catalog.append({"category": "Dataset Statements", "items": extras})

    def list_cases(self):
        with self.lock:
            return {
                "cases": [{"case_id": c["case_id"], "dataset": c["dataset"], "saved": c["case_id"] in self.saved} for c in self.cases],
                "statements": self.catalog,
                "saved_count": len(self.saved),
            }

    def get_case(self, case_id):
        with self.lock:
            if not (c := self.by_id.get(case_id)):
                return None
            rec = self.saved.get(case_id)
            return {
                "case_id": c["case_id"],
                "dataset": c["dataset"],
                "initial_statements": list(c["initial_statements"]),
                "live_statements": list(rec["physician_live_statements"]) if rec else None,
                "saved": rec is not None,
            }

    def get_ecg(self, case_id):
        return _load_case_ecg(c, self.responses_path.parent) if (c := self.by_id.get(case_id)) else None

    def save_annotation(self, case_id, live_statements):
        if not isinstance(live_statements, list) or not all(isinstance(s, str) for s in live_statements):
            raise ValueError("statements must be a list of strings.")
        cleaned = [s.strip() for s in live_statements if s.strip()]
        if not cleaned:
            raise ValueError("Include at least one statement before saving.")

        with self.lock:
            if not (c := self.by_id.get(case_id)):
                raise KeyError(case_id)
            record = {
                "case_id": c["case_id"],
                "dataset": c["dataset"],
                "npy_path": c["npy_path"],
                "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "shown_source": c["shown_source"],
                "initial_statements": c["initial_statements"],
                "physician_live_statements": cleaned,
                "software_statements": c["software_statements"],
                "ground_truth_statements": c["ground_truth_statements"],
                "agent_statements": c["agent_statements"],
            }
            self.annotations_path.parent.mkdir(parents=True, exist_ok=True)
            with self.annotations_path.open("a") as f:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")
                f.flush()
                os.fsync(f.fileno())
            self.saved[case_id] = record
            return {"ok": True, "case_id": case_id, "saved_count": len(self.saved)}


OFFLINE = None


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, data, content_type="application/json", extra_headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, str(v))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def reply_json(self, status, obj):
        self.reply(status, json.dumps(obj).encode())

    def error(self, status, message):
        self.reply_json(status, {"error": message})

    def forward(self, method, route, body=None, headers=None, timeout=600):
        name, port = MODELS[route.removesuffix("/reset")]
        connection = http.client.HTTPConnection(UPSTREAM_HOST, port, timeout=timeout)
        try:
            connection.request(method, route, body, headers or {})
            response = connection.getresponse()
            content_type = response.getheader("Content-Type") or "application/json"
            if "text/event-stream" in content_type.lower():
                self.send_response(response.status)
                self.send_header("Content-Type", content_type)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                try:
                    while line := response.readline():
                        self.wfile.write(line)
                        self.wfile.flush()
                except (OSError, http.client.HTTPException):
                    pass
                return
            status, data = response.status, response.read()
        except TimeoutError:
            return self.error(504, f"{name} timed out.")
        except (OSError, http.client.HTTPException):
            return self.error(503, f"Couldn’t reach {name}. Check its server.")
        finally:
            connection.close()
        self.reply(status, data)

    def do_GET(self):
        route = self.path.split("?", 1)[0]
        if route == "/api/config":
            return self.reply_json(200, {"offline": bool(OFFLINE and OFFLINE.cases)})
        if route == "/api/offline/cases":
            return self.reply_json(200, OFFLINE.list_cases()) if OFFLINE else self.error(404, "Offline mode is not enabled.")
        if route.startswith("/api/offline/case/"):
            if not OFFLINE:
                return self.error(404, "Offline mode is not enabled.")
            tail = route.removeprefix("/api/offline/case/")
            if tail.endswith("/ecg"):
                try:
                    res = OFFLINE.get_ecg(unquote(tail.removesuffix("/ecg")))
                except (FileNotFoundError, ValueError) as err:
                    return self.error(404, str(err))
                return self.reply(200, res[1], "application/octet-stream", {"X-Sample-Rate": res[0]}) if res else self.error(404, "Unknown case.")
            case = OFFLINE.get_case(unquote(tail))
            return self.reply_json(200, case) if case else self.error(404, "Unknown case.")
        if route in MODELS:
            return self.forward("GET", route, timeout=5)
        if route not in FILES:
            return self.send_error(404)
        path = WEB / FILES[route]
        mime = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}
        self.reply(200, path.read_bytes(), mime[path.suffix] + "; charset=utf-8")

    def do_POST(self):
        route = self.path.split("?", 1)[0]
        if route.startswith("/api/offline/case/") and route.endswith("/save"):
            if not OFFLINE:
                return self.error(404, "Offline mode is not enabled.")
            if self.headers.get_content_type() != "application/json":
                return self.error(415, "Expected JSON.")
            try:
                size = int(self.headers.get("Content-Length", 0))
                if size <= 0:
                    raise ValueError("Empty request.")
                case_id = unquote(route.removeprefix("/api/offline/case/").removesuffix("/save"))
                return self.reply_json(200, OFFLINE.save_annotation(case_id, json.loads(self.rfile.read(size)).get("statements")))
            except KeyError:
                return self.error(404, "Unknown case.")
            except ValueError as err:
                return self.error(400, str(err))
        if route.endswith("/reset") and route.removesuffix("/reset") in MODELS:
            return self.forward("POST", route, b"", timeout=10)
        if route not in MODELS:
            return self.send_error(404)
        if self.headers.get_content_type() != "application/json":
            return self.error(415, "Expected JSON.")
        try:
            size = int(self.headers.get("Content-Length", 0))
        except ValueError:
            return self.error(400, "Invalid request size.")
        if size <= 0:
            return self.error(400, "Empty request.")
        headers = {"Content-Type": "application/json"}
        if accept := self.headers.get("Accept"):
            headers["Accept"] = accept
        self.forward("POST", route, self.rfile.read(size), headers)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.getenv("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.getenv("PORT", 8000)))
    parser.add_argument("--agent-port", type=int, default=int(os.getenv("AGENT_PORT", 8001)))
    parser.add_argument("--orah-port", type=int, default=int(os.getenv("ORAH_PORT", 8002)))
    parser.add_argument("--responses", type=Path, default=Path(p) if (p := os.getenv("RESPONSES_PATH")) else None,
                        help="Path to Eko GE Marquette responses.jsonl to enable Offline physician review mode")
    parser.add_argument("--annotations", type=Path, default=Path(p) if (p := os.getenv("ANNOTATIONS_PATH")) else None,
                        help="Output JSONL path for live physician annotations (default: <responses_dir>/physician_annotations.jsonl)")
    parser.add_argument("--seed", type=int, help="Optional random seed for software vs agent blinding")
    args = parser.parse_args()
    for flag, value in (("--port", args.port), ("--agent-port", args.agent_port), ("--orah-port", args.orah_port)):
        if not 1 <= value <= 65535:
            parser.error(f"{flag} must be between 1 and 65535.")

    global MODELS, OFFLINE
    MODELS = {
        "/api/agent": ("Eko", args.agent_port),
        "/api/orah": ("Orah", args.orah_port),
        "/api/marquette": ("Eko", args.agent_port),
    }
    if args.responses is not None:
        OFFLINE = OfflineStore(args.responses, args.annotations, seed=args.seed)
        print(
            f"Offline review ready: {len(OFFLINE.cases)} cases from {OFFLINE.responses_path} "
            f"({len(OFFLINE.saved)} saved -> {OFFLINE.annotations_path})",
            flush=True,
        )
    with ThreadingHTTPServer((args.host, args.port), Handler) as server:
        print(f"Website listening on http://{args.host}:{args.port} (Eko :{args.agent_port}, Orah :{args.orah_port})", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
