"""Choir Practice scan server.

POST /scan            upload a PDF or photo of sheet music -> {"job": id}
GET  /jobs/{id}       progress: queued / running / done / error
GET  /jobs/{id}/result  the recognised score as one MusicXML file
Audiveris does the recognition; several "movements" are merged into one score.
Uploaded files are deleted as soon as a job finishes; results are kept for one hour.

Cost guard: scan time is counted per calendar month (stored in a Cloud Storage object when
USAGE_BUCKET is set) and new scans are refused once USAGE_CAP_MINUTES is reached, which is set
well below the Cloud Run free tier. If the counter cannot be read, scanning is refused (fail safe).
"""
import json
import urllib.request
import asyncio
import collections
import glob
import os
import queue
import re
import shutil
import subprocess
import threading
import time
import uuid
import zipfile
import xml.etree.ElementTree as ET

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response

AUDIVERIS = os.environ.get("AUDIVERIS", "/opt/audiveris/bin/Audiveris")
LANGS = os.environ.get("OCR_LANGS", "eng")
WORK = os.environ.get("WORK_DIR", "/tmp/jobs")
MAX_BYTES = 40 * 1024 * 1024
TIMEOUT = int(os.environ.get("JOB_TIMEOUT", 25 * 60))
MAX_WAITING = 3
USAGE_BUCKET = os.environ.get("USAGE_BUCKET", "")
CAP_SECONDS = int(os.environ.get("USAGE_CAP_MINUTES", 500)) * 60
OVERHEAD = 90  # seconds counted extra per scan (start-up, uploads, polling)
KEEP = 60 * 60
EXTS = {".pdf", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"}
ORIGINS = os.environ.get(
    "ALLOWED_ORIGINS",
    "https://jverhoef86.github.io,http://localhost:8321,http://127.0.0.1:8321",
).split(",")

app = FastAPI(title="Choir Practice scan server")
app.add_middleware(CORSMiddleware, allow_origins=ORIGINS, allow_methods=["GET", "POST"], allow_headers=["*"])

jobs: dict = {}


# ------------------------------------------------------------------ monthly usage (cost guard)
usage_lock = threading.Lock()
usage_cache = {"month": "", "seconds": 0.0, "read": 0.0}
OBJ = "usage.json"


def this_month():
    return time.strftime("%Y-%m", time.gmtime())


def gcs_token():
    req = urllib.request.Request(
        "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
        headers={"Metadata-Flavor": "Google"})
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.load(r)["access_token"]


def gcs_read():
    req = urllib.request.Request(
        f"https://storage.googleapis.com/storage/v1/b/{USAGE_BUCKET}/o/{OBJ}?alt=media",
        headers={"Authorization": "Bearer " + gcs_token()})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return {}
        raise


def gcs_write(data):
    req = urllib.request.Request(
        f"https://storage.googleapis.com/upload/storage/v1/b/{USAGE_BUCKET}/o?uploadType=media&name={OBJ}",
        data=json.dumps(data).encode(), method="POST",
        headers={"Authorization": "Bearer " + gcs_token(), "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10):
        pass


def usage_seconds(fresh=False):
    """Scan seconds used this month. Raises if the counter can't be read."""
    with usage_lock:
        m = this_month()
        if USAGE_BUCKET and (fresh or time.time() - usage_cache["read"] > 60 or usage_cache["month"] != m):
            data = gcs_read()
            usage_cache.update(month=m, seconds=float(data.get(m, 0)), read=time.time())
        if usage_cache["month"] != m:
            usage_cache.update(month=m, seconds=0.0)
        return usage_cache["seconds"]


def add_usage(seconds):
    with usage_lock:
        m = this_month()
        if USAGE_BUCKET:
            for _ in range(3):
                try:
                    data = gcs_read()
                    data[m] = float(data.get(m, 0)) + seconds
                    gcs_write(data)
                    usage_cache.update(month=m, seconds=data[m], read=time.time())
                    return
                except Exception:  # noqa: BLE001
                    time.sleep(2)
        if usage_cache["month"] != m:
            usage_cache.update(month=m, seconds=0.0)
        usage_cache["seconds"] += seconds


def usage_info():
    try:
        used = usage_seconds()
        return {"used_min": round(used / 60), "cap_min": CAP_SECONDS // 60, "month": this_month(), "ok": True}
    except Exception:  # noqa: BLE001
        return {"used_min": None, "cap_min": CAP_SECONDS // 60, "month": this_month(), "ok": False}
work_queue: "queue.Queue[str]" = queue.Queue()


# ------------------------------------------------------------------ worker
def worker():
    while True:
        jid = work_queue.get()
        job = jobs.get(jid)
        if job:
            run_job(job)


STEP_RE = re.compile(r"(LOAD|BINARY|SCALE|GRID|HEADERS|STEM_SEEDS|BEAMS|LEDGERS|HEADS|STEMS|REDUCTION|CUE_BEAMS|TEXTS|MEASURES|CHORDS|CURVES|SYMBOLS|LINKS|RHYTHMS|PAGE)")
SHEET_RE = re.compile(r"\[\w+#(\d+)\]")


def run_audiveris(job, args, deadline, phase):
    """Run Audiveris once; returns (sheet numbers seen, sheet numbers that failed)."""
    job["phase"] = phase
    proc = subprocess.Popen([AUDIVERIS, "-batch", *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    timer = threading.Timer(max(1, deadline - time.time()), proc.kill)
    timer.start()
    seen, failed = set(), set()
    any_fail = False
    try:
        for line in proc.stdout:
            line = line.rstrip()
            if not line or line.startswith("Picked up JAVA_TOOL_OPTIONS"):
                continue
            job["log"].append(line)
            print(f"[job {job['id'][:8]}] {line}", flush=True)  # also kept in Cloud Logging
            m = SHEET_RE.search(line)
            if m:
                n = int(m.group(1))
                seen.add(n)
                job["sheet"] = n
                if "Error processing stub" in line:
                    failed.add(n)
            if "Error processing stub" in line:
                any_fail = True
            m = STEP_RE.search(line)
            if m:
                job["step"] = m.group(1)
        proc.wait()
    finally:
        timer.cancel()
    if not seen:  # single-image input: Audiveris logs "[score]" without a sheet number
        seen = {1}
        if any_fail:
            failed = {1}
    return seen, failed


def big_slanted_text(page):
    """Large or diagonal text, which is what watermarks look like (notes and lyrics are small and level)."""
    found = []
    for b in page.get_text("dict")["blocks"]:
        for line in b.get("lines", []):
            dy = abs(line["dir"][1])
            for sp in line["spans"]:
                if sp["text"].strip() and (sp["size"] >= 36 or (dy > 0.2 and sp["size"] >= 20)):
                    found.append(sp["text"].strip())
    return found


def strip_watermarks(job):
    """Publishers' preview PDFs print e.g. "For Preview Only" diagonally across the notes, which ruins
    recognition. When it is a separate layer (form XObject) or an annotation, remove it."""
    if not job["input"].lower().endswith(".pdf"):
        return
    try:
        import pymupdf
        doc = pymupdf.open(job["input"])
        removed = set()
        for page in doc:
            if not big_slanted_text(page):
                continue
            for xref, *_ in page.get_xobjects():
                if xref in removed:
                    continue
                before = (len(page.get_drawings()), len(page.get_images()), len(page.get_text()))
                keep = doc.xref_stream(xref)
                doc.update_stream(xref, b"")
                after = (len(page.get_drawings()), len(page.get_images()), len(page.get_text()))
                # Only the watermark may go: the staves, notes and lyrics must all still be there.
                if big_slanted_text(page) or after[0] < before[0] * 0.95 or after[1] < before[1] or after[2] < before[2] - 100:
                    doc.update_stream(xref, keep)  # that wasn't it
                else:
                    removed.add(xref)
                    break
            for annot in list(page.annots() or []):
                if annot.type[1] in ("Watermark", "Stamp"):
                    page.delete_annot(annot)
                    removed.add(f"annot{page.number}")
        if removed:
            clean = os.path.join(job["dir"], "clean.pdf")
            doc.save(clean)
            job["input"] = clean
            job["log"].append(f"Removed {len(removed)} watermark layer(s) before recognition")
        doc.close()
    except Exception as e:  # noqa: BLE001 - recognition still works on the original
        job["log"].append(f"Watermark check skipped: {e}")


def run_job(job):
    """Two passes: find pages that have staves (fast), then transcribe only those.
    In batch mode Audiveris exports nothing when any page fails (e.g. a title page)."""
    job["status"] = "running"
    job["started"] = time.time()
    deadline = job["started"] + TIMEOUT
    d = job["dir"]
    try:
        strip_watermarks(job)
        seen, failed = run_audiveris(job, ["-step", "GRID", "-output", os.path.join(d, "check"), "--", job["input"]], deadline, "checking")
        good = sorted(seen - failed)
        if not good:
            raise RuntimeError("No music staves were found on any page. Try a sharper scan or a PDF exported directly from notation software.")
        job["pages"] = {"total": len(seen), "music": len(good), "skipped": sorted(failed)}
        files = []
        for attempt in range(2):
            out = os.path.join(d, f"out{attempt}")
            args = ["-transcribe", "-export"]
            if failed and len(seen) > 1:
                args += ["-sheets", *[str(n) for n in good]]
            args += ["-output", out, "-constant", f"org.audiveris.omr.text.Language.defaultSpecification={LANGS}",
                     # Dense pages can need more than Audiveris' default 120 s per step on a cloud CPU
                     "-constant", "org.audiveris.omr.Main.sheetStepTimeOut=600"]
            # Note: Book.processAllStubsInParallel is faster but crashes intermittently in 5.11 (NPE on sheet parameters).
            _, failed2 = run_audiveris(job, args + ["--", job["input"]], deadline, "reading")
            files = [f for f in glob.glob(os.path.join(out, "**", "*"), recursive=True)
                     if f.lower().endswith((".mxl", ".musicxml", ".xml")) and os.path.isfile(f)]
            if files or time.time() >= deadline:
                break
            # Some page failed in a later step: try once more without it.
            failed2 &= set(good)
            if not failed2:
                break
            failed |= failed2
            good = [n for n in good if n not in failed2]
            job["pages"]["skipped"] = sorted(failed)
            job["pages"]["music"] = len(good)
            if not good:
                break
        if not files:
            if time.time() >= deadline:
                raise RuntimeError("Recognition took too long and was stopped.")
            raise RuntimeError("No music could be recognised. Try a sharper scan or a PDF exported directly from notation software.")
        job["result"], job["info"] = merge_scores(sorted(files, key=natural_key))
        job["info"]["pages"] = job["pages"]
        job["status"] = "done"
    except Exception as e:  # noqa: BLE001
        job["status"] = "error"
        job["error"] = str(e)
    finally:
        job["finished"] = time.time()
        add_usage(job["finished"] - job["started"] + OVERHEAD)
        shutil.rmtree(job["dir"], ignore_errors=True)


def natural_key(s):
    return [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", s)]


def load_score(path):
    if path.lower().endswith(".mxl"):
        with zipfile.ZipFile(path) as z:
            name = None
            if "META-INF/container.xml" in z.namelist():
                rf = ET.fromstring(z.read("META-INF/container.xml")).find(".//{*}rootfile")
                if rf is None:
                    rf = ET.fromstring(z.read("META-INF/container.xml")).find(".//rootfile")
                name = rf.get("full-path") if rf is not None else None
            if not name:
                name = next(n for n in z.namelist() if n.lower().endswith((".xml", ".musicxml")) and not n.startswith("META-INF"))
            data = z.read(name)
    else:
        with open(path, "rb") as f:
            data = f.read()
    return ET.fromstring(data)


def merge_scores(paths):
    """Append the measures of every movement to the first one (when the parts match)."""
    roots = [load_score(p) for p in paths]
    roots = [r for r in roots if r.tag == "score-partwise"]
    if not roots:
        raise RuntimeError("The recognised result was not a readable score.")
    base = roots[0]
    parts = base.findall("part")
    skipped = 0
    for r in roots[1:]:
        other = r.findall("part")
        if len(other) != len(parts):
            skipped += 1
            continue
        for i, p in enumerate(other):
            for m in p.findall("measure"):
                parts[i].append(m)
    for p in parts:
        for k, m in enumerate(p.findall("measure")):
            m.set("number", str(k + 1))
    names = [(sp.findtext("part-name") or sp.get("id") or "").strip() for sp in base.iter("score-part")]
    info = {
        "movements": len(roots), "skipped": skipped, "parts": names,
        "measures": len(parts[0].findall("measure")) if parts else 0,
    }
    xml = b'<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(base, encoding="utf-8")
    return xml, info


def cleanup():
    while True:
        time.sleep(300)
        now = time.time()
        for jid, job in list(jobs.items()):
            if job.get("finished") and now - job["finished"] > KEEP:
                jobs.pop(jid, None)


threading.Thread(target=worker, daemon=True).start()
threading.Thread(target=cleanup, daemon=True).start()


# ------------------------------------------------------------------ API
@app.get("/")
def status():
    busy = sum(1 for j in jobs.values() if j["status"] in ("queued", "running"))
    return {"ok": True, "service": "choir-practice-scan", "audiveris": os.environ.get("AUDIVERIS_VERSION", "?"),
            "jobs_waiting": busy, "usage": usage_info()}


@app.post("/scan")
async def scan(file: UploadFile = File(...)):
    ext = os.path.splitext(file.filename or "")[1].lower()
    if ext not in EXTS:
        raise HTTPException(400, "Please upload a PDF or an image (png, jpg, tiff).")
    active = sum(1 for j in jobs.values() if j["status"] in ("queued", "running"))
    if active >= MAX_WAITING:
        raise HTTPException(429, "The scan server is busy. Please try again in a few minutes.")
    try:
        used = usage_seconds(fresh=True)
    except Exception:  # noqa: BLE001
        raise HTTPException(503, "Scanning is paused: the monthly usage counter could not be checked (this protects against costs).")
    if used + (active + 1) * (TIMEOUT + OVERHEAD) > CAP_SECONDS:
        raise HTTPException(429, f"This month's free scan time ({CAP_SECONDS // 60} minutes) is used up, so scanning is paused until next month to avoid any costs.")
    jid = uuid.uuid4().hex
    d = os.path.join(WORK, jid)
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, "score" + ext)
    size = 0
    with open(path, "wb") as f:
        while chunk := await file.read(1 << 20):
            size += len(chunk)
            if size > MAX_BYTES:
                f.close()
                shutil.rmtree(d, ignore_errors=True)
                raise HTTPException(413, "The file is too large (max 40 MB).")
            f.write(chunk)
    jobs[jid] = {
        "id": jid, "status": "queued", "created": time.time(), "dir": d, "input": path,
        "log": collections.deque(maxlen=5000), "sheet": 0, "step": "",
    }
    work_queue.put(jid)
    return {"job": jid}


@app.get("/jobs/{jid}")
def job_status(jid: str):
    job = jobs.get(jid)
    if not job:
        raise HTTPException(404, "Unknown or expired job.")
    ahead = sum(1 for j in jobs.values() if j["status"] in ("queued", "running") and j["created"] < job["created"])
    now = time.time()
    return {
        "status": job["status"],
        "ahead": ahead if job["status"] == "queued" else 0,
        "elapsed": round((job.get("finished") or now) - (job.get("started") or now)),
        "sheet": job["sheet"], "step": job["step"], "phase": job.get("phase", ""), "pages": job.get("pages"),
        "last": job["log"][-1] if job["log"] else "",
        "error": job.get("error"), "info": job.get("info"),
    }


@app.get("/jobs/{jid}/wait")
async def job_wait(jid: str):
    """Held open by the client while a scan runs (Cloud Run only gives CPU while a request is open)."""
    start = time.time()
    while time.time() - start < 55 * 60:
        job = jobs.get(jid)
        if not job:
            raise HTTPException(404, "Unknown or expired job.")
        if job["status"] in ("done", "error"):
            return {"status": job["status"]}
        await asyncio.sleep(1)
    return {"status": "timeout"}


@app.get("/jobs/{jid}/log")
def job_log(jid: str):
    job = jobs.get(jid)
    if not job:
        raise HTTPException(404, "Unknown or expired job.")
    return {"log": list(job["log"])}


@app.get("/jobs/{jid}/result")
def job_result(jid: str):
    job = jobs.get(jid)
    if not job or job["status"] != "done":
        raise HTTPException(404, "No result (yet).")
    return Response(job["result"], media_type="application/vnd.recordare.musicxml+xml",
                    headers={"Content-Disposition": 'attachment; filename="scanned.musicxml"'})
