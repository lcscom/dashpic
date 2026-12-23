#!/usr/bin/env python3
"""APK를 이 서버의 고정 키로 다시 서명한다(APK 서명 v2, 안드로이드 7 이상).

왜: GitHub 빌드는 매번 다른 임시 키로 서명돼 폰에서 덮어 설치가 안 된다. 서버가 처음 한 번 만든 키로 늘 다시 서명하면
    어떤 빌드가 와도 서명이 같아 업데이트가 이어진다. 키는 이 서버 밖으로 나가지 않는다.
쓰기: apksign.py <입력.apk> <출력.apk> <키 폴더>   → 마지막 줄에 인증서 sha256
필요: python3 표준 라이브러리 + openssl
"""
import hashlib
import os
import struct
import subprocess
import sys

MAGIC = b"APK Sig Block 42"
V2_ID = 0x7109871A
RSA_PKCS1_SHA256 = 0x0103
CHUNK = 1 << 20


def lp(b):
    return struct.pack("<I", len(b)) + b


def ssl(*args, data=None):
    p = subprocess.run(["openssl", *args], input=data, capture_output=True, timeout=120)
    if p.returncode:
        raise RuntimeError(f"openssl {args[0]} 실패: {p.stderr.decode(errors='replace').strip()[-300:]}")
    return p.stdout


def ensure_key(d):
    """키·인증서가 없으면 만든다(30년). 있으면 절대 바꾸지 않는다 — 바뀌면 폰 업데이트가 끊긴다."""
    key, crt = os.path.join(d, "apk.key"), os.path.join(d, "apk.crt")
    if os.path.exists(key) and os.path.exists(crt):
        return key, crt
    if os.path.exists(key) or os.path.exists(crt):
        raise RuntimeError(f"{d}에 키나 인증서 하나만 있음 — 백업에서 되돌리세요")
    os.makedirs(d, mode=0o700, exist_ok=True)
    os.chmod(d, 0o700)
    old = os.umask(0o077)
    try:
        ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "10950",
            "-subj", "/CN=DashPic", "-keyout", key + ".new", "-out", crt + ".new")
    finally:
        os.umask(old)
    os.replace(key + ".new", key)
    os.replace(crt + ".new", crt)
    return key, crt


def split_apk(apk):
    """→ (서명 블록 앞 내용, 중앙 디렉터리, EOCD). 예전 서명 블록은 버린다"""
    i = apk.rfind(b"PK\x05\x06", max(0, len(apk) - 65557))
    if i < 0:
        raise ValueError("ZIP 끝을 찾을 수 없음")
    cd_size, cd_off, clen = struct.unpack("<IIH", apk[i + 12:i + 22])
    if i + 22 + clen != len(apk) or cd_off + cd_size != i:
        raise ValueError("APK 구조가 예상과 다름")
    end = cd_off
    if apk[cd_off - 16:cd_off] == MAGIC:
        size = struct.unpack("<Q", apk[cd_off - 24:cd_off - 16])[0]
        end = cd_off - size - 8
        if end < 0 or struct.unpack("<Q", apk[end:end + 8])[0] != size:
            raise ValueError("서명 블록이 손상됨")
    return apk[:end], apk[cd_off:i], apk[i:]


def content_digest(parts):
    ds = []
    for p in parts:
        mv = memoryview(p)
        for o in range(0, len(mv), CHUNK):
            c = mv[o:o + CHUNK]
            h = hashlib.sha256(b"\xa5" + struct.pack("<I", len(c)))
            h.update(c)
            ds.append(h.digest())
    return hashlib.sha256(b"\x5a" + struct.pack("<I", len(ds)) + b"".join(ds)).digest()


def sign(src, dst, keydir):
    key, crt = ensure_key(keydir)
    cert = ssl("x509", "-in", crt, "-outform", "DER")
    pub = ssl("pkey", "-in", key, "-pubout", "-outform", "DER")
    with open(src, "rb") as f:
        body, cd, eocd = split_apk(f.read())
    # 다이제스트는 EOCD의 중앙 디렉터리 위치를 '서명 블록이 시작하는 곳'으로 놓고 계산한다
    eocd_d = eocd[:16] + struct.pack("<I", len(body)) + eocd[20:]
    dig = content_digest([body, cd, eocd_d])
    signed = (lp(lp(struct.pack("<I", RSA_PKCS1_SHA256) + lp(dig))) + lp(lp(cert)) + lp(b""))
    sig = ssl("dgst", "-sha256", "-sign", key, data=signed)
    signer = lp(signed) + lp(lp(struct.pack("<I", RSA_PKCS1_SHA256) + lp(sig))) + lp(pub)
    value = lp(lp(signer))
    pairs = struct.pack("<QI", len(value) + 4, V2_ID) + value
    size = len(pairs) + 8 + 16
    block = struct.pack("<Q", size) + pairs + struct.pack("<Q", size) + MAGIC
    eocd_f = eocd[:16] + struct.pack("<I", len(body) + len(block)) + eocd[20:]
    with open(dst, "wb") as f:
        for p in (body, block, cd, eocd_f):
            f.write(p)
        f.flush()
        os.fsync(f.fileno())
    return hashlib.sha256(cert).hexdigest()


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    print(sign(*sys.argv[1:]))
