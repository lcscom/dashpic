#!/usr/bin/env python3
"""대시픽 호스트 에이전트 (VM에서 root, systemd로 실행. 파이썬 표준 라이브러리만 사용)

서버(컨테이너)는 설정·요청을 파일로 남기기만 하고, 실제 실행은 이 에이전트가 한다.
  tick      3분마다(timer): 관리 요청 처리 → GitHub 새 커밋 확인·자동 반영 → 최신 APK 받기 → 상태 기록·자가 복구
  requests  요청 파일이 생기면 즉시(path unit): 관리 요청만 처리
  update    지금 업데이트(dashpic update)
  rollback  마지막으로 검증된 버전으로 되돌리기(dashpic rollback)
  install   systemd 유닛·관리 명령 설치(install.sh가 호출)
  mark-good 지금 정상 동작 중인 버전을 검증된 버전으로 기록(install.sh가 호출)
  tunnel [HOST] [--relogin]  터미널에서: 로그인 링크·QR 표시 → 승인만 하면 터널·DNS·서비스까지(sudo dashpic tunnel)
  tunnel-login HOST   Cloudflare 로그인 링크 발급 → 로그인 완료 시 터널·DNS·서비스 자동 구성(백그라운드)
  apk       최신 APK 지금 확인
  selftest  문법·의존성 확인(새 에이전트를 올리기 전에 검사용)

무인 VM에서 절대 서비스가 내려간 채로 남지 않게:
  - 새 커밋은 먼저 이미지만 빌드한다(실행 중인 서비스는 그대로). 빌드 실패 → 코드만 되돌리고 끝.
  - 새 컨테이너가 /healthz 를 시간 안에 통과하지 못하면 검증된 이미지(dashpic-hub:good)·커밋으로 즉시 롤백.
  - 실패한 커밋은 점점 길게 쉬었다가 다시 시도(네트워크 일시 장애로 인한 빌드 실패 대비).
  - 업데이트 도중 중단(전원·타임아웃)되면 다음 실행에서 감지해 복구.
  - 저장소가 망가지면 새로 받아 교체, GitHub에 못 닿으면 현재 버전으로 계속 운영.
  - 에이전트 자신은 {ROOT}/bin/agent.py 사본으로 실행하고, 새 버전은 검사·배포 성공 후에만 교체한다.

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
import threading
import time
import urllib.error
import urllib.request

ROOT = os.environ.get("DASHPIC_ROOT", "/opt/dashpic")   # 테스트용 재정의
SRC = f"{ROOT}/src"
SRV = f"{SRC}/server"
DATA = f"{ROOT}/data"
CTL = f"{DATA}/control"
REQ = f"{CTL}/requests"
APP = f"{DATA}/app"
BIN = f"{ROOT}/bin"                 # 검증된 에이전트 사본(systemd가 실행)
LOGDIR = f"{ROOT}/log"
APK_KEYS = f"{ROOT}/keys"            # 앱 서명 키(처음 한 번 만들고 바꾸지 않음, 웹·컨테이너에서 보이지 않음)
INFLIGHT = f"{CTL}/.update-inflight.json"
REPO_URL = os.environ.get("DASHPIC_REPO", "https://github.com/lcscom/dashpic.git")
REPO_API = os.environ.get("DASHPIC_REPO_API", "https://api.github.com/repos/lcscom/dashpic")
AGENT_VERSION = "2.1"
CF_HOME = os.environ.get("DASHPIC_CF_HOME", "/root/.cloudflared")
CF_ETC = os.environ.get("DASHPIC_CF_ETC", "/etc/cloudflared")
SYSTEMD_DIR = os.environ.get("DASHPIC_SYSTEMD_DIR", "/etc/systemd/system")
CLI_DIR = os.environ.get("DASHPIC_BIN_DIR", "/usr/local/bin")
HEALTH_URL = os.environ.get("DASHPIC_HEALTH_URL", "http://127.0.0.1:8080/healthz")
HEALTH_TIMEOUT = int(os.environ.get("DASHPIC_HEALTH_TIMEOUT", "150"))   # 새 컨테이너가 응답해야 하는 시간(초)
HEALTH_STABLE = int(os.environ.get("DASHPIC_HEALTH_STABLE", "15"))      # 그 뒤 계속 정상이어야 하는 시간(초)
MIN_FREE_MB = int(os.environ.get("DASHPIC_MIN_FREE_MB", "1500"))        # 빌드 전 최소 여유 공간
IMAGE = "dashpic-hub"
GOOD_REF = "refs/dashpic/good"      # 검증된 커밋을 git이 지우지 않도록 잡아 두는 ref
BACKOFF_BASE, BACKOFF_MAX = 1800, 6 * 3600
LOG_MAX = 512 * 1024
APK_MAX = 300 * 1024 * 1024


# ---------------- 공통 ----------------
class Res:
    """subprocess.CompletedProcess 대용(시간 초과·명령 없음도 예외 대신 실패 결과로)"""
    def __init__(self, returncode, stdout="", stderr=""):
        self.returncode, self.stdout, self.stderr = returncode, stdout or "", stderr or ""

    @property
    def ok(self):
        return self.returncode == 0

    def tail(self, n=300):
        return (self.stderr.strip() or self.stdout.strip())[-n:]


def sh(cmd, cwd=None, timeout=900, check=False, env=None):
    e = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C.UTF-8", **(env or {})}
    try:
        p = subprocess.run(cmd, cwd=cwd, timeout=timeout, capture_output=True, text=True, errors="replace",
                           shell=isinstance(cmd, str), env=e, stdin=subprocess.DEVNULL)
        r = Res(p.returncode, p.stdout, p.stderr)
    except subprocess.TimeoutExpired as ex:
        r = Res(124, "", f"시간 초과({timeout}초): {ex.cmd if isinstance(ex.cmd, str) else ' '.join(ex.cmd)}")
    except (FileNotFoundError, NotADirectoryError, PermissionError) as ex:
        r = Res(127, "", f"실행 불가: {ex}")
    if check and not r.ok:
        raise RuntimeError(f"{cmd if isinstance(cmd, str) else ' '.join(cmd)} → {r.returncode}: {r.tail(400)}")
    return r


def read_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def write_atomic(path, data, mode=0o644):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w" if isinstance(data, str) else "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def write_json(path, obj, mode=0o644):
    write_atomic(path, json.dumps(obj, ensure_ascii=False, indent=1), mode)


def now():
    return int(time.time())


def ensure_dir(path):
    """data 아래 디렉터리는 허브(컨테이너, 비root일 수 있음)가 쓸 수 있도록 data 소유자에 맞춘다."""
    if os.path.isdir(path):
        return
    os.makedirs(path, exist_ok=True)
    try:
        st = os.stat(DATA)
        p = path
        while p.startswith(DATA) and p != DATA:
            os.chown(p, st.st_uid, st.st_gid)
            p = os.path.dirname(p)
    except OSError:
        pass


def file_log(line):
    """에이전트 로그 파일(크기 제한·1개 교체). journald에도 stdout으로 남는다."""
    try:
        os.makedirs(LOGDIR, exist_ok=True)
        f = f"{LOGDIR}/agent.log"
        if os.path.exists(f) and os.path.getsize(f) > LOG_MAX:
            os.replace(f, f + ".1")
        with open(f, "a") as fh:
            fh.write(line + "\n")
    except OSError:
        pass


class Status:
    """status.json 갱신. 여러 프로세스(정기 실행·터널 로그인)가 쓰므로 매번 잠그고 읽고-고치고-쓴다."""
    path = f"{CTL}/status.json"

    @classmethod
    def update(cls, **kw):
        with open(f"{CTL}/.status.lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            s = read_json(cls.path, {}) or {}
            if not isinstance(s, dict):
                s = {}
            for k, v in kw.items():
                if isinstance(v, dict) and isinstance(s.get(k), dict):
                    s[k].update(v)
                else:
                    s[k] = v
            s["agentVersion"] = AGENT_VERSION
            write_json(cls.path, s)
            return s

    @classmethod
    def get(cls):
        s = read_json(cls.path, {}) or {}
        return s if isinstance(s, dict) else {}

    @classmethod
    def log(cls, msg):
        line = time.strftime("%m-%d %H:%M:%S ") + msg
        print(line, flush=True)
        file_log(line)
        cls.update(log=([line] + (cls.get().get("log") or []))[:60])


def config():
    c = read_json(f"{CTL}/config.json", {}) or {}
    return c if isinstance(c, dict) else {}


CARS_COMPOSE_NAME = "cars.compose.yml"


def compose(*args, timeout=600):
    """기본 compose + (있으면) 차 여러 대용 compose(control/cars.compose.yml)"""
    files = ["-f", "docker-compose.yml"]
    extra = f"{CTL}/{CARS_COMPOSE_NAME}"
    if os.path.exists(extra):
        files += ["-f", extra]
    return sh(["docker", "compose", *files, *args], cwd=SRV, timeout=timeout)


def cars_compose(cars, secret):
    """5차 8 차마다 hub-<id>(같은 이미지) + mediamtx-<id>. 데이터는 /opt/dashpic/cars/<id>. 웹은 첫 허브가 /car/<id>/ 로 중계"""
    import re as _re
    out = ["# 대시픽 에이전트가 control/cars.json 으로 만든 파일(직접 고치지 마세요)", "services:"]
    for c in cars:
        cid, n = str(c.get("id", "")), int(c.get("n", 0))
        if not _re.fullmatch(r"[a-z][a-z0-9]{1,15}", cid) or not (1 <= n <= 8):
            continue
        pub = str(c.get("publicUrl") or "")
        if not _re.fullmatch(r"(https?://[\w.:/-]{1,200})?", pub):
            pub = ""
        port = 8189 + n
        out += [
            f"  hub-{cid}:",
            "    image: dashpic-hub:latest",
            "    restart: unless-stopped",
            "    init: true",
            "    stop_grace_period: 20s",
            "    environment:",
            "      DATA_DIR: /data",
            f"      MEDIAMTX_HLS: http://mediamtx-{cid}:8888",
            f"      MEDIAMTX_API: http://mediamtx-{cid}:9997",
            f"      MEDIAMTX_WEBRTC: http://mediamtx-{cid}:8889",
            f"      TUNNEL_HOST: hub-{cid}",
            f"      CAR_ID: {cid}",
            f"      BASE_PATH: /car/{cid}",
            f"      GATEWAY_SECRET: {secret}",
            f"      PUBLIC_URL: '{pub}'",
            f"      WEBRTC_PORT: '{port}'",
            "    volumes:",
            f"      - {ROOT}/cars/{cid}/data:/data",
            f"      - {ROOT}/cars/{cid}/backup:/backup",
            "    healthcheck:",
            '      test: ["CMD", "wget", "-q", "-O", "/dev/null", "-T", "4", "http://127.0.0.1:8080/healthz"]',
            "      interval: 30s",
            "    deploy: { resources: { limits: { memory: 1024M, pids: 1024 } } }",
            "    logging: { driver: json-file, options: { max-size: 10m, max-file: '3' } }",
            f"  mediamtx-{cid}:",
            "    image: bluenviron/mediamtx:1-ffmpeg",
            "    restart: unless-stopped",
            "    init: true",
            "    environment:   # WebRTC 후보 포트가 호스트 포트와 같아야 하므로 컨테이너 안 포트도 바꾼다",
            f"      MTX_WEBRTCLOCALUDPADDRESS: ':{port}'",
            f"      MTX_WEBRTCLOCALTCPADDRESS: ':{port}'",
            f"      MTX_AUTHHTTPADDRESS: http://hub-{cid}:8080/internal/mtx-auth   # RTSP 인증은 그 차의 허브가 판단",
            "    ports:",
            f'      - "{port}:{port}/udp"',
            f'      - "{port}:{port}/tcp"',
            "    volumes:",
            "      - ./mediamtx.yml:/mediamtx.yml:ro",
            "    deploy: { resources: { limits: { memory: 384M, pids: 512 } } }",
            "    logging: { driver: json-file, options: { max-size: 10m, max-file: '3' } }",
        ]
    return "\n".join(out) + "\n" if len(out) > 2 else ""


def cars_apply():
    c = read_json(f"{CTL}/cars.json", {}) or {}
    cars, secret = c.get("cars") or [], str(c.get("secret") or "")
    import re as _re
    if not _re.fullmatch(r"[0-9a-f]{64}", secret):
        Status.log("차 설정의 공유 비밀이 올바르지 않음 — 무시")
        return
    text = cars_compose(cars, secret)
    path = f"{CTL}/{CARS_COMPOSE_NAME}"
    for car in cars:
        cid = str(car.get("id", ""))
        if _re.fullmatch(r"[a-z][a-z0-9]{1,15}", cid):
            ensure_dir(f"{ROOT}/cars/{cid}/data"); ensure_dir(f"{ROOT}/cars/{cid}/backup")
    if text:
        with open(path + ".tmp", "w") as f:
            f.write(text)
        os.chmod(path + ".tmp", 0o600)
        os.replace(path + ".tmp", path)
    elif os.path.exists(path):
        os.remove(path)
    r = compose("up", "-d", "--remove-orphans", timeout=900)
    Status.log(f"차 {len(cars)}대 적용: {'성공' if getattr(r, 'returncode', 1) == 0 else '실패'}")


# ---------------- 헬스체크 ----------------
def health_once(timeout=5):
    """/healthz 200 이고, 본문이 {"ok": false}(DB 이상 등)가 아니면 정상"""
    try:
        with urllib.request.urlopen(HEALTH_URL, timeout=timeout) as r:
            if r.status != 200:
                return False
            body = r.read(65536)
    except Exception:
        return False
    try:
        j = json.loads(body or b"{}")
    except ValueError:
        return True   # 옛 버전 호환: 200이면 정상
    return not (isinstance(j, dict) and j.get("ok") is False)


def services_running():
    """compose에 정의된 서비스가 모두 running 상태인가(mediamtx 설정 오류로 재시작 반복 등 감지)"""
    want = set(compose("config", "--services", timeout=60).stdout.split())
    got = set(compose("ps", "--status", "running", "--services", timeout=60).stdout.split())
    return bool(want) and want <= got, sorted(want - got)


def wait_healthy(timeout=None):
    """새 컨테이너가 /healthz 200 + 모든 서비스 running 을 HEALTH_STABLE초 동안 계속 보여야 정상으로 본다
    (뜨자마자 응답하고 곧 죽는 버전을 걸러낸다)."""
    deadline = time.time() + (timeout or HEALTH_TIMEOUT) + HEALTH_STABLE
    since, checks, missing = None, 0, []
    while time.time() < deadline:
        ok = health_once()
        if ok:
            ok, missing = services_running()
        if ok:
            since = since or time.time()
            checks += 1
            if checks >= 2 and time.time() - since >= HEALTH_STABLE:
                return True, ""
        else:
            since, checks = None, 0
        time.sleep(3 if HEALTH_STABLE else 0.5)
    return False, ("멈춘 서비스: " + ", ".join(missing)) if missing else "/healthz 응답 없음"


# ---------------- git ----------------
def git(*args, timeout=120):
    return sh(["git", "-C", SRC, *args], timeout=timeout)


def git_info():
    r = git("log", "-1", "--format=%h%x09%s%x09%cI")
    h, s, d = (r.stdout.strip().split("\t") + ["", "", ""])[:3]
    return {"commit": h, "commitMsg": s, "commitDate": d}


def rev(ref):
    r = git("rev-parse", "-q", "--verify", f"{ref}^{{commit}}")
    return r.stdout.strip() if r.ok else None


def repo_ok():
    if not os.path.isdir(f"{SRC}/.git"):
        return False
    return rev("HEAD") is not None and git("status", "--porcelain", timeout=60).ok


def checkout(commit):
    """작업 트리를 정확히 commit 상태로(로컬 수정·추적 안 되는 파일 제거, .gitignore 대상은 유지)"""
    r = git("reset", "-q", "--hard", commit)
    if r.ok:
        r = git("clean", "-q", "-fd")
    return r


def reclone(branch):
    """저장소가 망가졌을 때: 새로 받아 둔 뒤 교체(받기 실패 시 기존 것 유지)"""
    url = REPO_URL
    if os.path.isdir(f"{SRC}/.git"):
        u = git("remote", "get-url", "origin", timeout=10)
        if u.ok and u.stdout.strip():
            url = u.stdout.strip()
    new, old = f"{SRC}.new", f"{SRC}.broken"
    shutil.rmtree(new, ignore_errors=True)
    r = sh(["git", "clone", "-q", "--depth", "1", "-b", branch, url, new], timeout=600)
    if not r.ok:
        shutil.rmtree(new, ignore_errors=True)
        return False, r.tail(200)
    shutil.rmtree(old, ignore_errors=True)
    if os.path.exists(SRC):
        os.replace(SRC, old)
    os.replace(new, SRC)
    shutil.rmtree(old, ignore_errors=True)
    return True, ""


def mark_good(commit):
    git("update-ref", GOOD_REF, commit)
    Status.update(goodCommit=commit, badCommit=None, badCount=0, badAt=None, badReason=None)


# ---------------- 이미지 ----------------
def image_exists(ref):
    return sh(["docker", "image", "inspect", ref], timeout=60).ok


def running_hub_image():
    cid = compose("ps", "-q", "hub", timeout=60).stdout.strip().splitlines()
    if not cid:
        return None
    r = sh(["docker", "inspect", "-f", "{{.Image}}", cid[0]], timeout=60)
    return r.stdout.strip() if r.ok and r.stdout.strip() else None


def snapshot_good_image():
    """지금 정상 동작 중인 hub 이미지를 :good 으로 보관(롤백용)"""
    img = running_hub_image()
    if img and health_once():
        return sh(["docker", "tag", img, f"{IMAGE}:good"], timeout=60).ok
    return False


def ensure_rec_dir():
    """서버 녹화 폴더: 없으면 docker가 root 소유로 만들어 MediaMTX(1000)가 못 쓰므로 미리 만든다"""
    d = os.path.join(ROOT, "data", "rec")
    try:
        os.makedirs(d, exist_ok=True)
        os.chown(d, 1000, 1000)
    except OSError:
        pass


def pull_missing_images():
    """빌드하지 않는 이미지(mediamtx)가 없으면 미리 받아 둔다(서비스 교체 전에 실패를 알 수 있게)"""
    for img in compose("config", "--images", timeout=60).stdout.split():
        if img.startswith(f"{IMAGE}:") or img.startswith("dashpic-") or image_exists(img):   # 직접 빌드하는 이미지(hub·vision)는 받지 않음
            continue
        r = sh(["docker", "pull", "-q", img], timeout=900)
        if not r.ok:
            return Res(1, "", f"{img} 받기 실패: {r.tail(200)}")
    return Res(0)


def docker_root():
    r = sh(["docker", "info", "-f", "{{.DockerRootDir}}"], timeout=30)
    d = r.stdout.strip() if r.ok else ""
    return d if d and os.path.isdir(d) else ("/var/lib/docker" if os.path.isdir("/var/lib/docker") else "/")


def free_mb(path):
    try:
        return shutil.disk_usage(path).free // (1024 * 1024)
    except OSError:
        return 1 << 30


def ensure_disk():
    """빌드 전 여유 공간 확인. 부족하면 안 쓰는 이미지·빌드 캐시 정리 후 다시 확인."""
    paths = {docker_root(), ROOT}
    low = lambda: min(free_mb(p) for p in paths)   # noqa: E731
    f = low()
    if f >= MIN_FREE_MB:
        return True, f
    Status.log(f"디스크 여유 {f}MB — 안 쓰는 이미지·빌드 캐시 정리")
    sh(["docker", "image", "prune", "-f"], timeout=600)
    sh(["docker", "builder", "prune", "-f", "--filter", "until=72h"], timeout=600)
    f = low()
    return f >= MIN_FREE_MB, f


def prune():
    sh(["docker", "image", "prune", "-f"], timeout=600)   # 이름 없는(dangling) 이미지만. :good 은 남는다


# ---------------- 자동 업데이트 ----------------
def backoff_left(st):
    n = int(st.get("badCount") or 1)
    wait = min(BACKOFF_BASE * (2 ** (n - 1)), BACKOFF_MAX)
    return max(0, int(st.get("badAt") or 0) + wait - now())


def mark_bad(commit, reason):
    st = Status.get()
    n = (int(st.get("badCount") or 0) + 1) if st.get("badCommit") == commit else 1
    Status.update(badCommit=commit, badCount=n, badAt=now(), badReason=reason[:300])


def good_commit(fallback):
    st = Status.get()
    g = st.get("goodCommit")
    if g and re.fullmatch(r"[0-9a-f]{40}", g) and not rev(g):   # 다시 받은 얕은 저장소엔 없을 수 있다 → 그 커밋만 받기
        git("fetch", "-q", "--depth", "1", "--no-tags", "origin", g, timeout=180)
    for c in (g, rev(GOOD_REF), fallback):
        if c and rev(c):
            return rev(c)
    return None


def changed_files(a, b):
    if not a or not b:
        return None
    r = git("diff", "--name-only", a, b, timeout=60)
    return r.stdout.split() if r.ok else None


def rollback(to, failed=None, recreate_mtx=False, why=""):
    """검증된 커밋·이미지로 되돌리고 서비스가 살아났는지 확인"""
    Status.log(f"롤백 → {to[:7] if to else '?'} ({why})")
    if to:
        checkout(to)
    if image_exists(f"{IMAGE}:good"):
        sh(["docker", "tag", f"{IMAGE}:good", f"{IMAGE}:latest"], timeout=60)
        r = compose("up", "-d", "--no-build", "--force-recreate", "--remove-orphans", timeout=600)
    else:   # 보관 이미지가 없으면(첫 업데이트 등) 되돌린 코드로 다시 빌드(캐시로 빠름)
        r = compose("up", "-d", "--build", "--force-recreate", "--remove-orphans", timeout=1800)
    ok, detail = wait_healthy() if r.ok else (False, r.tail(200))
    Status.update(rollback={"at": now(), "from": failed, "to": to, "ok": ok, "reason": why[:300], "detail": detail[:200]},
                  **git_info())
    Status.log("롤백 완료 — 이전 버전으로 정상 동작" if ok else f"롤백 후에도 비정상: {detail} — 자가 복구 계속")
    return ok


def deploy(new, prev, changed, force=False):
    """새 커밋 적용: 빌드(서비스 유지) → 교체 → 헬스체크 → 실패 시 롤백. 성공 여부 반환"""
    ok_disk, mb = ensure_disk()
    if not ok_disk:
        Status.update(lastResult=f"디스크 부족({mb}MB) — 업데이트 보류, 현재 버전 유지", disk={"freeMB": mb, "checked": now()})
        Status.log(f"디스크 부족({mb}MB)으로 업데이트 보류")
        return False
    good = good_commit(prev)
    recreate_mtx = changed is None or "server/mediamtx.yml" in changed or force
    write_json(INFLIGHT, {"from": prev, "to": new, "good": good, "started": now(), "recreateMtx": recreate_mtx})
    Status.update(updating=True)
    try:
        snapshot_good_image()
        r = checkout(new)
        if r.ok:
            r = pull_missing_images()
        if r.ok:
            Status.log("새 이미지 빌드 중(서비스는 그대로 동작)")
            r = compose("build", timeout=1800)
        if not r.ok:
            why = f"빌드 실패: {r.tail(300)}"
            checkout(good or prev)   # 실행 중인 서비스는 건드리지 않았으므로 코드만 되돌린다
            mark_bad(new, why)
            Status.update(lastUpdate=now(), lastResult=f"{new[:7]} 빌드 실패 → 이전 버전 유지", **git_info())
            Status.log(f"{new[:7]} 빌드 실패 → 이전 버전 유지")
            return False
        Status.log("새 버전으로 교체 중")
        ensure_rec_dir()
        r = compose("up", "-d", "--remove-orphans", timeout=600)
        if r.ok and recreate_mtx:   # 파일 하나만 바인드 마운트하므로 git이 바꾼 설정은 재생성해야 반영된다
            r = compose("up", "-d", "--no-deps", "--force-recreate", "mediamtx", timeout=300)
        ok, detail = wait_healthy() if r.ok else (False, r.tail(200))
        if not ok:
            why = f"새 버전 헬스체크 실패: {detail}"
            mark_bad(new, why)
            rb = rollback(good or prev, failed=new, recreate_mtx=recreate_mtx, why=why)
            Status.update(lastUpdate=now(), lastResult=f"{new[:7]} 헬스체크 실패 → {'롤백 완료' if rb else '롤백 시도(비정상)'}")
            return False
        sh(["docker", "tag", f"{IMAGE}:latest", f"{IMAGE}:good"], timeout=60)
        mark_good(new)
        Status.update(lastUpdate=now(), lastResult="업데이트 완료", **git_info())
        Status.log(f"업데이트 완료 ({new[:7]})")
        if changed is None or force or any(p.startswith("deploy/") for p in changed):
            promote_agent()
            install_units(quiet=True)
        prune()
        return True
    except Exception as e:   # 예상 못한 오류도 서비스를 내려 둔 채 끝내지 않는다
        why = f"업데이트 중 오류: {str(e)[:200]}"
        mark_bad(new, why)
        rollback(good or prev, failed=new, recreate_mtx=True, why=why)
        Status.update(lastUpdate=now(), lastResult=f"{new[:7]} 업데이트 오류 → 롤백")
        return False
    finally:
        try:
            os.remove(INFLIGHT)
        except OSError:
            pass
        Status.update(updating=False)


def recover_inflight():
    """이전 업데이트가 중간에 끊겼다면(전원·타임아웃) 검증된 버전으로 되돌린다"""
    j = read_json(INFLIGHT)
    if not j:
        return
    Status.log(f"이전 업데이트({str(j.get('to'))[:7]})가 중단됨 → 복구")
    if j.get("to"):
        mark_bad(j["to"], "업데이트 도중 중단")
    good = j.get("good") or j.get("from")
    if good and rev(good) and health_once() and rev("HEAD") == rev(good):
        Status.log("서비스·코드가 이미 이전 버전 — 정리만 함")
    else:
        rollback(good, failed=j.get("to"), recreate_mtx=bool(j.get("recreateMtx")), why="업데이트 중단 복구")
    try:
        os.remove(INFLIGHT)
    except OSError:
        pass
    Status.update(updating=False)


def update(force=False):
    cfg = config()
    # 기본은 server-stable: GitHub Actions에서 서버 통합 테스트를 통과한 커밋만 올라오는 브랜치.
    # 아직 없으면(첫 CI 전) main으로. 관리 UI에서 branch를 정했으면 그대로.
    chosen = bool(cfg.get("branch"))
    branch = str(cfg.get("branch") or "server-stable")
    if not re.fullmatch(r"[A-Za-z0-9._/-]{1,100}", branch) or ".." in branch:
        branch = "main"
    recover_inflight()
    if not force and cfg.get("autoUpdate") is False:
        Status.update(lastCheck=now(), autoUpdate=False)
        return
    Status.update(lastCheck=now(), autoUpdate=cfg.get("autoUpdate", True), branch=branch)

    if not repo_ok():
        Status.log("코드 저장소 손상/없음 감지 → 새로 받기")
        ok, err = reclone(branch)
        if not ok and branch == "server-stable":
            branch = "main"
            ok, err = reclone(branch)
        if not ok:
            Status.update(lastResult=f"저장소 복구 실패(GitHub 연결 확인, 현재 컨테이너는 계속 동작): {err}", githubOk=False)
            return
        # 이어서 아래 일반 흐름: 실행 중인 버전(goodCommit)과 다르면 다시 빌드·검증한다

    # 로컬에서 고친 흔적이 있으면 지운다(자동 업데이트는 항상 원격과 같은 상태를 유지)
    if git("status", "--porcelain", "--untracked-files=no", timeout=60).stdout.strip():
        Status.log("코드 폴더의 로컬 수정 사항을 되돌림")
        checkout("HEAD")

    f = git("fetch", "-q", "--depth", "1", "--no-tags", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}",
            timeout=180)
    if not f.ok and branch == "server-stable":
        Status.log("server-stable 브랜치가 아직 없음 → main 사용")
        branch = "main"
        Status.update(branch=branch)
        f = git("fetch", "-q", "--depth", "1", "--no-tags", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}",
                timeout=180)
    if not f.ok:
        st = Status.get()
        Status.update(lastResult=f"GitHub 확인 실패(현재 버전으로 계속 동작): {f.tail(200)}", githubOk=False,
                      fetchFails=int(st.get("fetchFails") or 0) + 1)
        return
    Status.update(githubOk=True, fetchFails=0)
    head, new = rev("HEAD"), rev(f"refs/remotes/origin/{branch}")
    if not new or not git("cat-file", "-e", f"{new}^{{tree}}").ok:
        Status.update(lastResult="받은 커밋 확인 실패 — 다음에 다시 시도")
        return
    st = Status.get()
    if not st.get("goodCommit") and head and health_once():   # 기존 설치(에이전트 1.x)에서 처음 실행: 지금 상태를 기준으로
        mark_good(head)
        snapshot_good_image()
        st = Status.get()
    deployed = st.get("goodCommit")   # 지금 실제로 돌고 있는(검증된) 버전
    if head == new and (not deployed or deployed == head) and not force:
        Status.update(lastResult="최신 상태", **git_info())
        return
    if not force and st.get("badCommit") == new:
        left = backoff_left(st)
        if left > 0:
            if head != (rev(deployed) if deployed else head):
                checkout(deployed)
            Status.update(lastResult=f"{new[:7]}은 실패했던 버전 — 현재 버전 유지({left // 60 + 1}분 뒤 재시도)", **git_info())
            return
    base = rev(deployed) if deployed and rev(deployed) else head
    changed = changed_files(base, new) if base != new else []
    Status.log(f"새 커밋 {new[:7]} — 변경 파일 {len(changed) if changed is not None else '?'}개")
    server_changed = force or changed is None or any(p.startswith(("server/", "deploy/")) for p in changed)
    if base == new and not force:   # 코드는 이미 new인데 검증 기록이 다름(재수신 직후 등) → 다시 검증
        server_changed, changed = True, None
    if not server_changed:
        r = checkout(new)
        if r.ok:
            mark_good(new)
            Status.update(lastUpdate=now(), lastResult="앱 쪽 변경만 있음(서버 재빌드 없음)", **git_info())
        else:
            Status.update(lastResult=f"코드 반영 실패: {r.tail(200)}")
        return
    deploy(new, base, changed, force=force)


def manual_rollback():
    good = good_commit(None)
    if not good:
        print("검증된 버전 기록이 없습니다")
        return
    rollback(good, failed=rev("HEAD"), recreate_mtx=True, why="수동 롤백")


# ---------------- 자가 복구 ----------------
def heartbeat(heal=True):
    st = Status.get()
    tun = st.get("tunnel") or {}
    svc = tunnel_active() if shutil.which("cloudflared") else False
    patch = {"lastRun": now(), "cloudflared": svc}
    if tun.get("state") in ("connected", "running") and not svc:
        patch["tunnel"] = {"state": "error", "error": "cloudflared 서비스가 멈춤"}
    healthy = health_once()
    fails = 0 if healthy else int((st.get("health") or {}).get("fails") or 0) + 1
    patch["health"] = {"ok": healthy, "fails": fails, "checked": now()}
    Status.update(**patch)
    if not heal or healthy or os.path.exists(INFLIGHT):
        return
    # 연속 실패 시: docker 데몬 → 멈춘 컨테이너 올리기 → hub 재시작 순으로
    if fails >= 2:
        if not sh(["docker", "info"], timeout=30).ok:
            Status.log("docker 데몬 응답 없음 → 재시작")
            sh(["systemctl", "restart", "docker"], timeout=180)
        Status.log(f"서버 응답 없음({fails}회 연속) → 자동 복구")
        compose("up", "-d", "--remove-orphans", timeout=900)
        if fails >= 3:
            compose("restart", "hub", timeout=300)
        ok, _ = wait_healthy(90)
        Status.update(health={"ok": ok, "fails": 0 if ok else fails, "checked": now()})
        Status.log("자동 복구 성공" if ok else "자동 복구 실패 — 다음 주기에 다시 시도")


# ---------------- APK 받기(폰 앱 자동 업데이트용) ----------------
def http_json(url):
    req = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json", "User-Agent": "dashpic-agent"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def download(url, dest, max_size=APK_MAX):
    """dest에 받으며 sha256·크기를 계산. 크기 상한 초과 시 중단."""
    req = urllib.request.Request(url, headers={"User-Agent": "dashpic-agent"})
    h, n = hashlib.sha256(), 0
    with urllib.request.urlopen(req, timeout=60) as r, open(dest, "wb") as f:
        while True:
            b = r.read(1 << 16)
            if not b:
                break
            n += len(b)
            if n > max_size:
                raise ValueError("파일이 너무 큼")
            h.update(b)
            f.write(b)
        f.flush()
        os.fsync(f.fileno())
    return n, h.hexdigest()


def refresh_apk(force=False):
    st = Status.get()
    if not force and now() - int((st.get("apk") or {}).get("checked") or 0) < 600:   # 10분에 한 번(GitHub 비인증 한도 고려)
        return
    try:
        rel = http_json(f"{REPO_API}/releases/latest")
    except Exception as e:
        Status.update(apk={"checked": now(), "error": str(e)[:200]})
        return
    tag = rel.get("tag_name")
    cur = read_json(f"{APP}/version.json", {}) or {}
    if tag and cur.get("tag") == tag and cur.get("signer") and os.path.exists(f"{APP}/dashpic.apk"):
        Status.update(apk={"checked": now(), "tag": tag, "error": None})
        return
    assets = {a.get("name"): a for a in rel.get("assets", []) if isinstance(a, dict)}
    a = assets.get("dashpic-debug.apk")
    if not a or not a.get("browser_download_url"):
        Status.update(apk={"checked": now(), "error": f"{tag}: APK 없음"})
        return
    want_size = a.get("size")
    digest = str(a.get("digest") or "")
    want_sha = digest.split(":", 1)[1].lower() if digest.startswith("sha256:") else None
    ensure_dir(APP)
    tmp, tmpj, tmps = f"{APP}/.dl.apk", f"{APP}/.dl.json", f"{APP}/.signed.apk"
    try:
        signer = cur.get("signer")
        if want_sha and signer and cur.get("srcSha256") == want_sha and os.path.exists(f"{APP}/dashpic.apk"):
            size, h = os.path.getsize(f"{APP}/dashpic.apk"), cur.get("sha256")   # 같은 파일(태그만 바뀜)
            src_sha = want_sha
        else:
            size, h = download(a["browser_download_url"], tmp)
            if want_size and size != int(want_size):
                raise ValueError(f"크기 불일치({size} ≠ {want_size})")
            if want_sha and h != want_sha:
                raise ValueError("sha256 불일치")
            with open(tmp, "rb") as f:
                if f.read(4) != b"PK\x03\x04":
                    raise ValueError("APK 형식 아님")
            # GitHub 빌드는 서명 키가 매번 다를 수 있다 → 이 서버의 고정 키로 다시 서명해야 폰에서 덮어 설치된다
            src_sha = h
            r = sh([sys.executable, f"{SRC}/deploy/apksign.py", tmp, tmps, APK_KEYS], timeout=300)
            signer = (r.stdout.strip().splitlines() or [""])[-1]
            if not r.ok or not re.fullmatch(r"[0-9a-f]{64}", signer):
                raise ValueError(f"앱 서명 실패: {r.tail(150)}")
            os.replace(tmps, tmp)
            size = os.path.getsize(tmp)
            hh = hashlib.sha256()
            with open(tmp, "rb") as f:
                for b in iter(lambda: f.read(1 << 20), b""):
                    hh.update(b)
            h = hh.hexdigest()
        ver = {}
        va = assets.get("version.json")
        if va and va.get("browser_download_url"):
            try:
                download(va["browser_download_url"], tmpj, max_size=64 * 1024)
                ver = read_json(tmpj, {}) or {}
            except Exception:
                ver = {}
        m = re.match(r"v([\d.]+)-b(\d+)", tag or "")
        try:
            code = int(ver.get("versionCode") or 0)
        except (TypeError, ValueError):
            code = 0
        info = {
            "tag": tag,
            "versionName": str(ver.get("versionName") or (m.group(1) if m else tag)),
            "versionCode": code,
            "size": size, "sha256": h, "srcSha256": src_sha, "signer": signer, "publishedAt": rel.get("published_at"),
        }
        if os.path.exists(tmp):
            os.chmod(tmp, 0o644)
            os.replace(tmp, f"{APP}/dashpic.apk")
        write_json(f"{APP}/version.json", info)
    except Exception as e:
        Status.update(apk={"checked": now(), "error": f"{tag}: {str(e)[:180]}"})
        Status.log(f"앱 받기 실패({tag}): {str(e)[:120]} — 기존 APK 유지")
        return
    finally:
        for p in (tmp, tmpj, tmps):
            try:
                os.remove(p)
            except OSError:
                pass
    Status.update(apk={"checked": now(), "tag": tag, "error": None})
    Status.log(f"앱 {info['versionName']} (빌드 {info['versionCode']}) 받음")


# ---------------- Cloudflare 터널 ----------------
HOST_RE = re.compile(r"(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}")
TOKEN_RE = re.compile(r"[A-Za-z0-9_\-=+/.]{20,4096}")
TTY = {"on": False}   # sudo dashpic tunnel: 터미널에 링크·QR·진행을 바로 보여 준다


def say(msg):
    if TTY["on"]:
        print(msg, flush=True)


def ensure_cloudflared():
    if shutil.which("cloudflared"):
        return
    Status.log("cloudflared 설치")
    sh("install -d -m 0755 /usr/share/keyrings && curl -fsSL --max-time 60 https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg"
       " && echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list"
       " && apt-get -o DPkg::Lock::Timeout=300 update -qq && DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -qq cloudflared",
       check=True, timeout=900)


def tunnel_active():
    return sh(["systemctl", "is-active", "cloudflared"], timeout=30).stdout.strip() == "active"


def check_public(hostname, tries=None):
    for _ in range(tries or int(os.environ.get("DASHPIC_PUBLIC_TRIES", "12"))):
        try:
            # 파이썬 기본 이름은 Cloudflare가 403으로 막는 일이 많다 → 일반 이름으로. 4xx라도 응답이 왔으면 주소는 살아 있는 것
            q = urllib.request.Request(f"https://{hostname}/healthz", headers={"User-Agent": "Mozilla/5.0 (dashpic-agent)"})
            with urllib.request.urlopen(q, timeout=10) as r:
                if r.status == 200:
                    return True
        except urllib.error.HTTPError as e:
            if e.code < 500 and e.code != 404:
                return True
        except Exception:
            pass
        if tries != 1:
            time.sleep(5)
    return False


def recheck_tunnel():
    """터널 상태를 15분마다 다시 확인(예전엔 연결 직후 한 번만 봐서, 나중에 붙어도 '응답 없음'이 남아 있었음)"""
    t = Status.get().get("tunnel") or {}
    host = t.get("hostname")
    if not host or t.get("state") not in ("connected", "running", "error") or now() - int(t.get("checked") or 0) < 900:
        return
    svc = tunnel_active()
    ok = svc and check_public(host, tries=1)
    state = "connected" if ok else "running" if svc else "error"
    if state != t.get("state"):
        Status.log(f"터널 상태 {t.get('state')} → {state}: {host}")
    Status.update(tunnel={**t, "state": state, "checked": now(),
                          "error": None if ok else (f"cloudflared는 동작 중이나 https://{host} 응답 없음" if svc else "cloudflared 서비스가 꺼져 있음")})


def finish_tunnel(hostname, mode):
    ok_svc = tunnel_active()
    ok_pub = check_public(hostname) if ok_svc and hostname else False
    Status.update(tunnel={"state": "connected" if ok_pub else ("running" if ok_svc else "error"), "mode": mode, "hostname": hostname,
                          "url": None, "checked": now(),
                          "error": None if ok_pub else ("cloudflared는 동작 중이나 https://%s 응답 없음 — 공개 호스트 설정 확인" % hostname if ok_svc else "cloudflared 서비스 시작 실패")})
    Status.log(f"터널 {'연결됨' if ok_pub else '확인 필요'}: {hostname}")


def tunnel_token(token, hostname):
    token = str(token or "").strip()
    if not TOKEN_RE.fullmatch(token):
        Status.update(tunnel={"state": "error", "error": "터널 토큰 형식이 올바르지 않습니다"})
        return
    if hostname and not HOST_RE.fullmatch(hostname):
        Status.update(tunnel={"state": "error", "error": f"호스트 이름 형식 오류: {hostname[:80]}"})
        return
    ensure_cloudflared()
    Status.update(tunnel={"state": "connecting", "mode": "token", "hostname": hostname, "error": None, "url": None})
    sh(["cloudflared", "service", "uninstall"], timeout=60)
    r = sh(["cloudflared", "service", "install", token], timeout=120)
    if not r.ok:
        Status.update(tunnel={"state": "error", "error": r.tail(300).replace(token, "***")})
        return
    time.sleep(5)
    finish_tunnel(hostname, "token")


def tunnel_login(hostname):
    """'로그인만 하면 끝': 링크 발급 → 사용자가 Cloudflare에서 도메인 승인 → 터널 생성·DNS 연결·서비스 설치"""
    lock = open(f"{CTL}/.tunnel-login.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        Status.log("Cloudflare 로그인이 이미 진행 중")
        return
    try:
        _tunnel_login(hostname)
    except Exception as e:   # 백그라운드 실행이므로 어떤 오류든 상태에 남긴다('connecting'에 멈추지 않게)
        Status.update(tunnel={"state": "error", "url": None, "error": f"터널 구성 오류: {str(e)[:250]}"})
        Status.log(f"터널 구성 오류: {str(e)[:120]}")
    finally:
        lock.close()


def _tunnel_login(hostname):
    if not HOST_RE.fullmatch(hostname or ""):
        Status.update(tunnel={"state": "error", "mode": "login", "url": None, "error": f"호스트 이름 형식 오류: {(hostname or '')[:80]}"})
        return
    ensure_cloudflared()
    os.makedirs(CF_HOME, exist_ok=True)
    cert = f"{CF_HOME}/cert.pem"
    if not os.path.exists(cert):
        Status.update(tunnel={"state": "login_wait", "mode": "login", "hostname": hostname, "url": None, "error": None, "since": now()})
        p = subprocess.Popen(["cloudflared", "tunnel", "login"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                             stdin=subprocess.DEVNULL, env={**os.environ, "HOME": os.path.dirname(CF_HOME.rstrip("/")) or "/root"})
        killer = threading.Timer(900, p.kill)   # 출력 없이 멈춰도 15분 뒤 반드시 끝낸다
        killer.start()
        try:
            for line in p.stdout:
                m = re.search(r"https://dash\.cloudflare\.com/argotunnel\S+", line)
                if m:
                    Status.update(tunnel={"url": m.group(0)})
                    Status.log("Cloudflare 로그인 링크 발급 — 관리 UI에서 눌러 승인하세요")
                    if TTY["on"]:
                        print("\n아래 링크를 PC나 폰 브라우저로 열어 Cloudflare에 로그인하고, 도메인 목록에서 " + hostname.split(".", hostname.count(".") - 1)[-1] + " 을 눌러 승인하세요(15분 안):\n\n  " + m.group(0) + "\n", flush=True)
                        if shutil.which("qrencode"):
                            subprocess.run(["qrencode", "-t", "ANSIUTF8", "-m", "1", m.group(0)])
                        print("승인을 기다리는 중…", flush=True)
            p.wait(timeout=30)
        except subprocess.TimeoutExpired:
            p.kill()
        finally:
            killer.cancel()
        if not os.path.exists(cert):
            Status.update(tunnel={"state": "error", "url": None, "error": "로그인이 완료되지 않았습니다(15분 초과 또는 취소)"})
            return
    Status.update(tunnel={"state": "connecting", "url": None})
    say("✔ 로그인 확인 — 터널 만들기")
    name = "dashpic"
    tid = None
    lst = sh(["cloudflared", "tunnel", "list", "-o", "json"], timeout=60)
    try:
        tunnels = json.loads(lst.stdout or "[]") or []
    except ValueError:
        tunnels = []
    for t in tunnels:
        if isinstance(t, dict) and t.get("name") == name and not str(t.get("deleted_at") or "").startswith("2"):
            tid = t.get("id")
    creds = f"{CF_HOME}/{tid}.json" if tid else None
    if not tid or not os.path.exists(creds):
        if tid:   # 자격 파일이 없는 옛 터널은 지우고 새로 만든다
            sh(["cloudflared", "tunnel", "cleanup", tid], timeout=60)
            sh(["cloudflared", "tunnel", "delete", "-f", tid], timeout=60)
        c = sh(["cloudflared", "tunnel", "create", name], timeout=60)
        m = re.search(r"([0-9a-f]{8}-[0-9a-f-]{27})", c.stdout + c.stderr)
        if not m:
            Status.update(tunnel={"state": "error", "error": "터널 생성 실패: " + c.tail(300)})
            return
        tid = m.group(1)
        creds = f"{CF_HOME}/{tid}.json"
    say(f"✔ 터널 {tid[:8]}… — DNS {hostname} 연결")
    r = sh(["cloudflared", "tunnel", "route", "dns", "-f", tid, hostname], timeout=60)
    if not r.ok:
        Status.update(tunnel={"state": "error", "error": "DNS 연결 실패: " + r.tail(300)})
        say("✘ DNS 연결 실패:\n" + r.tail(600) + "\n  → Cloudflare DNS에서 " + hostname + " 레코드를 지우고 다시 실행하세요")
        return
    # 로그인 때 다른 도메인을 승인하면 cloudflared가 그 도메인을 뒤에 붙여 엉뚱한 이름을 만든다(dashpic.withpic.app.다른도메인)
    added = re.search(r"Added CNAME (\S+)", r.stdout + r.stderr)
    if added and added.group(1).rstrip(".").lower() != hostname.lower():
        wrong = added.group(1)
        try:
            os.remove(cert)
        except OSError:
            pass
        Status.update(tunnel={"state": "error", "error": f"다른 도메인으로 승인됨({wrong}) — 다시 로그인해 올바른 도메인을 고르세요"})
        say(f"✘ 로그인 때 다른 도메인을 승인해서 {wrong} 이 만들어졌습니다.\n  Cloudflare DNS에서 그 레코드를 지우고, 이 명령을 다시 실행해 올바른 도메인을 고르세요(인증서는 지웠습니다).")
        return
    os.makedirs(CF_ETC, exist_ok=True)
    shutil.copy(creds, f"{CF_ETC}/{tid}.json")
    os.chmod(f"{CF_ETC}/{tid}.json", 0o600)
    write_atomic(f"{CF_ETC}/config.yml",
                 f"tunnel: {tid}\ncredentials-file: {CF_ETC}/{tid}.json\ningress:\n"
                 f"  - hostname: {hostname}\n    service: http://localhost:8080\n  - service: http_status:404\n")
    say("✔ 서비스 설치·시작")
    sh(["cloudflared", "service", "uninstall"], timeout=60)
    sh(["cloudflared", "service", "install"], timeout=120)
    sh(["systemctl", "restart", "cloudflared"], timeout=60)
    time.sleep(5)
    Status.update(tunnel={"tunnelId": tid})
    say(f"… https://{hostname} 응답 확인(최대 1분)")
    finish_tunnel(hostname, "login")


def tunnel_cli(args):
    """sudo dashpic tunnel [호스트] [--relogin] — 링크 로그인만 하면 나머지는 전부 자동, 진행을 터미널에 보여 준다"""
    TTY["on"] = True
    relogin = "--relogin" in args
    host = next((a for a in args if not a.startswith("-")), "") or (config().get("hostname") or "") or "dashpic.withpic.app"
    if not HOST_RE.fullmatch(host):
        print(f"✘ 호스트 이름 형식 오류: {host}"); sys.exit(1)
    print(f"Cloudflare 터널 연결: https://{host}  →  이 VM의 http://localhost:8080")
    if not health_once():
        print("! 대시픽 서버(localhost:8080)가 아직 응답하지 않습니다 — 터널은 만들고, 서버가 뜨면 바로 연결됩니다")
    if relogin:
        for f in (f"{CF_HOME}/cert.pem",):
            try:
                os.remove(f); print("· 예전 Cloudflare 로그인 인증서를 지웠습니다")
            except OSError:
                pass
    elif os.path.exists(f"{CF_HOME}/cert.pem"):
        print("· 이미 로그인된 인증서가 있어 로그인은 건너뜁니다(다른 도메인이면 --relogin)")
    tunnel_login(host)
    t = Status.get().get("tunnel") or {}
    if t.get("state") == "connected":
        print(f"\n✔ 연결 완료: https://{host}\n  폰(LTE)에서 열어 로그인 화면이 나오면 끝입니다. 관리 → 외부 접속에도 '연결됨'으로 보입니다.")
        sys.exit(0)
    print(f"\n✘ 아직 연결 안 됨: {t.get('error') or t.get('state')}")
    print("  확인: dashpic logs cloudflared · journalctl -u cloudflared -n 30 --no-pager")
    sys.exit(1)


def tunnel_remove():
    sh(["cloudflared", "service", "uninstall"], timeout=60)
    Status.update(tunnel={"state": "none", "mode": None, "url": None, "error": None})
    Status.log("터널 해제")


# ---------------- 관리 요청 ----------------
REQ_MAX_AGE = 24 * 3600


def restart_service():
    r = compose("restart", timeout=300)
    ok, detail = wait_healthy(120) if r.ok else (False, r.tail(200))
    if not ok:   # restart로 안 되면 컨테이너를 다시 만든다
        compose("up", "-d", "--force-recreate", "--remove-orphans", timeout=600)
        ok, detail = wait_healthy(120)
    Status.log("재시작 완료" if ok else f"재시작 후 비정상: {detail}")


def process_requests():
    ensure_dir(REQ)
    for name in sorted(os.listdir(REQ)):
        if not name.endswith(".json"):
            continue
        path = f"{REQ}/{name}"
        r = read_json(path, {}) or {}
        try:
            os.remove(path)   # 먼저 지운다: 실패해도 같은 요청을 무한 반복하지 않게
        except FileNotFoundError:
            continue
        if not isinstance(r, dict):
            r = {}
        act, args = r.get("action"), r.get("args") or {}
        if not isinstance(args, dict):
            args = {}
        if isinstance(r.get("ts"), (int, float)) and now() - r["ts"] > REQ_MAX_AGE:
            Status.log(f"오래된 요청 무시: {act}")
            continue
        Status.log(f"요청 실행: {act}")
        try:
            if act == "update_now":
                update(force=True)
            elif act == "restart":
                restart_service()
            elif act == "tunnel_token":
                tunnel_token(args.get("token"), str(args.get("hostname") or ""))
            elif act == "tunnel_login":   # 사용자의 로그인을 기다려야 하므로 백그라운드로
                # 이 에이전트는 systemd oneshot이라 끝나는 순간 systemd가 같은 cgroup의 자식까지 모두 죽인다
                # (start_new_session으로는 못 벗어남) → 별도 임시 유닛(systemd-run)으로 띄워 로그인 대기를 살린다
                agent = os.path.abspath(__file__)
                host = str(args.get("hostname") or "")
                cmd = [sys.executable, agent, "tunnel-login", host]
                if shutil.which("systemd-run"):
                    r = sh(["systemd-run", f"--unit=dashpic-tunnel-login-{int(time.time())}", "--collect", "--quiet",
                            f"--property=StandardOutput=append:{CTL}/tunnel-login.log", f"--property=StandardError=append:{CTL}/tunnel-login.log", *cmd], timeout=30)
                    if not r.ok:
                        Status.update(tunnel={"state": "error", "error": "로그인 작업 시작 실패: " + r.tail(200)})
                else:
                    with open(f"{CTL}/tunnel-login.log", "w") as out:
                        subprocess.Popen(cmd, start_new_session=True, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
            elif act in ("tunnel_remove", "remove"):
                tunnel_remove()
            elif act == "cars_apply":
                cars_apply()
            else:
                Status.log(f"알 수 없는 요청 무시: {act}")
        except Exception as e:
            Status.log(f"요청 실패({act}): {str(e)[:200]}")


# ---------------- 설치·자기 갱신 ----------------
PY = "/usr/bin/python3" if os.path.exists("/usr/bin/python3") else sys.executable


def units():
    agent = f"{BIN}/agent.py"
    return {
        "dashpic-agent.service": f"""[Unit]
