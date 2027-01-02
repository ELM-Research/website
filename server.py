"""Serve the ECG chat and Marquette 12SL interpretation UI, proxy the local Eko agent server, and store offline annotations."""

import argparse
import base64
from datetime import datetime, timezone
import hmac
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
import random
import re
import struct
import threading
from urllib.parse import unquote
from uuid import uuid4
from xml.etree import ElementTree
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

WEB = Path(__file__).parent / "web"
FILES = {
    "/": "index.html",
    "/config.js": "config.js",
    "/chat.js": "chat.js",
    "/interpret.js": "interpret.js",
    "/style.css": "style.css",
    "/trace.gif": "trace.gif",
}
UPSTREAM_HOST = "127.0.0.1"
MODELS = {"/api/agent": ("Eko", 8001), "/api/marquette": ("Eko", 8001)}
CORS_ORIGINS = ("*",)
API_TOKEN = ""

LEADS = ("I", "II", "III", "aVR", "aVL", "aVF", "V1", "V2", "V3", "V4", "V5", "V6")
_LEAD_ALIASES = {lead.upper(): lead for lead in LEADS}
_UNIT_TO_MV = {
    "mv": 1.0, "millivolt": 1.0, "millivolts": 1.0,
    "uv": 1e-3, "microvolt": 1e-3, "microvolts": 1e-3,
    "v": 1e3, "volt": 1e3, "volts": 1e3,
}
_STATEMENTS_RE = re.compile(r"<statements>(.*?)</statements>", re.DOTALL | re.IGNORECASE)
_SEGMENT_RE = re.compile(r"_(\d+)$")
_WFDB_FORMATS = {16: "<i2", 61: ">i2", 32: "<i4"}

