#!/usr/bin/env python3
"""대시픽 호스트 에이전트 (VM에서 root, systemd로 실행. 파이썬 표준 라이브러리만 사용)

서버(컨테이너)는 설정·요청을 파일로 남기기만 하고, 실제 실행은 이 에이전트가 한다.
  tick      3분마다(timer): 관리 요청 처리 → GitHub 새 커밋 확인·자동 반영 → 최신 APK 받기 → 상태 기록
  requests  요청 파일이 생기면 즉시(path unit): 관리 요청만 처리
  update    지금 업데이트(dashpic update)
  install   systemd 유닛·관리 명령 설치(install.sh가 호출)
  tunnel-login HOST   Cloudflare 로그인 링크 발급 → 로그인 완료 시 터널·DNS·서비스 자동 구성(백그라운드)

파일(/opt/dashpic/data/control): requests/*.json, status.json, config.json, setup-code.txt, reset-admin
"""
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request

ROOT = os.environ.get("DASHPIC_ROOT", "/opt/dashpic")   # 테스트용 재정의
SRC = f"{ROOT}/src"
SRV = f"{SRC}/server"
DATA = f"{ROOT}/data"
CTL = f"{DATA}/control"
REQ = f"{CTL}/requests"
APP = f"{DATA}/app"
REPO_API = "https://api.github.com/repos/lcscom/dashpic"
AGENT_VERSION = "1.0"
CF_HOME = os.environ.get("DASHPIC_CF_HOME", "/root/.cloudflared")
CF_ETC = os.environ.get("DASHPIC_CF_ETC", "/etc/cloudflared")


# ---------------- 공통 ----------------
def sh(cmd, cwd=None, timeout=900, check=False):
    p = subprocess.run(cmd, cwd=cwd, timeout=timeout, capture_output=True, text=True, shell=isinstance(cmd, str))
    if check and p.returncode != 0:
        raise RuntimeError(f"{cmd if isinstance(cmd, str) else ' '.join(cmd)} → {p.returncode}: {(p.stderr or p.stdout).strip()[-400:]}")
    return p


def read_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def now():
    return int(time.time())


class Status:
    """status.json 갱신. 여러 프로세스(정기 실행·터널 로그인)가 쓰므로 매번 읽고-고치고-쓴다."""
    path = f"{CTL}/status.json"

    @classmethod
    def update(cls, **kw):
        lock = open(f"{CTL}/.status.lock", "w")
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            s = read_json(cls.path, {}) or {}
            for k, v in kw.items():
                if isinstance(v, dict) and isinstance(s.get(k), dict):
                    s[k].update(v)
                else:
                    s[k] = v
            s["agentVersion"] = AGENT_VERSION
            write_json(cls.path, s)
            return s
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
            lock.close()

    @classmethod
    def log(cls, msg):
        line = time.strftime("%m-%d %H:%M:%S ") + msg
        print(line, flush=True)
        s = read_json(cls.path, {}) or {}
        cls.update(log=([line] + (s.get("log") or []))[:60])


def config():
    return read_json(f"{CTL}/config.json", {}) or {}


def compose(*args, timeout=1800):
    return sh(["docker", "compose", *args], cwd=SRV, timeout=timeout)


# ---------------- 자동 업데이트 ----------------
def git_info():
    r = sh(["git", "-C", SRC, "log", "-1", "--format=%h%x09%s%x09%cI"])
    h, s, d = (r.stdout.strip().split("\t") + ["", "", ""])[:3]
    return {"commit": h, "commitMsg": s, "commitDate": d}