Description=DashPic host agent (update, control requests)
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart={PY} {agent} tick
TimeoutStartSec=60min
Nice=5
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
        # 정기 실행이 빌드 중이면 잠금을 기다린다. 요청 파일이 남은 채 바로 끝나면 path unit이 연달아 다시 실행되어
        # systemd 시작 제한에 걸려 멈추므로 StartLimitIntervalSec=0 으로 제한을 끈다.
        "dashpic-requests.service": f"""[Unit]
Description=DashPic control requests
StartLimitIntervalSec=0
[Service]
Type=oneshot
ExecStart={PY} {agent} requests
TimeoutStartSec=70min
""",
        "dashpic-requests.path": f"""[Unit]
Description=Watch DashPic control requests
[Path]
PathExistsGlob={REQ}/*.json
Unit=dashpic-requests.service
[Install]
WantedBy=multi-user.target
""",
    }


def selftest_file(path):
    return sh([PY, "-B", path, "selftest"], timeout=60)   # 문법 오류·import 실패면 0이 아님


def promote_agent(src=None):
    """저장소의 에이전트를 검사한 뒤 실행용 사본(BIN)으로 교체. 망가진 커밋이 에이전트를 죽이지 못하게."""
    src = src or f"{SRC}/deploy/agent.py"
    if not os.path.exists(src):
        return False
    os.makedirs(BIN, exist_ok=True)
    dst = f"{BIN}/agent.py"
    if os.path.exists(dst) and open(dst, "rb").read() == open(src, "rb").read():
        return True
    tmp = f"{BIN}/.agent.py.new"
    shutil.copyfile(src, tmp)
    r = selftest_file(tmp)
    if not r.ok:
        os.remove(tmp)
        Status.log(f"새 에이전트 검사 실패 — 기존 에이전트 유지: {r.tail(150)}")
        return False
    if os.path.exists(dst):
        shutil.copyfile(dst, f"{BIN}/agent.py.prev")
    os.chmod(tmp, 0o755)
    os.replace(tmp, dst)
    Status.log("에이전트 갱신")
    return True


