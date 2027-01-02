"""Private upload page for form-lab. Binds to this machine only; Tailscale Serve puts it on the tailnet at /form."""
import html, json, os, re, shutil, subprocess, sys, threading, time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from queue import Queue

LAB = Path(os.environ.get("FORM_LAB", Path.home() / "data/run-form")); RUNS = LAB / "runs"
GAME = Path.home() / ".t3/scratch/PLAYER-ACTIVE"
PORT, LIMIT, BASE = 8846, 1_500_000_000, "/form"
TYPES = {".mp4": "video/mp4", ".jpg": "image/jpeg"}
jobs = Queue()
CSS = """:root{color-scheme:light dark;--bg:#f7f1e6;--ink:#2c241d;--soft:#75685b;--card:#fffaf1;--line:#e2d6c3;--go:#2f7d4f;--warn:#a85b12}
@media(prefers-color-scheme:dark){:root{--bg:#1d1916;--ink:#f3eadd;--soft:#b3a594;--card:#28221d;--line:#3d342c;--go:#7fce9c;--warn:#efad62}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.5 system-ui,sans-serif}main{max-width:680px;margin:auto;padding:24px 16px 64px}
h1{font-size:30px;line-height:1.15;margin:0 0 8px}h2{font-size:19px;margin:32px 0 8px}p{margin:0 0 12px}.soft{color:var(--soft);font-size:15px}a{color:var(--go)}
.cue{font-size:30px;font-weight:700;line-height:1.2;margin:4px 0 12px}video{width:100%;border-radius:10px;background:#000;display:block}
label{display:block;margin:16px 0 6px;font-weight:600}input,select{width:100%;min-height:48px;font:inherit;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:inherit}
button{min-height:52px;width:100%;margin-top:20px;border:0;border-radius:8px;background:var(--go);color:var(--bg);font:600 18px system-ui}button:disabled{opacity:.6}button.plain{background:none;color:var(--soft);font-weight:400;font-size:15px}
dl{margin:0}dl div{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:10px 0;border-bottom:1px solid var(--line)}dt{color:var(--soft)}dd{margin:0;font-variant-numeric:tabular-nums}.low{color:var(--warn);font-size:14px;display:block}
.shots{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}.shots img{width:100%;border-radius:6px;display:block}ul{padding-left:20px}"""


def page(title, body, extra=""):
    return f"<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>{title}</title><style>{CSS}</style>{extra}<main>{body}</main></html>"


def status(run):
    f = run / "status.txt"
    return f.read_text(encoding="utf-8", errors="replace") if f.exists() else "Waiting its turn"


def home():
    runs = sorted((r for r in RUNS.iterdir() if r.is_dir()), key=lambda r: r.stat().st_ctime, reverse=True)
    items = "".join(f"<li><a href='{BASE}/r/{r.name}'>{html.escape(r.name)}</a> <span class=soft>{html.escape(status(r))}</span></li>" for r in runs[:40])
    return page("Running form", f"""<h1>Check my running form</h1><p>Film 20 to 30 seconds on the treadmill. You get an overlay, your numbers and one thing to work on.</p>
<ul class=soft><li>Phone side-on at hip height, whole body in frame</li><li>60 fps or slow motion, lots of light</li><li>Fitted shorts, barefoot or thin shoes</li></ul>
<form id=f><label for=v>Video</label><input id=v type=file accept='video/*' required>
<label for=p>Calf or Achilles pain right now</label><select id=p required><option value=''>Choose</option>{''.join(f"<option value={i}>{i}{' none' if i == 0 else ' worst' if i == 10 else ''}</option>" for i in range(11))}</select>
<label for=n>Anything to add</label><input id=n maxlength=200 placeholder='Easy pace, mile 2, left calf tight'>
<button id=b>Check my form</button></form><p class=soft>The video stays on your PC. Still frames go to OpenAI.</p><h2>Past checks</h2><ul>{items or '<li>None yet</li>'}</ul>
<script>f.onsubmit=e=>{{e.preventDefault();const x=new XMLHttpRequest();x.open('POST','{BASE}/upload');x.setRequestHeader('X-Form-Lab',encodeURIComponent(p.value+'|'+n.value));
x.upload.onprogress=e=>b.textContent='Uploading '+Math.round(e.loaded/e.total*100)+'%';x.onload=()=>{{if(x.status==200)location=x.responseText;else{{b.disabled=false;b.textContent=x.responseText||'Upload failed. Try again'}}}};
x.onerror=()=>{{b.disabled=false;b.textContent='Lost connection. Try again'}};b.disabled=true;x.send(v.files[0])}}</script>""")


