"""Use this checkout when pytest is launched from the Operations workspace."""
import sys
from pathlib import Path

root = Path(__file__).resolve().parent
for source in (root / "glasgow_service", root):
    path = str(source)
    if path not in sys.path:
        sys.path.insert(0, path)