def install_cli():
    src = f"{SRC}/deploy/dashpic"
    if not os.path.exists(src):
        return
    dst = f"{CLI_DIR}/dashpic"
    if os.path.exists(dst) and open(dst, "rb").read() == open(src, "rb").read():
        return
    if not sh(["bash", "-n", src], timeout=30).ok:
        Status.log("관리 명령(dashpic) 문법 오류 — 기존 것 유지")
        return
    os.makedirs(CLI_DIR, exist_ok=True)
    tmp = f"{CLI_DIR}/.dashpic.new"
    shutil.copyfile(src, tmp)
    os.chmod(tmp, 0o755)
    os.replace(tmp, dst)


def install_units(quiet=False):
    if not os.path.exists(f"{BIN}/agent.py"):
        promote_agent(os.path.abspath(__file__) if not os.path.exists(f"{SRC}/deploy/agent.py") else None)
    changed = False
    os.makedirs(SYSTEMD_DIR, exist_ok=True)
    for name, body in units().items():
        p = f"{SYSTEMD_DIR}/{name}"
        if (open(p).read() if os.path.exists(p) else "") != body:
            write_atomic(p, body)
            changed = True
    install_cli()
    ensure_dir(REQ)
    os.makedirs(LOGDIR, exist_ok=True)
    if changed:
        sh(["systemctl", "daemon-reload"], timeout=60)
        sh(["systemctl", "enable", "--now", "dashpic-agent.timer", "dashpic-requests.path"], timeout=60)
        # path unit이 이전에 시작 제한으로 멈췄을 수 있으므로 되살린다
        sh(["systemctl", "reset-failed", "dashpic-requests.service", "dashpic-requests.path"], timeout=30)
        sh(["systemctl", "restart", "dashpic-requests.path"], timeout=30)
    if not quiet:
        print("systemd: dashpic-agent.timer(3분), dashpic-requests.path 설치")


