#!/usr/bin/env python3
"""Подготовка одного поколения OpenPGP, без активации и доступа к BillOK.

Вызывается только доверенным локальным механизмом ротации. Родительский
каталог должен быть выделенным защищённым хранилищем вызывающего процесса.
Этот модуль не устанавливает службы и не публикует действующее поколение.
"""
import contextlib
import dataclasses
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import time

LIFETIME_SECONDS = 907200
FINGERPRINT = re.compile(r"[0-9A-F]{40}")
MAX_OUTPUT = 128 * 1024
GPG = "/usr/bin/gpg"
GPGCONF = "/usr/bin/gpgconf"


class GenerationError(Exception):
    """Безопасная ошибка, не содержащая вывод GnuPG или ключевой материал."""


def require(condition):
    if not condition:
        raise GenerationError("BILLOK_KEY_GENERATION_REJECTED")


def _run(home, executable, args, data=None):
    env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": str(home)}
    if os.environ.get("BILLOK_CRYPTO_PROTECTED") == "1":
        from upstream_key_storage import GUARD, verify_nodump
        verify_nodump()
        env.update(BILLOK_CRYPTO_PROTECTED="1", LD_PRELOAD=str(GUARD))
    try:
        result = subprocess.run(
            [executable, *args], input=data, stdin=None if data is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=home,
            env=env,
            timeout=30, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise GenerationError("BILLOK_KEY_PROCESS_FAILED") from None
    require(result.returncode == 0 and len(result.stdout) <= MAX_OUTPUT)
    return result.stdout


def _gpg(home, *args, data=None):
    # The keys are freshly generated for unattended service use; no
    # passphrase is supplied by the caller or stored in config/logs.
    return _run(home, GPG, [
        "--no-options", "--homedir", str(home), "--batch", "--no-tty",
        "--no-auto-key-retrieve", "--no-auto-key-import",
        "--pinentry-mode", "loopback", "--passphrase", "",
        *args,
    ], data)


def _kill(home):
    _run(home, GPGCONF, ["--homedir", str(home), "--kill", "all"])


def _erase_home(home):
    # Never follow a caller-supplied path/symlink. Homes are created by
    # this invocation, in a private staging directory.
    if home.exists():
        try:
            _kill(home)
        finally:
            shutil.rmtree(home)


def _records(home, secret=False):
    data = _gpg(home, "--with-colons", "--with-fingerprint",
                "--with-subkey-fingerprint", "--list-secret-keys" if secret else "--list-keys")
    records = []
    pending = None
    for line in data.decode("ascii", errors="replace").splitlines():
        fields = line.split(":")
        if fields[0] in ("pub", "sub", "sec", "ssb"):
            require(pending is None and len(fields) >= 17)
            pending = fields
        elif fields[0] == "fpr":
            require(pending is not None and len(fields) > 9 and FINGERPRINT.fullmatch(fields[9]))
            records.append((pending, fields[9]))
            pending = None
    require(pending is None)
    return records


def _identity(home):
    records = _records(home)
    require(len(records) == 3)
    # GnuPG can change the order of complete subkey groups on import.
    found = {}
    for fields, fingerprint in records:
        typ, algo, caps, curve = fields[0], fields[3], fields[11], fields[16]
        if typ == "pub" and algo == "22" and curve == "ed25519" and set(caps.lower()).issuperset("c") and "s" not in caps:
            # Uppercase capability letters describe the entire certificate.
            require("c" in caps and not any(c in caps for c in "esa"))
            role = "primary"
        elif typ == "sub" and algo == "22" and curve == "ed25519" and caps == "s":
            role = "sign"
        elif typ == "sub" and algo == "18" and curve == "cv25519" and caps == "e":
            role = "decrypt"
        else:
            raise GenerationError("BILLOK_KEY_PROFILE_REJECTED")
        require(role not in found and fields[1] not in ("r", "e", "d", "i"))
        require(fields[5].isdigit() and fields[6].isdigit())
        created, expires = int(fields[5]), int(fields[6])
        require(0 < expires - created <= LIFETIME_SECONDS and created <= int(time.time()) < expires)
        found[role] = (fingerprint, expires)
    require(set(found) == {"primary", "sign", "decrypt"})
    require(len({v[0] for v in found.values()}) == 3)
    return found


def _only_secret(home, fingerprint):
    records = _records(home, secret=True)
    require(records and records[0][0][0] == "sec" and records[0][0][14] == "#")
    available = []
    for fields, fpr in records:
        require(fields[14] in ("+", "#"))
        if fields[14] == "+":
            require(fields[0] == "ssb")
            available.append(fpr)
    require(available == [fingerprint])


@dataclasses.dataclass(frozen=True)
class StagedGeneration:
    sign_home: Path
    decrypt_home: Path
    primary_fingerprint: str
    signing_fingerprint: str
    encryption_fingerprint: str
    expires_at: int
    public_armor: bytes


def _check_operations(sign, decrypt, primary, signing, encryption):
    # Verify after agent restart, with no supplied password or cached
    # unlock state. Challenge is random, never user data.
    _kill(sign)
    _kill(decrypt)
    _only_secret(sign, signing)
    _only_secret(decrypt, encryption)
    challenge = os.urandom(32)
    proof = _gpg(sign, "--digest-algo", "SHA256", "--local-user", signing + "!",
                 "--output", "-", "--sign", data=challenge)
    require(_gpg(decrypt, "--decrypt", data=proof) == challenge)
    encrypted = _gpg(sign, "--trust-model", "always", "--cipher-algo", "AES256",
                     "--recipient", encryption + "!", "--output", "-", "--encrypt", data=challenge)
    require(_gpg(decrypt, "--decrypt", data=encrypted) == challenge)
    _kill(sign)
    _kill(decrypt)


@contextlib.contextmanager
def prepare_generation(parent):
    """Yield a verified *inactive* generation, then discard unclaimed homes.

    The caller owns the protected storage and eventual activation. The
    primary secret is removed before yielding. On error nothing is published.
    No production CLI, arbitrary request path, service restart or root API.
    """
    parent = Path(parent)
    require(parent.is_absolute() and parent.resolve(strict=True) == parent)
    info = parent.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
            and stat.S_IMODE(info.st_mode) == 0o700)
    stage = Path(tempfile.mkdtemp(prefix="generation-", dir=parent))
    homes = [stage / name for name in ("master", "sign", "decrypt")]
    master, sign, decrypt = homes
    try:
        for home in homes:
            home.mkdir(mode=0o700)
        expiry = "seconds=" + str(LIFETIME_SECONDS)
        _gpg(master, "--quick-generate-key", "BillOK OpenPGP", "ed25519", "cert", expiry)
        initial = _records(master)
        require(len(initial) == 1 and initial[0][0][0] == "pub")
        primary = initial[0][1]
        _gpg(master, "--quick-add-key", primary, "ed25519", "sign", expiry)
        _gpg(master, "--quick-add-key", primary, "cv25519", "encr", expiry)
        identity = _identity(master)
        require(identity["primary"][0] == primary)
        signing, encryption = identity["sign"][0], identity["decrypt"][0]
        public = _gpg(master, "--armor", "--export", primary)
        require(public.startswith(b"-----BEGIN PGP PUBLIC KEY BLOCK-----"))
        for home, fingerprint in ((sign, signing), (decrypt, encryption)):
            # No secret export file. Only the exact selected subkey is
            # passed through an anonymous process pipe to its new home.
            _gpg(home, "--import", data=_gpg(master, "--export-secret-subkeys", fingerprint + "!"))
            _gpg(home, "--import", data=public)
            require(_identity(home) == identity)
            _only_secret(home, fingerprint)
        _check_operations(sign, decrypt, primary, signing, encryption)
        _erase_home(master)
        require(not master.exists())
        yield StagedGeneration(sign, decrypt, primary.lower(), signing.lower(),
                               encryption.lower(), min(v[1] for v in identity.values()), public)
    finally:
        # Attempt every cleanup even if one GnuPG agent fails to stop.
        failed = False
        for home in homes:
            try:
                _erase_home(home)
            except (GenerationError, OSError):
                failed = True
        shutil.rmtree(stage, ignore_errors=False)
        require(not failed)