# Complete adult GE Marquette 12SL statement catalog (additional dataset phrasings from responses.jsonl are merged automatically).
BASE_CATALOG = (
    ("Rhythm", (
        "Normal sinus rhythm",
        "Sinus rhythm",
        "Sinus bradycardia",
        "Marked sinus bradycardia",
        "Sinus tachycardia",
        "Atrial fibrillation",
        "Atrial flutter",
        "Junctional rhythm",
        "Junctional bradycardia",
        "Accelerated Junctional rhythm",
        "Unusual P axis and short PR, probable junctional bradycardia",
        "Unusual P axis and short PR, probable junctional rhythm",
        "Unusual P axis and short PR, probable junctional tachycardia",
        "Unusual P axis, possible ectopic atrial bradycardia",
        "Unusual P axis, possible ectopic atrial rhythm",
        "Unusual P axis, possible ectopic atrial tachycardia",
        "Supraventricular tachycardia",
        "Wide QRS rhythm",
        "Wide QRS tachycardia",
        "Idioventricular rhythm",
        "Undetermined rhythm",
    )),
    ("Rhythm Modifiers", (
        "with sinus arrhythmia",
        "with marked sinus arrhythmia",
        "with undetermined rhythm irregularity",
        "with 1st degree AV block",
        "with short PR",
        "with 2nd degree AV block (Mobitz I)",
        "with 2nd degree AV block (Mobitz II)",
        "with 2nd degree AV block",
        "with complete heart block",
        "with AV dissociation",
        "with variable AV block",
        "with 2:1 AV conduction",
        "with 3:1 AV conduction",
        "with 4:1 AV conduction",
        "with 5:1 AV conduction",
        "with rapid ventricular response",
        "with slow ventricular response",
        "with a competing junctional pacemaker",
        "with occasional premature atrial complexes",
        "with frequent premature atrial complexes",
        "with occasional premature supraventricular complexes",
        "with frequent premature supraventricular complexes",
        "with occasional premature ventricular complexes",
        "with frequent premature ventricular complexes",
        "with occasional and consecutive premature ventricular complexes",
        "with frequent and consecutive premature ventricular complexes",
        "with occasional premature ventricular complexes in a pattern of bigeminy",
        "with frequent premature ventricular complexes in a pattern of bigeminy",
        "with premature ventricular or aberrantly conducted complexes",
        "with junctional escape complexes",
        "with ventricular escape complexes",
        "fusion complexes",
    )),
    ("Technical", (
        "*** Suspect arm lead reversal, interpretation assumes no reversal",
    )),
    ("Hypertrophy & Enlargement", (
        "Right atrial enlargement",
        "Left atrial enlargement",
        "Possible Left atrial enlargement",
        "Biatrial enlargement",
        "Right ventricular hypertrophy",
        "Possible Right ventricular hypertrophy",
        "Right ventricular hypertrophy with repolarization abnormality",
        "Left ventricular hypertrophy",
        "Left ventricular hypertrophy with QRS widening",
        "Left ventricular hypertrophy with repolarization abnormality",
        "Left ventricular hypertrophy with QRS widening and repolarization abnormality",
        "Voltage criteria for left ventricular hypertrophy",
        "Minimal voltage criteria for LVH, may be normal variant",
        "Moderate voltage criteria for LVH, may be normal variant",
        "Biventricular hypertrophy",
        "Biventricular hypertrophy with QRS widening",
        "Biventricular hypertrophy with repolarization abnormality",
        "Biventricular hypertrophy with QRS widening and repolarization abnormality",
    )),
    ("Axis & Voltage", (
        "Left axis deviation",
        "Rightward axis",
        "Right axis deviation",
        "Right superior axis deviation",
        "Indeterminate axis",
        "Low voltage QRS",
        "Pulmonary disease pattern",
    )),
    ("Conduction", (
        "RSR' or QR pattern in V1 suggests right ventricular conduction delay",
        "Incomplete right bundle branch block",
        "Incomplete right bundle branch block, plus right ventricular hypertrophy",
        "Right bundle branch block",
        "Right bundle branch block, plus right ventricular hypertrophy",
        "Incomplete left bundle branch block",
        "Left bundle branch block",
        "Left anterior fascicular block",
        "Left posterior fascicular block",
        "*** Bifascicular block ***",
        "Nonspecific intraventricular conduction delay",
        "Nonspecific intraventricular block",
    )),
    ("Infarction", (
        "Septal infarct, age undetermined",
        "Septal infarct, possibly acute",
        "Cannot rule out Septal infarct, age undetermined",
        "Anterior infarct, age undetermined",
        "Anterior infarct, possibly acute",
        "Possible Anterior infarct, age undetermined",
        "Cannot rule out Anterior infarct, age undetermined",
        "Lateral infarct, age undetermined",
        "Lateral infarct, possibly acute",
        "Possible Lateral infarct, age undetermined",
        "Inferior infarct, age undetermined",
        "Inferior infarct, possibly acute",
        "Possible Inferior infarct, age undetermined",
        "Cannot rule out Inferior infarct, age undetermined",
        "Cannot rule out Inferior infarct (masked by fascicular block?)",
        "Anteroseptal infarct, age undetermined",
        "Anteroseptal infarct, possibly acute",
        "Possible Anteroseptal infarct, age undetermined",
        "Cannot rule out Anteroseptal infarct, age undetermined",
        "Anterolateral infarct, age undetermined",
        "Anterolateral infarct, possibly acute",
        "Possible Anterolateral infarct, age undetermined",
        "Cannot rule out Anterolateral infarct, age undetermined",
        "Inferior-posterior infarct, age undetermined",
        "Inferior-posterior infarct, possibly acute",
        "Posterior infarct, age undetermined",
        "Posterior infarct, possibly acute",
        "Increased R/S ratio in V1, consider early transition or posterior infarct",
        "** ** ACUTE MI / STEMI ** **",
        "Consider right ventricular involvement in acute inferior infarct",
    )),
    ("Repolarization", (
        "Brugada pattern, type 1",
        "Nonspecific ST abnormality",
        "Nonspecific T wave abnormality",
        "Nonspecific ST and T wave abnormality",
        "Abnormal QRS-T angle, consider primary T wave abnormality",
        "Acute pericarditis",
        "Possible Acute pericarditis",
        "ST elevation, consider early repolarization, pericarditis, or injury",
        "Anterior injury pattern",
        "Lateral injury pattern",
        "Inferior injury pattern",
        "Anterolateral injury pattern",
        "Inferolateral injury pattern",
        "ST elevation, consider anterior injury or acute infarct",
        "ST elevation, consider lateral injury or acute infarct",
        "ST elevation, consider inferior injury or acute infarct",
        "ST elevation, consider anterolateral injury or acute infarct",
        "ST elevation, consider inferolateral injury or acute infarct",
        "Junctional ST depression, probably normal",
        "Junctional ST depression, probably abnormal",
        "ST depression, consider subendocardial injury",
        "Marked ST abnormality, possible septal subendocardial injury",
        "Marked ST abnormality, possible anterior subendocardial injury",
        "Marked ST abnormality, possible lateral subendocardial injury",
        "Marked ST abnormality, possible inferior subendocardial injury",
        "Marked ST abnormality, possible anteroseptal subendocardial injury",
        "Marked ST abnormality, possible anterolateral subendocardial injury",
        "Marked ST abnormality, possible inferolateral subendocardial injury",
        "T wave abnormality, consider anterior ischemia",
        "Marked T wave abnormality, consider anterior ischemia",
        "ST & T wave abnormality, consider anterior ischemia",
        "ST & Marked T wave abnormality, consider anterior ischemia",
        "T wave abnormality, consider lateral ischemia",
        "Marked T wave abnormality, consider lateral ischemia",
        "ST & T wave abnormality, consider lateral ischemia",
        "ST & Marked T wave abnormality, consider lateral ischemia",
        "T wave abnormality, consider inferior ischemia",
        "Marked T wave abnormality, consider inferior ischemia",
        "ST & T wave abnormality, consider inferior ischemia",
        "ST & Marked T wave abnormality, consider inferior ischemia",
        "T wave abnormality, consider anterolateral ischemia",
        "Marked T wave abnormality, consider anterolateral ischemia",
        "ST & T wave abnormality, consider anterolateral ischemia",
        "ST & Marked T wave abnormality, consider anterolateral ischemia",
        "T wave abnormality, consider inferolateral ischemia",
        "Marked T wave abnormality, consider inferolateral ischemia",
        "ST & T wave abnormality, consider inferolateral ischemia",
        "ST & Marked T wave abnormality, consider inferolateral ischemia",
        "Prolonged QT",
    )),
    ("ECG Classification", (
        "Normal ECG",
        "Otherwise normal ECG",
        "Borderline ECG",
        "Abnormal ECG",
    )),
)


