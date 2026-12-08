"""Read and write the same portable account archives as the Windows tray."""

import base64
import json
import os
import re
import sys
import zipfile


SIDECAR = re.compile(
    r"(cli-profiles|profiles)/([^/]+)/(token\.json|oauth_creds\.json|credential\.blob|"
    r"keychain\.txt|last_used\.txt|profile\.json)"
)
METADATA = {"manifest.json", "aliases.json", "cli-state.json"}
MAX_CREDENTIAL = 2 * 1024 * 1024


def safe_name(name):
    return name == name.replace("\\", "/") and not (
        name.startswith("/") or ":" in name or "\x00" in name
        or any(part in (".", "..") for part in name.split("/"))
    )


def read_archive(path):
    files, desktop, seen = {}, set(), set()
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        if len(entries) > 100000:
            raise ValueError("Archive entry limit exceeded")
        for item in entries:
            name = item.filename.replace("\\", "/")
            if not safe_name(name) or name.lower() in seen:
                raise ValueError("Unsafe or duplicate archive entry")
            seen.add(name.lower())
            parts = name.split("/", 2)
            sidecar = SIDECAR.fullmatch(name)
            if len(parts) == 3 and parts[0] == "profiles" and parts[1] and parts[2] and not sidecar:
                desktop.add(parts[1])
            if name in METADATA or sidecar:
                if item.file_size > MAX_CREDENTIAL:
                    raise ValueError("Archive credential size limit exceeded")
                files[name] = base64.b64encode(archive.read(item)).decode("ascii")
    return {"files": files, "desktopProfiles": sorted(desktop)}


def write_archive(path, files, append):
    decoded = {}
    for name, value in files.items():
        sidecar = SIDECAR.fullmatch(name)
        if not safe_name(name) or (name not in METADATA and not sidecar):
            raise ValueError("Invalid account archive entry")
        if append and name != "cli-state.json" and (not sidecar or sidecar[1] != "cli-profiles"):
            raise ValueError("Only CLI profiles can be appended")
        data = base64.b64decode(value, validate=True)
        if len(data) > MAX_CREDENTIAL:
            raise ValueError("Archive credential size limit exceeded")
        decoded[name] = data
    if append:
        with zipfile.ZipFile(path, "a", compression=zipfile.ZIP_DEFLATED) as archive:
            if any(name in archive.namelist() for name in decoded):
                raise ValueError("Archive entry already exists")
            for name, data in decoded.items():
                archive.writestr(name, data)
    else:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "wb") as output:
            with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                for name, data in decoded.items():
                    archive.writestr(name, data)
    return {"ok": True}


def main():
    request = json.load(sys.stdin)
    action = request["action"]
    if action == "read-zip":
        result = read_archive(request["path"])
    elif action in ("write-zip", "append-zip"):
        result = write_archive(request["path"], request["files"], action == "append-zip")
    else:
        raise ValueError("Unsupported operation")
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Account archive operation failed.")