def locked(fn, wait=0):
    """에이전트 작업 하나만 동시에. wait>0이면 그 시간(초)까지 잠금을 기다린다."""
    lock = open(os.environ.get("DASHPIC_LOCK", "/run/dashpic-agent.lock"), "w")
    deadline = time.time() + wait
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.time() >= deadline:
                print("다른 에이전트 작업이 진행 중")
                lock.close()
                return False
            time.sleep(2)
    try:
        fn()
        return True
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "tick"
    if cmd == "selftest":   # 부작용 없이 문법·모듈만 확인
        print(f"dashpic-agent {AGENT_VERSION} ok")
        return
    os.makedirs(CTL, exist_ok=True)
    if cmd == "tick":
        def run():
            # 이전 버전 에이전트가 설치한 유닛(코드 폴더 직접 실행)이면 검증된 사본 방식으로 옮긴다
            if os.path.abspath(__file__) != os.path.abspath(f"{BIN}/agent.py") or any(
                    (open(f"{SYSTEMD_DIR}/{n}").read() if os.path.exists(f"{SYSTEMD_DIR}/{n}") else "") != b
                    for n, b in units().items()):
                install_units(quiet=True)
            for step in (process_requests, update, refresh_apk, recheck_tunnel):
                try:
                    step()
                except Exception as e:   # 한 단계 실패가 다른 단계(특히 자가 복구)를 막지 않게
                    Status.log(f"{step.__name__} 오류: {str(e)[:200]}")
            heartbeat()
        locked(run)
    elif cmd == "requests":
        locked(process_requests, wait=3600)
        heartbeat(heal=False)
    elif cmd == "update":
        locked(lambda: update(force=True), wait=3600)
    elif cmd == "rollback":
        locked(manual_rollback, wait=3600)
    elif cmd == "install":
        promote_agent()
        install_units()
    elif cmd == "mark-good":   # install.sh: 방금 직접 띄워 정상 확인된 상태를 검증된 버전으로 기록
        def mg():
            head = rev("HEAD")
            if head and health_once():
                mark_good(head)
                snapshot_good_image()
                Status.update(**git_info())
                print(f"검증된 버전 기록: {head[:7]}")
        locked(mg, wait=600)
    elif cmd == "tunnel-login":
        tunnel_login(sys.argv[2] if len(sys.argv) > 2 else "")
    elif cmd == "tunnel":
        tunnel_cli(sys.argv[2:])
    elif cmd == "apk":
        refresh_apk(force=True)
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
