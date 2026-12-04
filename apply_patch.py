#!/usr/bin/env python3
"""Apply v2.5 patch to existing clones, refusing ambiguous or duplicate modifications."""
from pathlib import Path
import sys
if len(sys.argv)!=3:
    raise SystemExit("Usage: python apply_patch.py /path/Tro-ly-phan-cung-AI /path/BoardRipper-aries-bridge")
patch=Path(__file__).resolve().parent
mcp=Path(sys.argv[1]); viewer=Path(sys.argv[2])
for relative in ("mcp_server/public_server.py","mcp_server/http_server.py"):
    assert (mcp/relative).exists(),relative
assert (viewer/"src/frontend/src/main.tsx").exists()
def update(path, needle, content, marker):
    s=path.read_text(encoding="utf-8")
    if marker in s: print("already applied",path);return
    if needle not in s: raise RuntimeError(f"Expected anchor not found in {path}: {needle}")
    path.write_text(s.replace(needle, content,1),encoding="utf-8")
def copy(src,dst):
    dst.parent.mkdir(parents=True,exist_ok=True)
    if dst.exists() and dst.read_bytes()!=src.read_bytes():
        raise RuntimeError(f"Refusing to overwrite changed file: {dst}")
    dst.write_bytes(src.read_bytes())
copy(patch/"mcp_server/boardview_handoff.py",mcp/"mcp_server/boardview_handoff.py")
copy(patch/"mcp_server/boardview_picker.html",mcp/"mcp_server/boardview_picker.html")
p=mcp/"mcp_server/public_server.py"
if "boardview_choose_or_change" not in p.read_text():
    p.write_text(p.read_text(encoding="utf-8")+"\n"+(patch/"INTEGRATION_public_server.py.txt").read_text(),encoding="utf-8")
p=mcp/"mcp_server/http_server.py"
update(p, "from mcp_server.public_server import PUBLIC_APP",
       "from mcp_server.public_server import PUBLIC_APP\nfrom mcp_server.boardview_handoff import deliver_boardview",
       "from mcp_server.boardview_handoff import deliver_boardview")
update(p, "routes = [",
       'routes = [\n    Route("/bridge/boardview/{token}", deliver_boardview, methods=["GET"]),',
       'Route("/bridge/boardview/{token}"')
copy(patch/"src/frontend/src/aries-file-handoff.ts",viewer/"src/frontend/src/aries-file-handoff.ts")
p=viewer/"src/frontend/src/main.tsx"
update(p, "import App from './App';",
       "import App from './App';\nimport { installAriesFileHandoff } from './aries-file-handoff';",
       "import { installAriesFileHandoff }")
update(p, "  initSessionStore();",
       "  initSessionStore();\n  installAriesFileHandoff();",
       "  installAriesFileHandoff();")
print("Patched. Review git diff before Commit!")