def _load_parse_12sl():
    rules_path = Path(__file__).parent / "eko" / "toolbox" / "marquette_12sl" / "rules.py"
    if not rules_path.is_file():
        return None
    try:
        spec = importlib.util.spec_from_file_location("_marquette_12sl_rules", rules_path)
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return getattr(mod, "parse_12sl", None)
    except Exception:
        return None


_PARSE_12SL = _load_parse_12sl()


def _norm(text):
    return " ".join(text.strip().casefold().split())


def _clean_stmt_list(value):
    if not isinstance(value, list):
        return []
    out = []
    for item in value:
        if isinstance(item, str) and (s := item.strip()) and s != ".":
            out.append(s)
    return out


def _extract_agent_statements(row):
    for key in ("agent_statements", "predicted_statements"):
        if cleaned := _clean_stmt_list(row.get(key)):
            return cleaned
    resp = row.get("response")
    if not isinstance(resp, str) or not resp.strip():
        return []
    cleaned = resp.rstrip().removesuffix("<done/>").strip()
    if not cleaned:
        return []
    matches = _STATEMENTS_RE.findall(cleaned)
    if matches:
        return [line.strip() for line in matches[-1].splitlines() if line.strip() and line.strip() != "."]
    if "<statements" in cleaned.casefold() or "```" in cleaned:
        return []
    lines = [line.strip() for line in cleaned.splitlines() if line.strip() and line.strip() != "."]
    if not lines:
        return []
    if _PARSE_12SL is not None:
        return lines if all(_PARSE_12SL(line) is not None for line in lines) else []
    if any(len(line) > 160 for line in lines):
        return []
    return lines


def _unit_scale_to_mv(unit, default="microvolts"):
    key = (unit or default).strip().casefold().replace("μ", "u")
    if key not in _UNIT_TO_MV:
        raise ValueError(f"Unsupported ECG amplitude unit: {unit!r}")
    return _UNIT_TO_MV[key]


def _segment_index(path_or_id):
    if not path_or_id:
        return 0
    m = _SEGMENT_RE.search(Path(str(path_or_id)).stem)
    return int(m.group(1)) if m else 0


def _slice_bounds(total, rate, segment_index):
    seg_len = int(round(float(rate) * 10))
    start = segment_index * seg_len
    if seg_len > 0 and total >= start + seg_len:
        return start, start + seg_len
    if seg_len > 0 and total > seg_len:
        return 0, seg_len
    return 0, total