def report(run):
    s = status(run); u = f"{BASE}/r/{run.name}"
    bye = f"<p style='margin-top:40px'><button class=plain onclick=\"if(confirm('Delete this video and its report?'))fetch('{u}/delete',{{method:'POST',headers:{{'X-Form-Lab':'1'}}}}).then(()=>location='{BASE}/')\">Delete this check</button></p>"
    if s != "Done":
        failed = s.startswith("Failed")
        return page("Running form", f"<h1>{'That one did not work' if failed else html.escape(s)}</h1><p>{html.escape(s[8:]) if failed else 'This takes about 3 minutes. You can close this page.'}</p><p><a href='{BASE}/'>Back</a></p>{bye if failed else ''}", "" if failed else "<meta http-equiv=refresh content=5>")
    d = json.loads((run / "report.json").read_text(encoding="utf-8")); c = {k: html.escape(v) for k, v in d["coach"].items()}
    rows = "".join(f"<div><dt>{html.escape(k)}</dt><dd>{html.escape(v)}{'<span class=low>Rough, do not act on it</span>' if t == 'low' else ''}</dd></div>" for k, v, t in d["rows"])
    shots = "".join(f"<img src='{u}/{x}.jpg' alt='{ {'l': 'Landing', 'm': 'Mid-step', 'o': 'Push-off'}[x[0]] }'>" for x in sorted(d["shots"], key=lambda x: (re.sub(r'\D', '', x).zfill(3), 'lmo'.index(x[0]))))
    return page("Running form", f"""<p class=soft><a href='{BASE}/'>All checks</a></p><p>Your cue</p><p class=cue>{c['cue']}</p><p>{c['fix']} {c['why']}</p><video src='{u}/overlay.mp4' controls loop playsinline muted></video>
<p class=soft>Slowed down. Amber means the two trackers disagree.</p>{f"<h2>Going well</h2><p>{c['good']}</p>" if c['good'] else ''}<h2>Next</h2><p>{c['drill']}</p>
<h2>Your numbers</h2><dl>{rows}</dl><p class=soft style='margin-top:12px'>{'Slow motion spotted, timing corrected. ' if d['slow'] > 1 else ''}{'Filmed under 50 fps, so landing moments are blurry. ' if d['fps'] * d['slow'] < 50 else ''}Achilles load cannot be measured from video yet.</p>
<h2>Landing, mid-step, push-off</h2><div class=shots>{shots}</div><h2>What this can't tell</h2><p>{c['unsure']}</p>{bye}""")


class H(BaseHTTPRequestHandler):
    def send(self, code, body, kind="text/html; charset=utf-8", head=()):
        body = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        for k, v in (("Content-Type", kind), ("Content-Length", str(len(body))), ("X-Content-Type-Options", "nosniff"), *head):
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def parts(self):
        p = self.path.split("?")[0]; p = p[len(BASE):] if p.startswith(BASE) else p
        return [x for x in p.split("/") if x]

    def run(self, name):
        return RUNS / name if re.fullmatch(r"[\w-]{1,40}", name) and (RUNS / name).is_dir() else None

    def do_GET(self):
        p = self.parts()
        if not p:
            return self.send(200, home())
        run = self.run(p[1]) if len(p) in (2, 3) and p[0] == "r" else None
        if run and len(p) == 2:
            return self.send(200, report(run))
        if run and re.fullmatch(r"overlay\.mp4|(land|mid|off)\d+\.jpg", p[2]) and (run / p[2]).exists():
            f = run / p[2]; size = f.stat().st_size; r = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
            if r and int(r[1]) < size:
                a = int(r[1]); b = min(int(r[2] or size - 1), size - 1)
                with f.open("rb") as h:
                    h.seek(a); return self.send(206, h.read(b - a + 1), TYPES[f.suffix], [("Content-Range", f"bytes {a}-{b}/{size}"), ("Accept-Ranges", "bytes")])
            return self.send(200, f.read_bytes(), TYPES[f.suffix], [("Accept-Ranges", "bytes")])
        self.send(404, "Not found", "text/plain")
    do_HEAD = do_GET

    def do_POST(self):
        from urllib.parse import unquote
        p, feel = self.parts(), self.headers.get("X-Form-Lab"); self.close_connection = True
        if not feel:                                             # other sites cannot send this header
            return self.send(403, "No", "text/plain")
        if len(p) == 3 and p[0] == "r" and p[2] == "delete" and (run := self.run(p[1])) and (status(run) == "Done" or status(run).startswith("Failed")):
            shutil.rmtree(run); return self.send(200, "ok", "text/plain")
        n = int(self.headers.get("Content-Length") or 0)
        if p != ["upload"] or not 0 < n <= LIMIT:
            return self.send(413 if n > LIMIT else 400, "That video is too big. Trim it to 30 seconds", "text/plain")
        run = RUNS / datetime.now().strftime("%Y-%m-%d-%H%M%S"); run.mkdir(parents=True)
        with (run / "source.video").open("wb") as f:
            while n and (b := self.rfile.read(min(n, 1 << 20))):
                f.write(b); n -= len(b)
        if n:
            shutil.rmtree(run); return
        jobs.put((run, unquote(feel)[:210])); self.send(200, f"{BASE}/r/{run.name}", "text/plain")

    def log_message(self, *a):
        pass


def worker():
    while True:
        run, feel = jobs.get()
        while GAME.exists() and time.time() - GAME.stat().st_mtime < 3 * 3600:
            (run / "status.txt").write_text("Waiting for your game to finish"); time.sleep(20)
        with (run / "log.txt").open("w") as log:
            try:
                subprocess.run([sys.executable, "-W", "ignore", str(Path(__file__).with_name("analyze.py")), str(run / "source.video"), str(run), feel], stdout=log, stderr=log, timeout=900,
                               creationflags=getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0) | getattr(subprocess, "CREATE_NO_WINDOW", 0))
            except subprocess.TimeoutExpired:
                (run / "status.txt").write_text("Failed: it took over 15 minutes. Try a shorter clip.")
        if status(run) != "Done" and not status(run).startswith("Failed"):
            (run / "status.txt").write_text("Failed: it stopped unexpectedly, see log.txt")


if __name__ == "__main__":
    RUNS.mkdir(parents=True, exist_ok=True)
    threading.Thread(target=worker, daemon=True).start()
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