def update(force=False):
    cfg = config()
    branch = cfg.get("branch") or "main"
    if not force and cfg.get("autoUpdate") is False:
        Status.update(lastCheck=now(), autoUpdate=False)
        return
    Status.update(lastCheck=now(), autoUpdate=cfg.get("autoUpdate", True), branch=branch)
    f = sh(["git", "-C", SRC, "fetch", "-q", "--depth", "1", "origin", branch], timeout=120)
    if f.returncode != 0:
        Status.update(lastResult=f"GitHub 확인 실패: {f.stderr.strip()[-200:]}")
        return
    head = sh(["git", "-C", SRC, "rev-parse", "HEAD"]).stdout.strip()
    new = sh(["git", "-C", SRC, "rev-parse", "FETCH_HEAD"]).stdout.strip()
    if head == new and not force:
        Status.update(lastResult="최신 상태", **git_info())
        return
    changed = sh(["git", "-C", SRC, "diff", "--name-only", head, new]).stdout.split() if head != new else []
    Status.log(f"새 커밋 {new[:7]} — 변경 파일 {len(changed) if changed else '?'}개")
    sh(["git", "-C", SRC, "reset", "-q", "--hard", new], check=True)
    server_changed = force or not changed or any(p.startswith(("server/", "deploy/")) for p in changed)
    if any(p.startswith("deploy/") for p in changed) or force:
        install_units(quiet=True)
    if server_changed:
        Status.update(updating=True)
        Status.log("서버 다시 빌드·적용 중")
        r = compose("up", "-d", "--build", "--remove-orphans")
        ok = r.returncode == 0
        Status.update(updating=False, lastUpdate=now(), lastResult="업데이트 완료" if ok else f"빌드 실패: {(r.stderr or r.stdout)[-300:]}", **git_info())
        Status.log("업데이트 완료" if ok else "업데이트 실패 — 로그 확인")
        sh(["docker", "image", "prune", "-f"], timeout=300)
    else:
        Status.update(lastUpdate=now(), lastResult="앱 쪽 변경만 있음(서버 재빌드 없음)", **git_info())


# ---------------- APK 받기(폰 앱 자동 업데이트용) ----------------
def http_json(url):
    req = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json", "User-Agent": "dashpic-agent"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def download(url, dest):
    req = urllib.request.Request(url, headers={"User-Agent": "dashpic-agent"})
    with urllib.request.urlopen(req, timeout=300) as r, open(dest, "wb") as f:
        shutil.copyfileobj(r, f)


def refresh_apk():
    st = read_json(f"{CTL}/status.json", {}) or {}
    if now() - (st.get("apk") or {}).get("checked", 0) < 600:   # 10분에 한 번(GitHub 비인증 한도 고려)
        return
    try:
        rel = http_json(f"{REPO_API}/releases/latest")
    except Exception as e:
        Status.update(apk={"checked": now(), "error": str(e)[:200]})
        return
    tag = rel.get("tag_name")
    cur = read_json(f"{APP}/version.json", {}) or {}
    if tag and cur.get("tag") == tag:
        Status.update(apk={"checked": now(), "tag": tag, "error": None})
        return
    assets = {a["name"]: a["browser_download_url"] for a in rel.get("assets", [])}
    if "dashpic-debug.apk" not in assets:
        Status.update(apk={"checked": now(), "error": f"{tag}: APK 없음"})
        return
    os.makedirs(APP, exist_ok=True)
    tmp = f"{APP}/.dl.apk"
    download(assets["dashpic-debug.apk"], tmp)
    ver = {}
    if "version.json" in assets:
        download(assets["version.json"], f"{APP}/.dl.json")
        ver = read_json(f"{APP}/.dl.json", {}) or {}
    m = re.match(r"v([\d.]+)-b(\d+)", tag or "")
    h = hashlib.sha256(open(tmp, "rb").read()).hexdigest()
    info = {
        "tag": tag,
        "versionName": ver.get("versionName") or (m.group(1) if m else tag),
        "versionCode": int(ver.get("versionCode") or 0),
        "size": os.path.getsize(tmp), "sha256": h, "publishedAt": rel.get("published_at"),
    }
    os.replace(tmp, f"{APP}/dashpic.apk")
    write_json(f"{APP}/version.json", info)
    Status.update(apk={"checked": now(), "tag": tag, "error": None})
    Status.log(f"앱 {info['versionName']} (빌드 {info['versionCode']}) 받음")


# ---------------- Cloudflare 터널 ----------------
def ensure_cloudflared():
    if shutil.which("cloudflared"):
        return
    Status.log("cloudflared 설치")
    sh("mkdir -p --mode=0755 /usr/share/keyrings && curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg"
       " && echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list"
       " && apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cloudflared", check=True, timeout=600)


def tunnel_active():
    return sh(["systemctl", "is-active", "cloudflared"]).stdout.strip() == "active"


def check_public(hostname, tries=None):
    for _ in range(tries or int(os.environ.get("DASHPIC_PUBLIC_TRIES", "12"))):
        try:
            with urllib.request.urlopen(f"https://{hostname}/healthz", timeout=10) as r:
                if r.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(5)
    return False