def _read_muse_xml_f32(path, segment_index=0):
    root = ElementTree.parse(path).getroot()
    rhythm = root.find("Waveform[WaveformType='Rhythm']")
    if rhythm is None:
        raise ValueError(f"Could not read Rhythm waveform from {path}")
    exp = (rhythm.findtext("SampleExponent") or "0").strip()
    if exp and int(exp) != 0:
        raise ValueError(f"Unsupported SampleExponent ({exp!r}) in {path}")
    rate = int((rhythm.findtext("SampleBase") or "0").strip())
    if rate <= 0:
        raise ValueError(f"Could not read SampleBase from {path}")
    default_units = rhythm.findtext("LeadAmplitudeUnits")

    leads = {}
    for node in rhythm.findall("LeadData"):
        name = _LEAD_ALIASES.get((node.findtext("LeadID") or "").strip().upper())
        if not name:
            continue
        unit_scale = _unit_scale_to_mv(
            (node.findtext("LeadAmplitudeUnits") or "").strip() or (default_units or "").strip(),
            default="microvolts",
        )
        scale = float((node.findtext("LeadAmplitudeUnitsPerBit") or "1").strip()) * unit_scale
        raw = base64.b64decode("".join((node.findtext("WaveFormData") or "").split()))
        leads[name] = [v * scale for v in struct.unpack(f"<{len(raw) // 2}h", raw)]

    if "I" not in leads or "II" not in leads or any(k not in leads for k in LEADS[6:]):
        raise ValueError(f"Incomplete 12-lead ECG in {path}")
    l1, l2 = leads["I"], leads["II"]
    leads.setdefault("III", [b - a for a, b in zip(l1, l2)])
    leads.setdefault("aVR", [-(a + b) * 0.5 for a, b in zip(l1, l2)])
    leads.setdefault("aVL", [a - b * 0.5 for a, b in zip(l1, l2)])
    leads.setdefault("aVF", [b - a * 0.5 for a, b in zip(l1, l2)])

    start, end = _slice_bounds(len(l1), rate, segment_index)
    buf = io.BytesIO()
    for name in LEADS:
        buf.write(struct.pack(f"<{end - start}f", *leads[name][start:end]))
    return rate, buf.getvalue()


def _order_leads_np(ecg, sig_names):
    import numpy as np

    lookup = {str(name).strip().casefold(): idx for idx, name in enumerate(sig_names)}
    if all(lead.casefold() in lookup for lead in LEADS):
        indices = [lookup[lead.casefold()] for lead in LEADS]
        return np.ascontiguousarray(ecg[indices, :], dtype=np.float32)
    if "i" in lookup and "ii" in lookup and all(lead.casefold() in lookup for lead in LEADS[6:]):
        l1 = ecg[lookup["i"]]
        l2 = ecg[lookup["ii"]]
        mapped = {
            "I": l1,
            "II": l2,
            "III": ecg[lookup["iii"]] if "iii" in lookup else (l2 - l1),
            "aVR": ecg[lookup["avr"]] if "avr" in lookup else (-(l1 + l2) * 0.5),
            "aVL": ecg[lookup["avl"]] if "avl" in lookup else (l1 - l2 * 0.5),
            "aVF": ecg[lookup["avf"]] if "avf" in lookup else (l2 - l1 * 0.5),
        }
        for lead in LEADS[6:]:
            mapped[lead] = ecg[lookup[lead.casefold()]]
        return np.ascontiguousarray(np.stack([mapped[lead] for lead in LEADS], axis=0), dtype=np.float32)
    raise ValueError(f"Incomplete 12-lead ECG leads: {list(sig_names)!r}")


def _decode_wfdb_212(raw_bytes, n_sig, n_samples=None):
    import numpy as np

    triples = len(raw_bytes) // 3
    arr = np.frombuffer(raw_bytes[: triples * 3], dtype=np.uint8).reshape(-1, 3)
    b0 = arr[:, 0].astype(np.int32)
    b1 = arr[:, 1].astype(np.int32)
    b2 = arr[:, 2].astype(np.int32)
    s0 = b0 | ((b1 & 0x0F) << 8)
    s1 = b2 | ((b1 & 0xF0) << 4)
    s0 = np.where(s0 >= 2048, s0 - 4096, s0)
    s1 = np.where(s1 >= 2048, s1 - 4096, s1)
    vals = np.empty(triples * 2, dtype=np.int32)
    vals[0::2] = s0
    vals[1::2] = s1
    total_frames = len(vals) // n_sig
    if n_samples is not None and 0 < n_samples < total_frames:
        total_frames = n_samples
    return vals[: total_frames * n_sig].reshape(total_frames, n_sig)


