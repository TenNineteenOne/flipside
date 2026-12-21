"""verify-flipside Playwright helpers. Import from a journey script:

    import sys; sys.dont_write_bytecode = True   # keep __pycache__ out of the repo
    sys.path.insert(0, "<repo>/.claude/skills/verify-flipside/scripts")
    from fvdrive import Run

    with Run("my-check", viewport=(1440, 900)) as r:      # evidence -> ~/.cache/flipside-verify/evidence/my-check/
                                                            # (root: $FLIPSIDE_VERIFY_EVIDENCE, set before the import)
        r.sign_up("check-user")                             # real /sign-in page, New account
        r.seed("check-user", "feed")                        # fv seed
        r.page.goto(r.url("/feed"))
        r.shot("feed")                                      # numbered screenshot
        r.note("db", r.sql("select count(*) from users"))   # appended to notes.txt
        r.expect(cond, "what was expected")                 # records PASS/FAIL, never raises

Every console message, page error, failed request and >=400 response is written to console.log in
the evidence folder; `r.problems()` returns the ones that count as failures (errors, CSP reports,
failed requests the page did not cancel itself). End a journey with `return r.passed(allow=(...))`:
it fails the journey on any problem that is not on that explicit allowlist.

Await a destination with `p.wait_for_url(at("/settings"))`, never a "**/settings" glob: the glob
also matches /sign-in?from=/settings, so it passes when the navigation never happened.
"""
import json
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

SCRIPTS = Path(__file__).resolve().parent
FV = str(SCRIPTS / "fv")
HOME = Path(os.environ.get("FLIPSIDE_VERIFY_HOME", Path.home() / ".cache/flipside-verify"))
EVIDENCE = Path(os.environ.get("FLIPSIDE_VERIFY_EVIDENCE", HOME / "evidence"))  # one folder per Run under here
APP = "https://localhost:3947"  # must match NEXTAUTH_URL in fv (self-signed HTTPS; see the comments there)
# The console line the generate route's 503 leaves when the app has no Last.fm key to build a feed with.
NO_KEY_503 = f"503 (Service Unavailable)  ({APP}/api/recommendations/generate)"
FAKE = "http://127.0.0.1:54340"   # the fake services of a `FV_FAKES=1 fv launch` stack (fakes/)
PHONE = (390, 844)
DESKTOP = (1440, 900)


def at(path: str):
    """URL predicate for wait_for_url: true when the page's path is exactly `path` (query and hash ignored)."""
    return lambda url: urlsplit(url).path == path


def sql(query: str) -> str:
    """Run one statement on the throwaway DB; returns JSON lines."""
    out = subprocess.run([FV, "sql", "-c", query], capture_output=True, text=True)
    return (out.stdout + out.stderr).strip()


def lastfm_key_set() -> bool:
    """Whether the launched app has a Last.fm key, from its own environment (not this shell's) or a repo
    .env file `next` would load. If the app's environment cannot be read, say yes: excuse nothing."""
    try:  # a fake-backed stack whose Last.fm is switched off behaves like a keyless one
        with urllib.request.urlopen(FAKE + "/__state", timeout=2) as res:
            if json.loads(res.read())["modes"]["lastfm"] == "down":
                return False
    except OSError:
        pass
    try:
        env = Path(f"/proc/{(HOME / 'run/app.pid').read_text().strip()}/environ").read_text(errors="replace").split("\0")
    except OSError:
        return True
    if not any(v.startswith("NEXT_PUBLIC_SUPABASE_URL=") for v in env):
        return True
    for name in (".env", ".env.local", ".env.production", ".env.production.local"):
        f = SCRIPTS.parents[3] / name
        if f.is_file():
            env += f.read_text(errors="replace").splitlines()
    return any(re.match(r"""\s*(export\s+)?LASTFM_API_KEY\s*=\s*[^\s"'#]|\s*(export\s+)?LASTFM_API_KEY\s*=\s*["'][^"']""", v) for v in env)


