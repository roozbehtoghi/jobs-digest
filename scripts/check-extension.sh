#!/usr/bin/env bash
# Checks the Chrome extension: valid scripts, every file the manifest and pages name exists, and a new version number when it changed.
# usage: check-extension.sh [commit to compare with]
set -euo pipefail
cd "$(dirname "$0")/.."
dir=dashboard/extension
for f in "$dir"/*.js; do
  # content.js and dashboard.js are plain scripts, the others are modules.
  case "$f" in */content.js|*/dashboard.js) node --check "$f";; *) node --input-type=module --check < "$f";; esac
done
python3 - "$dir" <<'PY'
import json, re, sys
from pathlib import Path
d = Path(sys.argv[1]); m = json.loads((d / 'manifest.json').read_text())
named = {m['background']['service_worker'], m['side_panel']['default_path'], m['options_ui']['page'], *m['icons'].values(), *m['action']['default_icon'].values()}
named |= {f for c in m['content_scripts'] for f in c['js']} | {f for r in m['web_accessible_resources'] for f in r['resources']}
for page in d.glob('*.html'):
    named |= set(re.findall(r'(?:src|href)="([^"#:]+)"', page.read_text()))
for script in d.glob('*.js'):
    named |= {f for f in re.findall(r"(?:from |files: \[|js: \[|getURL\()'([^']+)'", script.read_text())}
missing = sorted(f for f in named if not (d / f).is_file())
sys.exit(f'Missing files: {missing}' if missing else 0)
PY
if [ -n "${1:-}" ] && ! git diff --quiet "$1" HEAD -- "$dir" ':!*.md'; then
  old="$(git show "$1:$dir/manifest.json" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])' 2>/dev/null || echo 0)"
  new="$(python3 -c "import json; print(json.load(open('$dir/manifest.json'))['version'])")"
  if [ "$old" = "$new" ] || [ "$(printf '%s\n%s\n' "$old" "$new" | sort -V | tail -1)" != "$new" ]; then
    echo "The extension changed: raise \"version\" in $dir/manifest.json above $old, so that a new release is published."; exit 1
  fi
fi
echo 'Extension OK'
