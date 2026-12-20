"""Self-check, no stack needed: python3 test_fvdrive.py"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
# Run() makes its evidence folder on creation: keep that out of the real one.
TMP = tempfile.TemporaryDirectory()
os.environ["FLIPSIDE_VERIFY_EVIDENCE"] = TMP.name
import fvdrive  # noqa: E402

line = "[00:00:00] console.error: Failed to load resource: the server responded with a status of "
ours = line + fvdrive.NO_KEY_503
others = [line + "500 (Internal Server Error)  (https://localhost:3947/api/recommendations/generate)",
          line + "503 (Service Unavailable)  (https://localhost:3947/api/saves)"]
r = fvdrive.Run("unused")
r.console = [ours, *others]

real = fvdrive.lastfm_key_set


def key_set(**env):
    """lastfm_key_set() against a stand-in "app": a waiting process with exactly this environment."""
    with tempfile.TemporaryDirectory() as d:
        app = subprocess.Popen(["/bin/sh", "-c", "echo; read x"], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            app.stdout.readline()  # it has started, so /proc shows its environment
            (Path(d) / "run").mkdir()
            (Path(d) / "run/app.pid").write_text(str(app.pid))
            fvdrive.HOME, fvdrive.SCRIPTS = Path(d), Path(d) / "a/b/c/d"  # no .env files up there
            return real()
        finally:
            app.kill()
            app.communicate()


url = {"NEXT_PUBLIC_SUPABASE_URL": "x"}
assert not key_set(**url)
assert not key_set(**url, LASTFM_API_KEY="")
assert key_set(**url, LASTFM_API_KEY="abc")
assert key_set()  # environment not the app's / unreadable: excuse nothing

fvdrive.lastfm_key_set = lambda: False
assert r.problems() == others, r.problems()
fvdrive.lastfm_key_set = lambda: True
assert r.problems() == [ours, *others], r.problems()
print("ok")
