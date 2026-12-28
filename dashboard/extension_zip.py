"""Packs the browser extension. The dashboard serves this zip and the GitHub release publishes it, so both are the same.

    python3 dashboard/extension_zip.py out.zip    writes the zip and prints the version
"""
import io
import json
import sys
import zipfile
from pathlib import Path

SOURCE = Path(__file__).resolve().parent / 'extension'


def version():
    return json.loads((SOURCE / 'manifest.json').read_text())['version']


def build():
    """One folder in a zip, ready for Chrome's "Load unpacked". The same files always give the same zip."""
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        for file in sorted(SOURCE.rglob('*')):
            if file.is_file() and not file.name.startswith('.') and file.suffix != '.md':
                info = zipfile.ZipInfo(f'jobmaster-autofill/{file.relative_to(SOURCE).as_posix()}', (2026, 1, 1, 0, 0, 0))
                info.compress_type, info.external_attr = zipfile.ZIP_DEFLATED, 0o644 << 16
                z.writestr(info, file.read_bytes())
    return out.getvalue()


if __name__ == '__main__':
    Path(sys.argv[1]).write_bytes(build())
    print(version())