def _read_wfdb_hea_fallback(stem):
    import numpy as np

    hea_path = Path(f"{stem}.hea")
    lines = [
        line.strip()
        for line in hea_path.read_text(encoding="utf-8", errors="replace").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    if not lines:
        raise ValueError(f"Empty WFDB header: {hea_path}")
    header = lines[0].split()
    if "/" in header[0]:
        raise ValueError(f"Multi-segment WFDB record {hea_path} requires the wfdb package.")
    n_sig = int(header[1])
    fs = float(header[2].split("/")[0]) if len(header) >= 3 else 250.0
    n_samples = int(header[3]) if len(header) >= 4 else None
    if len(lines) < 1 + n_sig:
        raise ValueError(f"Incomplete WFDB header: {hea_path}")

    files, fmts, offsets, gains, baselines, units, names = [], [], [], [], [], [], []
    for line in lines[1 : 1 + n_sig]:
        toks = line.split()
        files.append(toks[0])
        fmt_spec = toks[1]
        offset = 0
        if "+" in fmt_spec:
            fmt_spec, off_str = fmt_spec.split("+", 1)
            offset = int(off_str)
        if ":" in fmt_spec:
            fmt_spec, skew_str = fmt_spec.split(":", 1)
            if int(skew_str) != 0:
                raise ValueError(f"Unsupported nonzero WFDB skew in {hea_path}; install wfdb to read it.")
        if "x" in fmt_spec:
            fmt_spec, spf_str = fmt_spec.split("x", 1)
            if int(spf_str) != 1:
                raise ValueError(f"Unsupported samples-per-frame in {hea_path}; install wfdb to read it.")
        fmts.append(int(fmt_spec))
        offsets.append(offset)

        gain_spec = toks[2] if len(toks) > 2 else "200"
        unit = "mV"
        if "/" in gain_spec:
            gain_spec, unit = gain_spec.split("/", 1)
        baseline = None
        if "(" in gain_spec and gain_spec.endswith(")"):
            gain_spec, base_str = gain_spec[:-1].split("(", 1)
            baseline = float(base_str)
        gain = float(gain_spec) if gain_spec else 200.0
        if gain == 0.0:
            gain = 200.0
        adc_zero = int(toks[4]) if len(toks) > 4 else 0
        gains.append(gain)
        baselines.append(float(adc_zero) if baseline is None else baseline)
        units.append(unit or "mV")
        names.append(" ".join(toks[8:]) if len(toks) > 8 else "")

    if len(set(files)) != 1 or len(set(fmts)) != 1 or len(set(offsets)) != 1:
        raise ValueError(f"Multi-file/mixed WFDB format in {hea_path} requires the wfdb package.")
    fmt, offset = fmts[0], offsets[0]
    sig_file = Path(files[0]) if Path(files[0]).is_absolute() else (stem.parent / files[0])
    if not sig_file.is_file():
        raise FileNotFoundError(f"WFDB signal file not found: {sig_file}")
    raw_bytes = sig_file.read_bytes()[offset:]

    if fmt in _WFDB_FORMATS:
        dtype = np.dtype(_WFDB_FORMATS[fmt])
        itemsize = dtype.itemsize
        usable = (len(raw_bytes) // (itemsize * n_sig)) * (itemsize * n_sig)
        samples = np.frombuffer(raw_bytes[:usable], dtype=dtype).reshape(-1, n_sig)
        if n_samples is not None and 0 < n_samples < samples.shape[0]:
            samples = samples[:n_samples]
        invalid_sentinel = -32768 if itemsize == 2 else -2147483648
        phys = samples.astype(np.float32)
        phys[samples == invalid_sentinel] = np.nan
    elif fmt == 212:
        samples = _decode_wfdb_212(raw_bytes, n_sig, n_samples)
        phys = samples.astype(np.float32)
        phys[samples == -2048] = np.nan
    else:
        raise ValueError(f"WFDB format {fmt} in {hea_path} requires the wfdb package.")

    ecg = np.empty((n_sig, phys.shape[0]), dtype=np.float32)
    for i in range(n_sig):
        scale = _unit_scale_to_mv(units[i], default="mV")
        ecg[i] = ((phys[:, i] - baselines[i]) / gains[i]) * scale
    return _order_leads_np(ecg, names), fs


def _read_wfdb_f32(path, segment_index=0):
    try:
        import numpy as np
    except ImportError as err:
        raise ValueError("Reading WFDB/MAT ECG files requires numpy; run server.py in an environment with numpy.") from err

    p = Path(path)
    stem = p.with_suffix("") if p.suffix.lower() in {".hea", ".dat", ".mat"} else p
    hea_file = Path(f"{stem}.hea")

    if hea_file.is_file():
        try:
            import wfdb
        except ImportError:
            ecg, rate = _read_wfdb_hea_fallback(stem)
        else:
            raw, fields = wfdb.rdsamp(str(stem))
            ecg = np.asarray(raw.T, dtype=np.float32)
            units = fields.get("units") or []
            if units:
                scales = np.array([_unit_scale_to_mv(u, default="mV") for u in units], dtype=np.float32)
                ecg = ecg * scales[:, None]
            ecg = _order_leads_np(ecg, fields["sig_name"])
            rate = float(fields["fs"])
    elif p.suffix.lower() == ".mat" and p.is_file():
        try:
            from scipy.io import loadmat
        except ImportError as err:
            raise ValueError("Reading standalone .mat ECG files requires scipy or a WFDB .hea header.") from err
        fields = loadmat(str(p))
        arr = fields.get("feats")
        if arr is None:
            arr = fields.get("val")
        if arr is None:
            raise ValueError(f"No ECG array ('feats' or 'val') found in {p}")
        ecg = np.asarray(arr, dtype=np.float32)
        if ecg.ndim == 2 and ecg.shape[0] != 12 and ecg.shape[1] == 12:
            ecg = ecg.T
        if ecg.ndim != 2 or ecg.shape[0] != 12:
            raise ValueError(f"Expected 12-lead ECG in {p}, got shape {ecg.shape}")
        if (ch := fields.get("channel_names")) is not None:
            names = [str(x).strip() for x in np.asarray(ch).ravel()]
            if len(names) == 12:
                ecg = _order_leads_np(ecg, names)
        sr = fields.get("curr_sample_rate")
        if sr is None:
            sr = fields.get("fs")
        rate = float(np.asarray(sr).item()) if sr is not None else (500.0 if ecg.shape[1] == 5000 else 250.0)
    else:
        raise FileNotFoundError(f"Original ECG waveform not found: {path}")

    ecg = np.nan_to_num(np.asarray(ecg, dtype=np.float32), nan=0.0, posinf=0.0, neginf=0.0)
    start, end = _slice_bounds(ecg.shape[1], rate, segment_index)
    ecg = np.ascontiguousarray(ecg[:, start:end], dtype="<f4")
    out_rate = int(rate) if float(rate).is_integer() else float(rate)
    return out_rate, ecg.tobytes()


def _as_path_str(val):
    if isinstance(val, bytes):
        val = val.decode("utf-8", errors="replace")
    elif isinstance(val, os.PathLike):
        val = os.fspath(val)
    if val is None:
        return ""
    s = str(val).strip()
    return s


def _wave_exists(path_str):
    if not path_str:
        return False
    p = Path(path_str)
    if p.is_file():
        return True
    stem = p.with_suffix("") if p.suffix.lower() in {".hea", ".dat", ".mat"} else p
    return Path(f"{stem}.hea").is_file()


def _has_waveform_source(row, responses_dir):
    for cand in (row.get("npy_path"), row.get("file_path"), row.get("xml_path"), str(responses_dir / f"{row['case_id']}.xml")):
        if _wave_exists(_as_path_str(cand)):
            return True
    return False


def _resolve_wave_path(row, responses_dir):
    npy_path = _as_path_str(row.get("npy_path"))
    if npy_path and Path(npy_path).is_file():
        if npy_path.lower().endswith(".npy"):
            try:
                import numpy as np
            except ImportError as err:
                raise ValueError("Reading .npy ECG files requires numpy; run server.py in an environment with numpy.") from err
            raw = np.load(npy_path, allow_pickle=True)
            rec = raw.item() if isinstance(raw, np.ndarray) and raw.ndim == 0 else raw
            if not isinstance(rec, dict):
                raise ValueError(f"Expected dict inside {npy_path}, got {type(rec).__name__}")
            fp = _as_path_str(rec.get("file_path"))
            if not fp:
                raise ValueError(f"{npy_path} does not contain a 'file_path' to the original waveform.")
            return fp
        return npy_path

    for cand in (row.get("file_path"), row.get("xml_path"), str(responses_dir / f"{row['case_id']}.xml")):
        fp = _as_path_str(cand)
        if _wave_exists(fp):
            return fp
    raise FileNotFoundError(f"Could not locate ECG waveform for case {row['case_id']}.")


def _load_case_ecg(row, responses_dir):
    seg_idx = _segment_index(row.get("npy_path") or row["case_id"])
    wave_path = _resolve_wave_path(row, responses_dir)
    dataset = (row.get("dataset") or "").strip().lower()
    if dataset == "agh" or wave_path.lower().endswith(".xml"):
        if not Path(wave_path).is_file():
            raise FileNotFoundError(f"Original ECG XML not found: {wave_path}")
        rate, data = _read_muse_xml_f32(wave_path, seg_idx)
        return wave_path, rate, data
    rate, data = _read_wfdb_f32(wave_path, seg_idx)
    return wave_path, rate, data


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
        self.cases, self.saved = {}, {}
        self.filtered = {}
        self._load(seed)

    def _load(self, seed):
        latest = {}
        counts = {
            "malformed": 0,
            "status_or_error": 0,
            "missing_response": 0,
            "missing_software": 0,
            "missing_ground_truth": 0,
            "missing_waveform": 0,
        }
        with self.responses_path.open() as f:
            for line in f:
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    counts["malformed"] += 1
                    continue
                if isinstance(row, dict) and (cid := row.get("case_id")):
                    latest[str(cid)] = row
                else:
                    counts["malformed"] += 1

        prior = {}
        if self.annotations_path.is_file():
            with self.annotations_path.open() as f:
                for line in f:
                    if not line.strip():
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(rec, dict) and (cid := rec.get("case_id")):
                        prior[str(cid)] = rec

        rng = random.Random(seed) if seed is not None else random.SystemRandom()
        observed = set()
        for cid, row in latest.items():
            if row.get("status", "ok") != "ok" or row.get("error"):
                counts["status_or_error"] += 1
                continue
            agent = _extract_agent_statements(row)
            if not agent:
                counts["missing_response"] += 1
                continue
            sw = _clean_stmt_list(row.get("software_statements"))
            if not sw:
                counts["missing_software"] += 1
                continue
            gt = _clean_stmt_list(row.get("physician_statements") or row.get("ground_truth_statements"))
            if not gt:
                counts["missing_ground_truth"] += 1
                continue
            if not _has_waveform_source(row, self.responses_path.parent):
                counts["missing_waveform"] += 1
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
                "ground_truth_statements": gt,
                "software_statements": sw,
                "agent_statements": agent,
            }
            # Keep the original case ID and dataset in the local annotation file only.
            self.cases[uuid4().hex] = case
            if existing and isinstance(existing.get("physician_live_statements"), list):
                self.saved[cid] = existing

        self.filtered = counts
        seen = {_norm(s) for _, items in BASE_CATALOG for s in items}
        extras = sorted({s for s in observed if _norm(s) not in seen}, key=str.casefold)
        self.catalog = [{"category": cat, "items": list(items)} for cat, items in BASE_CATALOG]
        if extras:
            self.catalog.append({"category": "Dataset Statements", "items": extras})

    def list_cases(self):
        with self.lock:
            return {
                "cases": [{"case_id": key, "saved": c["case_id"] in self.saved} for key, c in self.cases.items()],
                "statements": self.catalog,
                "saved_count": len(self.saved),
            }

    def get_case(self, case_id):
        with self.lock:
            if not (c := self.cases.get(case_id)):
                return None
            rec = self.saved.get(c["case_id"])
            return {
                "case_id": case_id,
                "initial_statements": list(c["initial_statements"]),
                "live_statements": list(rec["physician_live_statements"]) if rec else None,
                "saved": rec is not None,
            }

    def get_ecg(self, case_id):
        with self.lock:
            c = self.cases.get(case_id)
        if not c:
            return None
        wave_path, rate, data = _load_case_ecg(c, self.responses_path.parent)
        with self.lock:
            c["file_path"] = wave_path
        return rate, data

    def save_annotation(self, case_id, live_statements):
        if not isinstance(live_statements, list) or not all(isinstance(s, str) for s in live_statements):
            raise ValueError("statements must be a list of strings.")
        cleaned = [s.strip() for s in live_statements if s.strip()]
        if not cleaned:
            raise ValueError("Include at least one statement before saving.")

        with self.lock:
            if not (c := self.cases.get(case_id)):
                raise KeyError(case_id)
            record = {
                "case_id": c["case_id"],
                "dataset": c["dataset"],
                "npy_path": c["npy_path"],
                "file_path": c["file_path"],
                "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "shown_source": c["shown_source"],
                "initial_statements": list(c["initial_statements"]),
                "physician_live_statements": cleaned,
                "edited": cleaned != c["initial_statements"],
                "ground_truth_statements": list(c["ground_truth_statements"]),
                "software_statements": list(c["software_statements"]),
                "agent_statements": list(c["agent_statements"]),
            }
            self.annotations_path.parent.mkdir(parents=True, exist_ok=True)
            with self.annotations_path.open("a") as f:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")
                f.flush()
                os.fsync(f.fileno())
            self.saved[c["case_id"]] = record
            return {"ok": True, "case_id": case_id, "saved_count": len(self.saved)}


OFFLINE = None


class Handler(BaseHTTPRequestHandler):
    def _cors_headers(self):
        if not CORS_ORIGINS:
            return {}
        headers = {
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept",
            "Access-Control-Expose-Headers": "X-Sample-Rate",
        }
        if "*" in CORS_ORIGINS:
            headers["Access-Control-Allow-Origin"] = "*"
        else:
            origin = self.headers.get("Origin", "")
            if origin in CORS_ORIGINS:
                headers["Access-Control-Allow-Origin"] = origin
                headers["Vary"] = "Origin"
        return headers

    def _authorized(self):
        if not API_TOKEN:
            return True
        auth = self.headers.get("Authorization") or ""
        return auth.startswith("Bearer ") and hmac.compare_digest(auth[7:], API_TOKEN)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        for k, v in self._cors_headers().items():
            self.send_header(k, v)
        self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()

    def reply(self, status, data, content_type="application/json", extra_headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in self._cors_headers().items():
            self.send_header(k, v)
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
                self.send_header("X-Accel-Buffering", "no")
                for k, v in self._cors_headers().items():
                    self.send_header(k, v)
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
        if route.startswith("/api/") and not self._authorized():
            return self.error(401, "Unauthorized. Check your server token.")
        if route == "/api/config":
            return self.reply_json(200, {"ok": True, "offline": bool(OFFLINE and OFFLINE.cases)})
        if route == "/api/offline/cases":
            return self.reply_json(200, OFFLINE.list_cases()) if OFFLINE else self.error(404, "Offline mode is not enabled.")
        if route.startswith("/api/offline/case/"):
            if not OFFLINE:
                return self.error(404, "Offline mode is not enabled.")
            tail = route.removeprefix("/api/offline/case/")
            if tail.endswith("/ecg"):
                try:
                    res = OFFLINE.get_ecg(unquote(tail.removesuffix("/ecg")))
                except (OSError, ValueError) as err:
                    self.log_error("ECG load failed: %s", err)
                    return self.error(404, "Could not load this ECG.")
                return self.reply(200, res[1], "application/octet-stream", {"X-Sample-Rate": res[0]}) if res else self.error(404, "Unknown case.")
            case = OFFLINE.get_case(unquote(tail))
            return self.reply_json(200, case) if case else self.error(404, "Unknown case.")
        if route in MODELS:
            return self.forward("GET", route, timeout=5)
        if route not in FILES:
            return self.send_error(404)
        path = WEB / FILES[route]
        mime = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".gif": "image/gif"}
        content_type = mime[path.suffix]
        if content_type.startswith("text/"):
            content_type += "; charset=utf-8"
        self.reply(200, path.read_bytes(), content_type)

    def do_POST(self):
        route = self.path.split("?", 1)[0]
        if route.startswith("/api/") and not self._authorized():
            return self.error(401, "Unauthorized. Check your server token.")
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
            except OSError as err:
                self.log_error("Annotation save failed: %s", err)
                return self.error(500, "Could not save the annotation locally.")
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
    parser.add_argument("--cors-origin", default=os.getenv("CORS_ORIGIN", "*"),
                        help="Allowed CORS origin(s), comma-separated (default: '*')")
    parser.add_argument("--api-token", default=os.getenv("API_TOKEN", ""),
                        help="Optional Bearer token required on /api/* requests")
    parser.add_argument("--responses", type=Path, default=Path(p) if (p := os.getenv("RESPONSES_PATH")) else None,
                        help="Path to Eko GE Marquette responses.jsonl to enable Offline physician review mode")
    parser.add_argument("--annotations", type=Path, default=Path(p) if (p := os.getenv("ANNOTATIONS_PATH")) else None,
                        help="Output JSONL path for live physician annotations (default: <responses_dir>/physician_annotations.jsonl)")
    parser.add_argument("--seed", type=int, help="Optional random seed for software vs agent blinding")
    args = parser.parse_args()
    for flag, value in (("--port", args.port), ("--agent-port", args.agent_port)):
        if not 1 <= value <= 65535:
            parser.error(f"{flag} must be between 1 and 65535.")

    global MODELS, OFFLINE, CORS_ORIGINS, API_TOKEN
    MODELS = {
        "/api/agent": ("Eko", args.agent_port),
        "/api/marquette": ("Eko", args.agent_port),
    }
    CORS_ORIGINS = tuple(o.strip().rstrip("/") for o in args.cors_origin.split(",") if o.strip())
    API_TOKEN = args.api_token.strip()
    if args.responses is not None:
        OFFLINE = OfflineStore(args.responses, args.annotations, seed=args.seed)
        dropped = {k: v for k, v in OFFLINE.filtered.items() if v}
        dropped_note = f", filtered {sum(dropped.values())} ({', '.join(f'{k}={v}' for k, v in dropped.items())})" if dropped else ""
        print(
            f"Offline review ready: {len(OFFLINE.cases)} cases from {OFFLINE.responses_path} "
            f"({len(OFFLINE.saved)} saved{dropped_note} -> {OFFLINE.annotations_path})",
            flush=True,
        )
    auth_note = ", token auth enabled" if API_TOKEN else ""
    with ThreadingHTTPServer((args.host, args.port), Handler) as server:
        print(f"Website listening on http://{args.host}:{args.port} (Eko :{args.agent_port}{auth_note})", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