class Run:
    def __init__(self, name: str, viewport=DESKTOP, mobile: bool | None = None):
        self.dir = EVIDENCE / name
        self.dir.mkdir(parents=True, exist_ok=True)
        self.viewport = viewport
        # Phone widths get a touch, mobile-UA context so the server's layout guess matches a real phone.
        self.mobile = viewport[0] < 640 if mobile is None else mobile
        self.results: list[tuple[bool, str]] = []
        self.console: list[str] = []
        self.requests: list[str] = []   # "METHOD url" for every request the page made
        self.dialogs: list[str] = []
        self.dialog_action = "dismiss"  # or "accept"; every dialog is recorded in self.dialogs
        self.n = 0

    def __enter__(self):
        self._pw = sync_playwright().start()
        self.browser = self._pw.chromium.launch(headless=True, args=["--disable-audio-output"])  # a vanished sound output makes Chromium pause playing audio (#295)
        kw = dict(viewport={"width": self.viewport[0], "height": self.viewport[1]}, ignore_https_errors=True)
        if self.mobile:
            kw.update(is_mobile=True, has_touch=True, device_scale_factor=3, user_agent=(
                "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
                "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"))
        self.ctx = self.browser.new_context(**kw)
        self.page = self.ctx.new_page()
        self.watch(self.page)
        return self

    def __exit__(self, *exc):
        (self.dir / "console.log").write_text("\n".join(self.console) + "\n")
        lines = [f"{'PASS' if ok else 'FAIL'}  {what}" for ok, what in self.results]
        if exc[0]:
            lines.append(f"ERROR  journey aborted: {exc[0].__name__}: {exc[1]}")
            try:
                self.shot("aborted")
            except Exception:
                pass
        (self.dir / "result.txt").write_text("\n".join(lines) + "\n")
        print("\n".join(lines))
        print(f"evidence: {self.dir}")
        self.browser.close()
        self._pw.stop()
        return False

    # --- observation
    def watch(self, page):
        log = lambda kind, text: self.console.append(f"[{time.strftime('%H:%M:%S')}] {kind}: {text}")
        page.on("console", lambda m: log(f"console.{m.type}", f"{m.text}  ({m.location.get('url', '')})"))
        page.on("pageerror", lambda e: log("pageerror", str(e)))
        page.on("requestfailed", lambda q: log("requestfailed", f"{q.method} {q.url} {q.failure}"))
        page.on("response", lambda s: s.status >= 400 and log("http", f"{s.status} {s.request.method} {s.url}"))
        page.on("request", lambda q: self.requests.append(f"{q.method} {q.url}"))
        page.on("dialog", self._dialog)

    def _dialog(self, d):
        self.dialogs.append(f"{d.type}: {d.message}")
        self.console.append(f"[{time.strftime('%H:%M:%S')}] dialog.{d.type} ({self.dialog_action}): {d.message}")
        d.accept() if self.dialog_action == "accept" else d.dismiss()

    def problems(self, ignore: tuple[str, ...] = ()) -> list[str]:
        """Uncaught errors, console errors, CSP violations and failed requests so far, minus lines containing
        any `ignore` substring. CSP reports arrive as console errors; so does every >=400 fetch response.
        Without a Last.fm key the generate route's 503 is not one either.
        net::ERR_ABORTED is not a problem: it is the page cancelling its own request (a navigation dropping
        a prefetch, a preview switching track)."""
        bad = re.compile(r"\] (pageerror|console\.error|requestfailed):|Content Security Policy|Content-Security-Policy", re.I)
        if not lastfm_key_set():
            ignore += (NO_KEY_503,)
        return [l for l in self.console
                if bad.search(l) and not ("] requestfailed:" in l and "net::ERR_ABORTED" in l) and not any(i in l for i in ignore)]

    def passed(self, allow: tuple[str, ...] = ()) -> bool:
        """A journey's last line. Adds the expectations that no page fetched tracks and that nothing in problems() is unexpected (`allow`:
        substrings of the lines this journey causes on purpose), then says whether every expectation held."""
        bad = self.problems(ignore=allow)
        self.expect(not bad, f"no unexpected console errors, page errors or failed requests: {bad}")
        # No card reaches the Feed without a playable track, so no layout ever has to fetch tracks (#288, before the route goes).
        tracks = [q for q in self.requests if re.search(r"/api/artists/[^/]+/tracks", q)]
        self.expect(not tracks, f"no page asked for an artist's tracks: {tracks}")
        return all(ok for ok, _ in self.results)

    def shot(self, label: str, full_page: bool = False) -> Path:
        self.n += 1
        path = self.dir / f"{self.n:02d}-{label}.png"
        self.page.screenshot(path=str(path), full_page=full_page)
        return path

    def note(self, label: str, text: str):
        with open(self.dir / "notes.txt", "a") as f:
            f.write(f"## {label}\n{text}\n\n")

    def expect(self, ok, what: str) -> bool:
        self.results.append((bool(ok), what))
        return bool(ok)

    # --- app conveniences
    def url(self, path: str) -> str:
        return APP + path

    def sql(self, query: str) -> str:
        return sql(query)

    def seed(self, username: str, what: str = "all") -> str:
        out = subprocess.run([FV, "seed", username, what], capture_output=True, text=True)
        text = (out.stdout + out.stderr).strip()
        self.note(f"fv seed {username} {what}", text)
        if out.returncode not in (0, 3):  # 3 = seeded with warnings (see the note)
            raise RuntimeError(f"seed failed: {text}")
        return text

    def sign_up(self, username: str):
        """Create an account through the real sign-in page. Ends on /onboarding (new accounts have no seeds)."""
        p = self.page
        p.goto(self.url("/sign-in?mode=new"))
        p.get_by_role("textbox", name="Username").fill(username)
        p.get_by_role("checkbox", name="I understand my username cannot be recovered if I forget it.").check()
        p.get_by_role("button", name="Create account").click()
        p.wait_for_url(at("/onboarding"), timeout=20000)

    def sign_in(self, username: str, dest: str = "/feed"):
        """Existing-account sign-in. `dest` is the path it must land on (a path, not a glob)."""
        p = self.page
        p.goto(self.url("/sign-in"))
        p.get_by_role("textbox", name="Username").fill(username)
        p.get_by_role("button", name="Sign in", exact=True).click()
        p.wait_for_url(at(dest), timeout=20000)

    def skip_onboarding(self):
        """Onboarding's own 'Skip for now' path: stamps onboarding_completed_at and goes to /feed."""
        self.page.get_by_role("button", name="Skip", exact=True).click()
        self.page.wait_for_url(at("/feed"), timeout=20000)
