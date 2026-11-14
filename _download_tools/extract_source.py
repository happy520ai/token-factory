import hashlib
import json
import re
import shutil
import stat
import sys
import zipfile
from pathlib import Path, PurePosixPath


def main():
    archive = Path(sys.argv[1]).resolve()
    destination = Path(sys.argv[2]).resolve()
    repository = sys.argv[3]
    if destination.exists():
        raise RuntimeError(f"Extraction destination already exists: {destination}")

    digest = hashlib.file_digest(archive.open("rb"), "sha256").hexdigest()
    with zipfile.ZipFile(archive) as source:
        entries = source.infolist()
        if len(entries) > 100000 or sum(item.file_size for item in entries) > 2 * 1024**3:
            raise RuntimeError("Archive exceeds extraction limits")
        roots = set()
        seen = set()
        validated = []
        for item in entries:
            path = PurePosixPath(item.filename)
            if path.is_absolute() or "\\" in item.filename or any(
                part in (".", "..") or ":" in part or part.endswith((".", " "))
                for part in path.parts
            ):
                raise RuntimeError(f"Unsafe archive path: {item.filename!r}")
            if not path.parts:
                raise RuntimeError("Empty archive path")
            if stat.S_ISLNK(item.external_attr >> 16):
                raise RuntimeError(f"Archive contains a symbolic link: {item.filename!r}")
            roots.add(path.parts[0])
            relative = Path(*path.parts[1:])
            if len(path.parts) == 1:
                if not item.is_dir():
                    raise RuntimeError("Unexpected archive layout")
                continue
            if any(re.fullmatch(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", p) for p in relative.parts):
                raise RuntimeError(f"Reserved Windows path: {item.filename!r}")
            target = destination / relative
            if not target.resolve().is_relative_to(destination):
                raise RuntimeError(f"Archive path escapes destination: {item.filename!r}")
            key = str(relative).casefold()
            if key in seen:
                raise RuntimeError(f"Duplicate archive path: {item.filename!r}")
            seen.add(key)
            validated.append((item, target))
        if len(roots) != 1:
            raise RuntimeError("Expected exactly one archive root")
        bad = source.testzip()
        if bad:
            raise RuntimeError(f"ZIP integrity check failed: {bad}")
        destination.mkdir(parents=True, exist_ok=False)
        for item, target in validated:
            if item.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with source.open(item) as incoming, target.open("xb") as outgoing:
                    shutil.copyfileobj(incoming, outgoing)

    report = {
        "repository": repository,
        "url": f"https://github.com/{repository}",
        "archive": str(archive),
        "source_directory": str(destination),
        "archive_root": next(iter(roots)),
        "sha256": digest,
        "archive_bytes": archive.stat().st_size,
        "file_count": sum(not item.is_dir() for item, _ in validated),
        "integrity": "ZIP CRC verified; SHA-256 recorded locally, not compared to a publisher checksum",
        "execution": "No repository code, dependency installers, or setup scripts executed",
    }
    report_path = archive.parent / "download-info.json"
    with report_path.open("x", encoding="utf-8") as output:
        json.dump(report, output, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    print("Top-level source entries:", ", ".join(sorted(p.name for p in destination.iterdir())))


if __name__ == "__main__":
    main()