def finish_tunnel(hostname, mode):
    ok_svc = tunnel_active()
    ok_pub = check_public(hostname) if ok_svc and hostname else False
    Status.update(tunnel={"state": "connected" if ok_pub else ("running" if ok_svc else "error"), "mode": mode, "hostname": hostname,
                          "url": None, "checked": now(),
                          "error": None if ok_pub else ("cloudflared는 동작 중이나 https://%s 응답 없음 — 공개 호스트 설정 확인" % hostname if ok_svc else "cloudflared 서비스 시작 실패")})
    Status.log(f"터널 {'연결됨' if ok_pub else '확인 필요'}: {hostname}")


def tunnel_token(token, hostname):
    ensure_cloudflared()
    Status.update(tunnel={"state": "connecting", "mode": "token", "hostname": hostname, "error": None, "url": None})
    sh(["cloudflared", "service", "uninstall"], timeout=60)
    r = sh(["cloudflared", "service", "install", token], timeout=120)
    if r.returncode != 0:
        Status.update(tunnel={"state": "error", "error": (r.stderr or r.stdout)[-300:]})
        return
    time.sleep(5)
    finish_tunnel(hostname, "token")


def tunnel_login(hostname):
    """'로그인만 하면 끝': 링크 발급 → 사용자가 Cloudflare에서 도메인 승인 → 터널 생성·DNS 연결·서비스 설치"""
    ensure_cloudflared()
    os.makedirs(CF_HOME, exist_ok=True)
    cert = f"{CF_HOME}/cert.pem"
    if not os.path.exists(cert):
        Status.update(tunnel={"state": "login_wait", "mode": "login", "hostname": hostname, "url": None, "error": None, "since": now()})
        p = subprocess.Popen(["cloudflared", "tunnel", "login"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env={**os.environ, "HOME": "/root"})
        deadline = time.time() + 900
        for line in p.stdout:
            m = re.search(r"https://dash\.cloudflare\.com/argotunnel\S+", line)
            if m:
                Status.update(tunnel={"url": m.group(0)})
                Status.log("Cloudflare 로그인 링크 발급 — 관리 UI에서 눌러 승인하세요")
            if time.time() > deadline:
                p.kill()
                break
        p.wait(timeout=30)
        if not os.path.exists(cert):
            Status.update(tunnel={"state": "error", "url": None, "error": "로그인이 완료되지 않았습니다(15분 초과 또는 취소)"})
            return
    Status.update(tunnel={"state": "connecting", "url": None})
    name = "dashpic"
    tid = None
    lst = sh(["cloudflared", "tunnel", "list", "-o", "json"], timeout=60)
    for t in json.loads(lst.stdout or "[]") or []:
        if t.get("name") == name and not t.get("deleted_at", "").startswith("2"):
            tid = t["id"]
    creds = f"{CF_HOME}/{tid}.json" if tid else None
    if not tid or not os.path.exists(creds):
        if tid:   # 자격 파일이 없는 옛 터널은 지우고 새로 만든다
            sh(["cloudflared", "tunnel", "cleanup", tid], timeout=60)
            sh(["cloudflared", "tunnel", "delete", "-f", tid], timeout=60)
        c = sh(["cloudflared", "tunnel", "create", name], timeout=60)
        m = re.search(r"([0-9a-f]{8}-[0-9a-f-]{27})", c.stdout + c.stderr)
        if not m:
            Status.update(tunnel={"state": "error", "error": "터널 생성 실패: " + (c.stderr or c.stdout)[-300:]})
            return
        tid = m.group(1)
        creds = f"{CF_HOME}/{tid}.json"
    r = sh(["cloudflared", "tunnel", "route", "dns", "-f", tid, hostname], timeout=60)
    if r.returncode != 0:
        Status.update(tunnel={"state": "error", "error": "DNS 연결 실패: " + (r.stderr or r.stdout)[-300:]})
        return
    os.makedirs(CF_ETC, exist_ok=True)
    shutil.copy(creds, f"{CF_ETC}/{tid}.json")
    with open(f"{CF_ETC}/config.yml", "w") as f:
        f.write(f"tunnel: {tid}\ncredentials-file: {CF_ETC}/{tid}.json\ningress:\n"
                f"  - hostname: {hostname}\n    service: http://localhost:8080\n  - service: http_status:404\n")
    sh(["cloudflared", "service", "uninstall"], timeout=60)
    sh(["cloudflared", "service", "install"], timeout=120)
    sh(["systemctl", "restart", "cloudflared"], timeout=60)
    time.sleep(5)
    Status.update(tunnel={"tunnelId": tid})
    finish_tunnel(hostname, "login")


def tunnel_remove():
    sh(["cloudflared", "service", "uninstall"], timeout=60)
    Status.update(tunnel={"state": "none", "mode": None, "url": None, "error": None})
    Status.log("터널 해제")


# ---------------- 관리 요청 ----------------
def process_requests():
    os.makedirs(REQ, exist_ok=True)
    for name in sorted(os.listdir(REQ)):
        if not name.endswith(".json"):
            continue
        path = f"{REQ}/{name}"
        r = read_json(path, {}) or {}
        os.remove(path)
        act, args = r.get("action"), r.get("args") or {}
        Status.log(f"요청 실행: {act}")
        try:
            if act == "update_now":
                update(force=True)
            elif act == "restart":
                compose("restart", timeout=300)
            elif act == "tunnel_token":
                tunnel_token(args["token"], args.get("hostname", ""))
            elif act == "tunnel_login":   # 사용자의 로그인을 기다려야 하므로 백그라운드로
                subprocess.Popen([sys.executable, __file__, "tunnel-login", args.get("hostname", "")], start_new_session=True,
                                 stdout=open(f"{CTL}/tunnel-login.log", "w"), stderr=subprocess.STDOUT)
            elif act == "tunnel_remove":
                tunnel_remove()
        except Exception as e:
            Status.log(f"요청 실패({act}): {e}")


def heartbeat():
    tun = (read_json(f"{CTL}/status.json", {}) or {}).get("tunnel") or {}
    svc = tunnel_active() if shutil.which("cloudflared") else False
    patch = {"lastRun": now(), "cloudflared": svc}
    if tun.get("state") in ("connected", "running") and not svc:
        patch["tunnel"] = {"state": "error", "error": "cloudflared 서비스가 멈춤"}
    Status.update(**patch)


# ---------------- 설치 ----------------
UNITS = {
    "dashpic-agent.service": """[Unit]
Description=DashPic host agent (update, control requests)
After=docker.service network-online.target
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /opt/dashpic/src/deploy/agent.py tick
TimeoutStartSec=40min
""",
    "dashpic-agent.timer": """[Unit]
Description=DashPic agent every 3 minutes
[Timer]
OnBootSec=1min
OnUnitActiveSec=3min
AccuracySec=10s
Persistent=true
[Install]
WantedBy=timers.target
""",
    "dashpic-requests.service": """[Unit]
Description=DashPic control requests
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /opt/dashpic/src/deploy/agent.py requests
TimeoutStartSec=40min
""",
    "dashpic-requests.path": """[Unit]
Description=Watch DashPic control requests
[Path]
PathExistsGlob=/opt/dashpic/data/control/requests/*.json
Unit=dashpic-requests.service
[Install]
WantedBy=multi-user.target
""",
}


def install_units(quiet=False):
    changed = False
    for name, body in UNITS.items():
        p = f"/etc/systemd/system/{name}"
        if (open(p).read() if os.path.exists(p) else "") != body:
            with open(p, "w") as f:
                f.write(body)
            changed = True
    shutil.copy(f"{SRC}/deploy/dashpic", "/usr/local/bin/dashpic")
    os.chmod("/usr/local/bin/dashpic", 0o755)
    os.makedirs(REQ, exist_ok=True)
    if changed:
        sh(["systemctl", "daemon-reload"])
        sh(["systemctl", "enable", "--now", "dashpic-agent.timer", "dashpic-requests.path"])
    if not quiet:
        print("systemd: dashpic-agent.timer(3분), dashpic-requests.path 설치")


def locked(fn):
    lock = open(os.environ.get("DASHPIC_LOCK", "/run/dashpic-agent.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("다른 에이전트 작업이 진행 중")
        return
    try:
        fn()
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)


def main():
    os.makedirs(CTL, exist_ok=True)
    cmd = sys.argv[1] if len(sys.argv) > 1 else "tick"
    if cmd == "tick":
        def run():
            process_requests()
            update()
            try:
                refresh_apk()
            except Exception as e:
                Status.update(apk={"checked": now(), "error": str(e)[:200]})
            heartbeat()
        locked(run)
    elif cmd == "requests":
        locked(process_requests)
        heartbeat()
    elif cmd == "update":
        locked(lambda: update(force=True))
    elif cmd == "install":
        install_units()
    elif cmd == "tunnel-login":
        tunnel_login(sys.argv[2] if len(sys.argv) > 2 else "")
    elif cmd == "apk":
        refresh_apk()
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
