"""Feed journeys (#288, step V-1): what the three Feed layouts do TODAY when a person swipes, taps, scrolls, types
or loses the network. They are the net under moving code between the layouts, so they record behaviour that looks
wrong too, marked V1 to V9 (the table A2 in the design), summed up in features/feed.md.

They need `FV_FAKES=1 fv launch` (Regenerate builds from the fake Last.fm). Nothing here sleeps: every step waits
for the state it leads to. The app ignores a second decision inside 350 ms, so `ready()` waits until the page's own
clock says that window is over, and the checks that something did NOT happen first wait for what ends the action.
The exact list of requests each journey sent is compared at its end: a lost, doubled or wrong one fails it.
"""
import json
import re
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import journeys_promises as jp  # noqa: E402
from fvdrive import DESKTOP, HOME, PHONE, at, sql  # noqa: E402
from journeys_promises import P, fake  # noqa: E402

STAMP = time.strftime("%H%M%S")
TABLET = (768, 720)      # short enough that Up next has to scroll
FEED = ["The Beatles", "The Cure", "The Smiths", "The Clash", "The Kinks", "The National", "Radiohead", "Portishead",
        "Massive Attack", "Talking Heads", "Cocteau Twins", "Slowdive"]      # seed.cjs, in Feed order
END = "End of today's artists"
POLL_500 = "500 (Internal Server Error)  (https://localhost:3947/api/recommendations)"
OFFLINE = "net::ERR_INTERNET_DISCONNECTED"
# Leaving onboarding asks for a build while the fake Last.fm is off, so the 12 seeded cards are the whole Feed.
SKIP_503 = "503 (Service Unavailable)  (https://localhost:3947/api/recommendations/generate)"

INIT_JS = """(() => {
  const stamp = () => { window.__acted = performance.now() }
  for (const t of ['click', 'keydown', 'pointerup', 'touchend']) window.addEventListener(t, stamp, true)
  window.addEventListener('scroll', () => { window.__scrolled = performance.now() }, true)
})()"""
# The page of the phone's scroller that is exactly in view (null while it moves), and the selected segment of the strip.
PHONE_AT = """() => { const s = document.querySelector('.ev-m-snap'); if (!s) return null
  const page = [...s.children].find(c => Math.abs(c.offsetTop - s.offsetTop - s.scrollTop) < 1)
  const segs = [...document.querySelectorAll('.ev-m-strip .ev-seg')]
  return [page ? page.getAttribute('aria-label') : null, segs.findIndex(e => e.dataset.sel)] }"""
PILL = ".mini-player-pill"
AUDIO = """() => window.__audios.filter(a => !a.paused && a.currentTime > 0).map(a => a.currentSrc)"""
FOCUS = """() => { const e = document.activeElement
  return e === document.body ? 'body' : (e.closest('.ev-m-topbar, .ev-wander-ctl, .ev-end, .ev-queue-more, .ev-m-rail-more, .ev-regen-dialog, .ev-sheet, .ev-card-actions, nav')?.className || e.tagName) + ' > ' + (e.getAttribute('aria-label') || e.textContent) }"""


class F(P):
    """P plus: a seeded account of 12 cards whose clips play from the local file, waits on state, and the requests sent."""

    def open_feed(self, tag):
        self.ctx.add_init_script(INIT_JS)
        self.api = []
        self.page.on("request", self._api)
        fake("/__mode", {"lastfm": "down"})
        name = f"f-{tag}-{STAMP}"
        self.sign_up(name)
        self.uid = re.search(r"^user (\S+)", self.seed(name, "feed"), re.M).group(1)
        self.tracks = {a: [t for t in ts if t["previewUrl"]] for a, ts in json.loads((HOME / "itunes-cache.json").read_text()).items()}
        jp.ITUNES_CLIPS.update(t["previewUrl"] for ts in self.tracks.values() for t in ts)
        self.names = {}
        self.learn()
        self.skip_onboarding()
        # The cards can be seen before the page listens. "k" on the first artist does nothing, but the Feed claims the key once it does.
        self.until(lambda: self.page.evaluate("() => !window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', cancelable: true }))"), True, "the Feed listens to its keys", timeout=20)
        self.api.clear()

    def learn(self):
        """Artist ids to names, for the request list."""
        for line in sql(f"select a.id, a.name from recommendation_cache rc join artists a on a.id = rc.artist_id where rc.user_id = '{self.uid}'").splitlines():
            row = json.loads(line)
            self.names[row["id"]] = row["name"]

    # --- what the page sent
    def _api(self, q):
        path = q.url.split("/api/", 1)[1] if "/api/" in q.url else ""
        if path:
            self.api.append((q.method, path, q.post_data or "", time.monotonic()))

    def polls(self, since):
        """When the Feed's list was read after `since`, in seconds from it."""
        return [t - since for method, path, _, t in self.api if (method, path) == ("GET", "recommendations") and t > since]

    def sent(self):
        """Every request that changes something since the Feed opened, e.g. "POST feedback The Cure thumbs_up"."""
        out = []
        for method, path, body, _ in self.api:
            if method == "GET":
                continue
            d = json.loads(body) if body.startswith("{") else {}
            path = re.sub(r"[0-9a-f-]{36}", lambda m: self.names.get(m[0], m[0]), path)
            path = re.sub(r"\?signal=\w+$", "", path)    # a feedback DELETE names the verdict the device showed; the journeys list who was undone
            out.append(" ".join(x for x in (method, path, self.names.get(d.get("artistId"), ""), d.get("signal", "")) if x))
        return out

    # --- waits
    def until(self, read, want, what, timeout=10):
        """Poll `read()` until it equals `want` (or `want(value)` holds); records PASS or FAIL with the last value."""
        ok = want if callable(want) else (lambda v: v == want)
        end = time.time() + timeout
        while True:
            try:
                got = read()
            except Exception as e:     # the element is being replaced: look again
                got = f"{type(e).__name__}"
            if ok(got):
                return self.expect(True, what)
            if time.time() > end:
                self.shot("not-reached")
                self.expect(False, f"{what} (still {got!r})")
                raise RuntimeError(f"not reached: {what}")     # what follows would only repeat this failure
            self.page.wait_for_timeout(25)

    def ready(self):
        """The app's 350 ms double-tap window after the last input is over."""
        while not self.page.evaluate("() => performance.now() - (window.__acted ?? -1e9) > 400"):
            self.page.wait_for_timeout(25)

    def playing(self, artist, i=0, what=""):
        """Exactly one clip sounds, and it is this artist's track `i`."""
        want = self.tracks[artist][i]["previewUrl"]
        self.until(lambda: self.page.evaluate(AUDIO), [want], f"{what or 'playing'}: only {artist}'s track {i + 1} sounds")

    def silent(self, what):
        self.until(lambda: self.page.evaluate(AUDIO), [], f"{what}: nothing sounds")

    def toasts(self):
        return [re.sub(r"Undo\s*Z?$", "", t.replace("\n", " ")).strip() for t in self.page.locator("[data-sonner-toast]:not([data-removed='true'])").all_inner_texts()]

    def toast(self, text):
        # An unwanted toast goes by itself after 5 s, so "none left" has to be true well before that.
        self.until(self.toasts, [text] if text else [], f"the toast reads '{text}', alone" if text else "no toast is left", timeout=10 if text else 2)

    def focus(self, want, what):
        self.until(lambda: self.page.evaluate(FOCUS), want, f"{what}: focus is on '{want}'")

    def card(self, artist):
        return self.page.get_by_role("article", name=re.compile(f"^{re.escape(artist)}\\."))

    def touch(self, x, y, dx, dy, lift=True, moves=8, pace=0):
        """One finger from (x, y) by (dx, dy) in `moves` steps, as real touch events; `lift=False` leaves it down and returns (session, send).
        Each event waits for the renderer, so under load 10 of them can outlast Chromium's 500 ms long press: a tap takes few moves.
        `pace`: at least this many seconds between moves, each stamped with its own time, so load can slow the finger but never speed it up."""
        cdp = self.ctx.new_cdp_session(self.page)
        send = lambda kind, *points: cdp.send("Input.dispatchTouchEvent", {"type": kind, "timestamp": time.time(), "touchPoints": [{"x": a, "y": b} for a, b in points]})
        send("touchStart", (x, y))
        for i in range(1, moves + 1):
            time.sleep(pace)
            send("touchMove", (x + dx * i / moves, y + dy * i / moves))
        if lift:
            send("touchEnd")
            cdp.detach()
        return cdp, send

    def drag(self, artist, dx, cancel=False, touch=True):
        """Drag the card sideways by `dx`, check it really followed, then let go (or lose the pointer)."""
        self.ready()
        p, card = self.page, self.card(artist)
        box = card.locator(".ev-m-art").bounding_box()
        x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
        shift = lambda: card.evaluate("e => new DOMMatrix(getComputedStyle(e).transform).e")
        self.until(shift, lambda v: abs(v) < 0.5, f"{artist}'s card is at rest before the drag")
        if touch:
            cdp, send = self.touch(x, y, dx, 0, lift=False)
        else:
            p.mouse.move(x, y)
            p.mouse.down()
            for i in range(1, 9):
                p.mouse.move(x + dx * i / 8, y)
        # the card starts to follow 10 px in (direction lock), and may trail the finger a frame
        self.until(shift, lambda v: not isinstance(v, str) and v * dx > 0 and abs(dx) * 0.5 < abs(v) < abs(dx) + 1, f"{artist}'s card follows the finger ({dx} px)")
        t0 = p.evaluate("() => performance.now()")
        if touch:
            send("touchCancel" if cancel else "touchEnd")
            cdp.detach()
        else:
            p.mouse.up()
        return t0

    def at_rest(self, artist):
        self.until(lambda: self.card(artist).evaluate("e => new DOMMatrix(getComputedStyle(e).transform).e"), lambda v: v == 0, f"{artist}'s card springs back to its place")

    def db(self):
        """{artist: "signal seen dismissed saved"} for every artist that has any of them."""
        out = {}
        for line in sql(f"""select a.name, rc.seen_at is not null as seen, rc.skip_at is not null as dismissed,
              (select f.signal from feedback f where f.user_id = rc.user_id and f.artist_id = a.id and f.deleted_at is null) as signal,
              exists (select 1 from saves s where s.user_id = rc.user_id and s.artist_id = a.id) as saved
              from recommendation_cache rc join artists a on a.id = rc.artist_id where rc.user_id = '{self.uid}'""").splitlines():
            d = json.loads(line)
            state = " ".join(x for x in (d["signal"], *(k for k in ("seen", "dismissed", "saved") if d[k])) if x)
            if state:
                out[d["name"]] = state
        return out

    def rebuild(self, old, shown, unrated, between=None, keys=False):
        """Answer the open Regenerate dialog with Yes and wait for a full Feed of other artists (`shown()` = names on screen);
        `between` runs right after the Yes; `keys`: Yes by keyboard, so the mouse stays where it is."""
        p = self.page
        sql(f"insert into seed_artists (user_id, name) values {', '.join(f'''('{self.uid}', '{n}')''' for n in jp.PICKS)} on conflict do nothing")
        sql(f"update users set last_generated_at = null where id = '{self.uid}'")   # no 30 s cooldown
        fake("/__mode", {"lastfm": "ok"})
        dialog = p.get_by_role("dialog", name="Regenerate your feed?")
        self.expect(f"Your {unrated} unrated artists will be replaced." in dialog.inner_text(), f"the dialog counts the {unrated} unrated artists")
        yes = dialog.get_by_role("button", name="Yes, regenerate")
        if keys:
            yes.focus()
            p.keyboard.press("Enter")
        else:
            yes.click()
        if between:
            between()
        self.until(shown, lambda v: len(v) == 20 and not set(v) & set(old), "Regenerate: 20 other artists take the old ones' place", timeout=40)
        self.learn()

    def done(self, sent, allow=()):
        got = self.sent()
        self.note("requests sent", "\n".join(got))
        self.expect(got == sent, f"exactly these {len(sent)} requests were sent, once each and in this order" + ("" if got == sent else f": want {sent}, got {got}"))
        st = fake("/__state")
        # The seeded artists are real names outside the fake world: once rated or saved, a rebuild asks Last.fm about them.
        odd = [x for x in st["unknown"] + st["standIns"] if not any(f"artist={a}" in x for a in FEED)]
        self.expect(not self.blocked and not odd, f"nothing left the machine, and the fake services knew every request: {self.blocked[:3]} {odd[:3]}")
        return self.passed(allow=(SKIP_503, *allow))


GENERATE = "POST recommendations/generate?replace=true"


# --------------------------------------------------------------------------------------------
def feed_phone():
    """Phone Feed by touch: swipes, a cancelled swipe, Undo, scrolling and playback, the end page, Regenerate and focus (features/feed.md)."""
    with F(f"feed-phone-{STAMP}", viewport=PHONE) as r:
        p = r.page
        r.ctx.grant_permissions(["clipboard-read", "clipboard-write"])
        r.open_feed("phone")
        on = lambda name, i: r.until(lambda: p.evaluate(PHONE_AT), [name, i], f"{name} is exactly in view and selected in the strip")
        order = {n: i for i, n in enumerate(FEED)}
        see = lambda name: on(name, order[name])
        bar = p.locator(".ev-m-mini")
        times = []

        def flick(way):          # a finger moved up (1) or down (-1); the scroller snaps to the next page
            r.ready()
            # Chromium lets a fling run free for about two frames before it picks the page to stop at. Unpaced moves sometimes let go
            # at some 7500 px/s, which passes the next page's edge in those frames, so the browser itself went on to the page after (#342).
            r.touch(195, 420 + 220 * way, 0, -440 * way, pace=0.02)    # at most 2750 px/s
            # Where it comes to rest counts, not a page it passes: no scroll event for 200 ms.
            r.until(lambda: p.evaluate("() => performance.now() - window.__scrolled > 200"), True, "the swipe has come to rest")

        def swipe(artist, dx, then):
            t0 = r.drag(artist, dx)
            see(then)
            times.append(round(p.evaluate("t => performance.now() - t", t0)))

        see("The Beatles")
        p.keyboard.press("j")
        see("The Cure")
        r.ready()
        p.keyboard.press("k")
        see("The Beatles")

        # Playback follows the scroll while something plays (V5: on the phone only).
        r.card("The Beatles").get_by_role("button", name=f"Play {r.tracks['The Beatles'][0]['name']}").tap()
        r.playing("The Beatles")
        r.expect(bar.count() == 0 and p.locator(PILL).count() == 0, "no player bar while the playing artist is the one in view, and not the floating player of the other pages")
        flick(1)
        see("The Cure")
        r.playing("The Cure", what="scrolling on hands playback over")

        # A drag that stops short, and one the system takes away, rate nothing.
        r.drag("The Cure", 30)
        r.at_rest("The Cure")
        r.drag("The Cure", 160, cancel=True)
        r.at_rest("The Cure")
        see("The Cure")
        r.expect(r.sent() == [] and r.toasts() == [], f"neither rated anything: {r.sent()} {r.toasts()}")

        swipe("The Cure", 160, "The Smiths")
        r.toast("More like The Cure")
        r.playing("The Smiths", what="a rating hands playback on")
        r.expect(r.card("The Cure").locator(".ev-m-liked").count() == 1, "the swiped card carries the Liked badge")
        r.shot("liked")
        r.ready()
        # A finger on the icon that slides 12 px is still a tap; the toast must not take it for a swipe that closes it (#337).
        # The toast divides the distance by the time taken; its clock stands still here, so every slide is a fast one.
        icon = p.get_by_role("button", name="Undo").locator("svg").bounding_box()
        p.evaluate("() => { window.__getTime = Date.prototype.getTime; Date.prototype.getTime = () => 0 }")
        r.touch(icon["x"] + icon["width"] / 2, icon["y"] + icon["height"] / 2, -12, 0, moves=2)
        p.evaluate("() => { Date.prototype.getTime = window.__getTime }")
        r.toast("")     # first: a tap that never landed fails here, not as a selection that did not move
        see("The Cure")
        r.expect(r.card("The Cure").locator(".ev-m-liked").count() == 0, "Undo takes the badge off and brings the card back")
        r.playing("The Cure", what="the card Undo brings back plays")

        swipe("The Cure", -160, "The Smiths")
        r.toast("Less like The Cure")
        r.expect("Less like this" in r.card("The Cure").locator(".ev-m-judged").inner_text(), "the card carries the Less like this badge")
        flick(-1)
        see("The Cure")
        swipe("The Cure", 160, "The Smiths")            # a new verdict replaces the old one
        flick(-1)
        see("The Cure")
        n = len(r.sent())
        r.toast("More like The Cure")
        r.drag("The Cure", 160)                          # V6: a swipe never un-likes ...
        r.at_rest("The Cure")
        see("The Cure")
        r.expect(len(r.sent()) == n and r.card("The Cure").locator(".ev-m-liked").count() == 1, "swiping a liked card right again changes nothing")
        r.ready()
        r.card("The Cure").get_by_role("button", name="Liked").tap()     # ... the button does
        r.toast("Removed like from The Cure")
        see("The Cure")
        r.expect(r.card("The Cure").locator(".ev-m-liked").count() == 0, "tapping Liked takes the like back and stays on the card")

        flick(1)
        see("The Smiths")
        r.ready()
        r.card("The Smiths").get_by_role("button", name="Dismiss this artist").tap()
        see("The Clash")
        r.toast("Dismissed The Smiths")
        r.expect("Dismissed" in r.card("The Smiths").locator(".ev-m-judged").inner_text(), "the card carries the Dismissed badge")
        r.ready()
        r.card("The Clash").get_by_role("button", name="Save for later").tap()
        r.toast("Saved The Clash")
        r.until(lambda: r.card("The Clash").get_by_role("button", name="Saved").get_attribute("aria-pressed"), "true", "Save reads Saved, and the card stays")
        r.card("The Clash").get_by_role("button", name="Share").tap()
        r.toast("Link to The Clash copied")
        r.expect(p.evaluate("() => navigator.clipboard.readText()") == "https://open.spotify.com/search/The%20Clash", "Share copied the artist's link")

        # Paused: scrolling starts nothing, and the bar appears for the artist left behind.
        r.playing("The Clash")
        r.card("The Clash").get_by_role("button", name=re.compile("^Pause (?!The Clash)")).tap()
        r.silent("Pause")
        r.ready()
        # The bar comes and goes while the swipe still glides: each swipe moves one page all the same (#337: it was often two).
        for _ in range(3):
            flick(1)
            see("The Kinks")
            r.until(lambda: bar.inner_text().split("\n"), [r.tracks["The Clash"][0]["name"], "The Clash"], "the player bar shows the paused track of the artist left behind")
            flick(-1)
            see("The Clash")
            r.until(bar.count, 0, "back on that artist the bar goes")
        flick(1)
        see("The Kinks")
        low, high = r.card("The Kinks").bounding_box(), bar.bounding_box()
        r.expect(low["y"] + low["height"] <= high["y"], "the bar covers nothing of the card")
        flick(1)
        see("The National")
        r.silent("scrolling while paused")
        flick(-1)
        see("The Kinks")
        bar.get_by_role("button", name="Play").tap()
        r.playing("The Clash", what="the bar's Play")
        see("The Kinks")
        r.ready()
        r.card("The Kinks").get_by_role("button", name="Less like this").tap()
        see("The National")
        r.toast("Less like The Kinks")
        # The decision itself leaves another artist's clip alone (tablet, desktop); here the scroll it causes hands over.
        r.playing("The National", what="a rating moves playback on even when another artist's clip was playing")

        # A short window: the artwork is the play button. A mouse drag that starts on it is not a tap.
        p.set_viewport_size({"width": PHONE[0], "height": 480})
        r.until(lambda: r.card("The National").locator(".ev-m-play").is_visible(), True, "short page: the artwork is a play button")
        see("The National")
        r.drag("The National", 30, touch=False)
        r.at_rest("The National")
        r.playing("The National", what="a mouse drag that starts on the artwork's play button leaves playback alone")
        p.set_viewport_size({"width": PHONE[0], "height": PHONE[1]})
        see("The National")

        # The end page, with artists still unrated. The bar comes on the way there and goes on the way back.
        r.ready()
        p.keyboard.press("1")
        r.silent("1 pauses the first track")

        def to_end():
            r.ready()
            p.evaluate("() => { const s = document.querySelector('.ev-m-snap'); s.scrollTo({ top: s.scrollHeight }) }")
            on(END, -1)

        to_end()
        end = p.get_by_role("region", name=END)
        r.until(end.inner_text, lambda t: "10 not rated yet." in t and "0 liked, 1 less like this, 1 dismissed." in t, "the end page counts what is left")
        end.get_by_role("button", name="Rate the rest").tap()
        see("The Beatles")
        to_end()
        end.get_by_role("button", name="Regenerate").tap()
        r.focus("ev-feed ev-sheet ev-regen-dialog > Cancel", "the dialog opened")
        p.keyboard.press("Escape")
        r.focus("ev-end > Regenerate", "closed with Escape")
        end.get_by_role("button", name="Regenerate").tap()
        shown = lambda: [n for n in p.locator(".ev-m-page").evaluate_all("els => els.map(e => e.getAttribute('aria-label'))") if n != END]
        r.rebuild(FEED, shown, 10)
        r.focus("ev-feed ev-m-topbar > Regenerate", "V8: after a Regenerate from the end page, in the top bar")
        on(shown()[0], 0)
        r.shot("regenerated")
        p.locator(".ev-m-topbar").get_by_role("button", name="Regenerate").tap()
        r.focus("ev-feed ev-sheet ev-regen-dialog > Cancel", "the top bar's Regenerate opens the dialog")
        p.keyboard.press("Escape")
        r.focus("ev-feed ev-m-topbar > Regenerate", "closed with Escape")

        r.note("ms from letting go of a swipe to the next card exactly in view (no limit; compare before and after)", str(times))
        r.expect({k: v for k, v in r.db().items() if k in FEED} == {"The Cure": "seen", "The Smiths": "seen dismissed", "The Clash": "seen saved", "The Kinks": "thumbs_down seen"},
                 f"DB: every artist ends as the person left it: {r.db()}")
        return r.done(["POST feedback The Cure thumbs_up", "DELETE feedback/The Cure", "DELETE dismiss/The Cure", "POST feedback The Cure thumbs_down",
                       "POST feedback The Cure thumbs_up", "DELETE feedback/The Cure", "POST feedback The Smiths skip", "POST saves The Clash",
                       "POST feedback The Kinks thumbs_down", GENERATE])



def feed_tablet():
    """Tablet Feed: ratings, Undo, the centred Up next list, the player bar, every button, then a resize to the other layouts (features/feed.md)."""
    with F(f"feed-tablet-{STAMP}", viewport=TABLET) as r:
        p = r.page
        r.ctx.grant_permissions(["clipboard-read", "clipboard-write"])
        r.open_feed("tablet")
        rail = p.locator(".ev-m-rail")
        row = lambda name: rail.get_by_role("button", name=re.compile(f"^{name}(,|$)"))
        labels = lambda: rail.locator(".ev-m-thumb").evaluate_all("els => els.map(e => e.getAttribute('aria-label'))")
        bar = p.locator(".ev-m-mini")
        # The card on the stage, the row marked current, the selected segment, and how far the row is from where it belongs:
        # the middle of the list, or as near as the ends of the list allow.
        state = """() => { const l = document.querySelector('.ev-m-rail'), b = l?.querySelector('[aria-current]'), li = b?.closest('li')
          const card = document.querySelector('.ev-m-stage article h2')?.textContent
          if (!li) return [card]
          const want = Math.max(0, Math.min(l.scrollHeight - l.clientHeight, li.offsetTop - l.offsetTop - l.clientHeight / 2 + li.clientHeight / 2))
          return [card, b.getAttribute('aria-label').split(',')[0], [...document.querySelectorAll('.ev-m-strip .ev-seg')].findIndex(e => e.dataset.sel), Math.abs(l.scrollTop - want) < 2] }"""

        def see(name):
            r.until(lambda: p.evaluate(state), [name, name, FEED.index(name), True], f"{name} is on the stage, current in Up next and in the strip, and its row is centred")

        def press(name, button):
            r.ready()
            r.card(name).get_by_role("button", name=button, exact=True).click()

        see("The Beatles")
        r.expect(labels() == FEED, f"Up next lists the 12 artists in order: {labels()}")
        r.expect(rail.evaluate("e => e.scrollHeight - e.clientHeight") > 100, "Up next is longer than its box, so centring shows")
        p.keyboard.press("j")
        see("The Cure")

        # Playback: starts on the card, stays with its artist when another row is picked, moves on with a rating.
        r.card("The Cure").get_by_role("button", name=f"Play {r.tracks['The Cure'][1]['name']}").click()
        r.playing("The Cure", 1)
        r.expect(bar.count() == 0 and p.locator(PILL).count() == 0, "no player bar while the playing artist is on the stage, and not the floating player of the other pages")
        row("Portishead").click()
        see("Portishead")
        r.until(lambda: bar.inner_text().split("\n"), [r.tracks["The Cure"][1]["name"], "The Cure"], "picking another row brings the player bar, with the artist still playing")
        r.playing("The Cure", 1, what="picking a row")
        bar.get_by_role("button", name="Pause").click()
        r.silent("the bar's Pause")
        bar.get_by_role("button", name="Play").click()
        r.playing("The Cure", 1, what="the bar's Play")
        press("Portishead", "More like this")
        see("Massive Attack")
        r.toast("More like Portishead")
        r.playing("The Cure", 1, what="rating an artist that isn't the one playing leaves playback alone")
        r.focus("body", "after a rating (the card is a new one, so its button is gone)")
        r.expect(labels()[7] == "Portishead, liked", "its row reads liked")
        r.shot("rated-and-centred")
        p.get_by_role("button", name="Undo").click()
        see("Portishead")
        r.toast("")
        r.expect(labels() == FEED, "Undo clears the mark")
        press("Portishead", f"Play {r.tracks['Portishead'][0]['name']}")
        r.playing("Portishead")
        r.until(bar.count, 0, "the bar goes once the artist on the stage plays")
        press("Portishead", "Less like this")
        see("Massive Attack")
        r.toast("Less like Portishead")
        r.playing("Massive Attack", what="rating the playing artist moves playback on")

        # The card can be swiped here too (with a mouse in this browser).
        r.drag("Massive Attack", 160, touch=False)
        see("Talking Heads")
        r.toast("More like Massive Attack")
        r.playing("Talking Heads", what="and so does a swipe")
        press("Talking Heads", "Dismiss this artist")
        see("Cocteau Twins")
        r.toast("Dismissed Talking Heads")
        r.playing("Cocteau Twins", what="and so does a dismissal")
        press("Cocteau Twins", "Save for later")
        r.toast("Saved Cocteau Twins")
        press("Cocteau Twins", "Share")
        r.toast("Link to Cocteau Twins copied")
        r.expect(labels()[7:] == ["Portishead, less like this", "Massive Attack, liked", "Talking Heads, dismissed", "Cocteau Twins", "Slowdive"],
                 f"Up next keeps every artist, marked (V4: a saved one is not): {labels()[7:]}")
        row("Massive Attack").click()
        see("Massive Attack")
        press("Massive Attack", "Liked")
        r.toast("Removed like from Massive Attack")
        see("Massive Attack")

        # Both Regenerate buttons ask first; Cancel returns to the one pressed.
        for where, focus in ((".ev-m-topbar", "ev-feed ev-m-topbar > Regenerate"), (".ev-m-rail-more", "ev-m-rail-more > Regenerate")):
            p.locator(where).get_by_role("button", name="Regenerate").click()
            r.focus("ev-feed ev-sheet ev-regen-dialog > Cancel", "the dialog opened")
            p.get_by_role("dialog").get_by_role("button", name="Cancel").click()
            r.focus(focus, "cancelled")

        # Turning or resizing the window keeps the ratings, the selection and what plays.
        row("Cocteau Twins").click()
        see("Cocteau Twins")
        r.ready()
        p.keyboard.press("2")          # not a tap: the toast can lie over the rows of a tablet this short
        r.playing("Cocteau Twins", 1)
        p.set_viewport_size({"width": PHONE[0], "height": PHONE[1]})
        r.until(lambda: p.evaluate(PHONE_AT), ["Cocteau Twins", 10], "phone width: the same artist is exactly in view")
        r.expect(p.locator(".ev-m-judged").count() == 2, "phone width: the passed and the dismissed card carry their badges")
        r.playing("Cocteau Twins", 1, what="phone width")
        r.expect(p.locator(".ev-m-topbar").count() == 1 and p.locator(".ev-m-strip").count() == 1, "one strip and one Regenerate in the top bar, none left behind")
        p.set_viewport_size({"width": DESKTOP[0], "height": DESKTOP[1]})
        pane = p.get_by_role("region", name="Selected artist")
        r.until(lambda: pane.get_by_role("heading", level=2).inner_text(), "Cocteau Twins", "desktop width: the same artist is in the pane")
        r.until(lambda: p.locator(jp.QUEUE).count(), 10, "desktop width: the passed and the dismissed artist are not in the queue")
        r.playing("Cocteau Twins", 1, what="desktop width")
        r.expect(p.locator(".ev-m-topbar, .ev-m-strip, .ev-m-mini").count() == 0, "desktop width: nothing of the small layouts is left")
        p.set_viewport_size({"width": TABLET[0], "height": TABLET[1]})
        see("Cocteau Twins")
        r.ready()
        p.keyboard.press("k")          # one step: a listener left behind by a layout would make it two
        see("Massive Attack")

        r.expect(r.db() == {"Portishead": "thumbs_down seen", "Massive Attack": "seen", "Talking Heads": "seen dismissed", "Cocteau Twins": "seen saved"}, f"DB: every artist ends as the person left it: {r.db()}")
        return r.done(["POST feedback Portishead thumbs_up", "DELETE feedback/Portishead", "DELETE dismiss/Portishead", "POST feedback Portishead thumbs_down",
                       "POST feedback Massive Attack thumbs_up", "POST feedback Talking Heads skip", "POST saves Cocteau Twins", "DELETE feedback/Massive Attack"])


def feed_keys():
    """Desktop Feed from the keyboard: every key, the sheet, what must not react, Regenerate and focus, and no listener left behind (features/shortcuts.md)."""
    with F(f"feed-keys-{STAMP}") as r:
        p = r.page
        r.ctx.grant_permissions(["clipboard-read", "clipboard-write"])
        r.open_feed("keys")
        pane = p.get_by_role("region", name="Selected artist")
        gone = []           # artists the queue no longer shows
        STATE = """() => [document.querySelector('.ev-focus .ev-card h2')?.textContent ?? null,
          [...document.querySelectorAll('.ev-rows > li[data-sel] .ev-row-name-t')].map(e => e.textContent).join(),
          [...document.querySelectorAll('.ev-strip .ev-seg')].findIndex(e => e.dataset.sel),
          [...document.querySelectorAll('.ev-rows > li .ev-row-name-t')].map(e => e.textContent)]"""

        def see(name):
            r.until(lambda: p.evaluate(STATE), [name, name, FEED.index(name), [a for a in FEED if a not in gone]], f"{name} is in the pane, selected in the queue and the strip; {len(FEED) - len(gone)} rows")

        def key(k, name, toast=None):
            r.ready()
            p.keyboard.press(k)
            see(name)
            if toast is not None:
                r.toast(toast)

        see("The Beatles")
        key("k", "The Beatles")                 # the ends hold
        key("j", "The Cure")
        key("ArrowDown", "The Smiths")
        key("ArrowUp", "The Cure")
        t = [x["name"] for x in r.tracks["The Cure"]]
        key("Space", "The Cure")
        r.playing("The Cure", 0, "Space")
        r.expect(pane.get_by_role("button", name=f"Pause {t[0]}").count() == 1 and p.get_by_role("button", name="Pause The Cure").count() == 1, "the track, and the row's artwork, read Pause")
        for k, i in (("2", 1), ("3", 2), ("1", 0)):
            key(k, "The Cure")
            r.playing("The Cure", i, f"key {k}")
        key("Space", "The Cure")
        r.silent("Space again")
        key("Space", "The Cure")
        r.playing("The Cure", 0, "Space resumes")

        key("l", "The Smiths", "More like The Cure")
        r.playing("The Smiths", what="rating the playing artist moves playback on")
        r.expect(p.locator(".ev-row[data-liked]").count() == 1, "the liked row stays, marked")
        key("z", "The Cure", "")
        r.expect(p.locator(".ev-row[data-liked]").count() == 0, "Undo takes the mark off")
        key("z", "The Cure")                    # nothing left to undo
        gone.append("The Cure")
        key("x", "The Smiths", "Less like The Cure")
        gone.append("The Smiths")
        key("d", "The Clash", "Dismissed The Smiths")
        gone.remove("The Smiths")
        key("z", "The Smiths", "")              # only the last decision comes back
        key("Shift+L", "The Clash", "More like The Smiths")
        key("k", "The Smiths")
        key("l", "The Smiths", "Removed like from The Smiths")
        key("j", "The Clash")
        key("b", "The Clash", "Saved The Clash")
        r.expect(p.locator(".ev-saved-tag").count() == 1, "the saved row says Saved")
        key("b", "The Clash", "Removed The Clash from Saved")
        key("s", "The Clash", "Link to The Clash copied")
        r.expect(p.evaluate("() => navigator.clipboard.readText()") == "https://open.spotify.com/search/The%20Clash", "s copied the artist's link")
        with r.ctx.expect_page() as tab:
            key("o", "The Clash")
        r.expect(tab.value.url == "https://open.spotify.com/search/The%20Clash" or r.blocked == ["https://open.spotify.com/search/The%20Clash"], f"o opens the artist's link in a new tab ({tab.value.url} {r.blocked})")
        tab.value.close()
        r.blocked = [u for u in r.blocked if u != "https://open.spotify.com/search/The%20Clash"]
        p.bring_to_front()

        # A held key rates once; three presses inside the 350 ms window rate one artist.
        r.ready()
        p.keyboard.down("l")
        p.keyboard.down("l")
        p.keyboard.up("l")
        see("The Kinks")
        r.ready()
        # The app reads the window from performance.now(): it stands still here, so a slow machine can't leave the window.
        p.evaluate("""async () => {      // twice at once, then once more as soon as the next artist is there
          const press = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL' }))
          const name = () => document.querySelector('.ev-focus .ev-card h2').textContent
          const from = name(), t = performance.now()
          performance.now = () => t
          try {
            press(); press()
            while (name() === from) await new Promise(requestAnimationFrame)
            press()
          } finally { delete performance.now } }""")
        see("The National")
        r.toast("More like The Kinks")

        # What must not react: Ctrl and Meta, an open sheet, an open dialog.
        n = len(r.sent())
        p.keyboard.press("Control+b")
        p.keyboard.press("Meta+l")
        key("?", "The National")
        r.focus("ev-feed ev-sheet > Close", "? opens the sheet")
        rows = p.locator(".ev-sheet-row dd").all_inner_texts()
        r.expect(len(rows) == 12, f"the sheet lists 12 lines ({len(rows)})")
        p.keyboard.press("l")
        key("?", "The National")
        r.until(lambda: p.locator("dialog[open]").count(), 0, "? closes the sheet")
        p.get_by_role("button", name="Keyboard shortcuts").click()
        r.focus("ev-feed ev-sheet > Close", "the rail's button opens it too")
        p.keyboard.press("Escape")
        r.until(lambda: p.evaluate(FOCUS).endswith("Keyboard shortcuts"), True, "Escape closes it and focus is back on the rail's button")
        head = p.locator(".ev-wander-ctl").get_by_role("button", name="Regenerate")
        head.focus()
        p.keyboard.press("Enter")
        r.focus("ev-feed ev-sheet ev-regen-dialog > Cancel", "Enter on Regenerate asks first")
        for k in "jlxdbz":
            p.keyboard.press(k)
        p.keyboard.press("Escape")
        r.focus("ev-wander-ctl > Regenerate", "Escape closes it")
        see("The National")
        r.expect(len(r.sent()) == n, f"none of those keys did anything: {r.sent()[n:]}")
        p.locator(".ev-queue-more").get_by_role("button", name="Regenerate").click()
        r.focus("ev-feed ev-sheet ev-regen-dialog > Cancel", "the button under the queue asks too")
        p.keyboard.press("Escape")
        r.focus("ev-queue-more > Regenerate", "Escape closes it")

        # The mouse on a queue row: the artwork selects and plays, the rest only selects.
        p.get_by_role("button", name="Play Radiohead").click()
        see("Radiohead")
        r.playing("Radiohead", what="a row's artwork")
        p.get_by_role("button", name="Pause Radiohead").click()
        r.silent("the same artwork again")
        p.get_by_role("button", name="Select The National").click()
        see("The National")
        r.silent("selecting a row")

        # V1: a rating or Undo never scrolls the queue, so the selected row can be out of sight; J and K do.
        p.set_viewport_size({"width": 1000, "height": 560})
        p.evaluate("() => document.activeElement.blur()")
        seen = """() => { const e = document.querySelector('.ev-rows > li[data-sel]').getBoundingClientRect(); return e.top >= -1 && e.bottom <= innerHeight + 1 }"""
        p.get_by_role("button", name="Select The Beatles").scroll_into_view_if_needed()
        p.get_by_role("button", name="Select The Beatles").click()
        see("The Beatles")
        path = ["The Beatles", "The Smiths", "The National", "Radiohead", "Portishead", "Massive Attack", "Talking Heads"]
        for a, b in zip(path, path[1:]):
            key("l", b, f"More like {a}")
        r.expect(p.evaluate(seen) is False, "V1: after ratings the selected row is out of sight")
        r.shot("selected-row-out-of-sight")
        key("j", "Cocteau Twins")
        r.until(lambda: p.evaluate(seen), True, "J brings its row into view")
        p.set_viewport_size({"width": DESKTOP[0], "height": DESKTOP[1]})

        # Leaving the Feed takes its keys, its toast and its Undo along; coming back brings one set of keys, not two.
        r.ready()
        key("l", "Slowdive", "More like Cocteau Twins")
        nav = p.get_by_role("navigation", name="Main")
        nav.get_by_role("link", name=re.compile("^History")).first.click()
        p.wait_for_url(at("/history"))
        left = time.monotonic()
        r.toast("")
        n = len(r.sent())
        r.ready()
        for k in "lxdbzj":
            p.keyboard.press(k)
        r.expect(len(r.sent()) == n and p.locator("dialog").count() == 0, f"on History the Feed's keys do nothing: {r.sent()[n:]}")
        # Back within a build's 30 s cooldown: the top-up is refused (429) and the Feed keeps its two. Set here because
        # onboarding's build failed with Last.fm down and gave its stamp back once its background part ended (#256), so
        # the top-up would run, and what it adds then depends on caches other journeys warmed. That path is a DB check.
        sql(f"update users set last_generated_at = now() where id = '{r.uid}'")
        back = time.monotonic()
        nav.get_by_role("link", name=re.compile("^Feed")).first.click()
        p.wait_for_url(at("/feed"))
        rows = lambda: p.evaluate(STATE)[3]
        r.until(rows, ["Talking Heads", "Slowdive"], "back on the Feed the two unrated artists are left")
        r.until(lambda: r.sent()[n:], ["POST recommendations/generate"], "so few that it asks for more in the background, once")
        r.ready()
        p.keyboard.press("?")          # two sets of keys would open and close it at once
        r.focus("ev-feed ev-sheet > Close", "? opens the sheet")
        p.keyboard.press("?")
        r.until(lambda: p.locator("dialog[open]").count(), 0, "? closes the sheet")

        # The new Feed reads the list for the first time 2.5 s after it opens; one that kept polling behind History would have before.
        r.until(lambda: len(r.polls(back)), lambda n: n > 0, "the Feed looks for new cards")
        r.expect(r.polls(back)[0] > 2 and len(r.polls(left)) == 1, f"the Feed that was left had stopped polling: reads {r.polls(left)} s after leaving it")

        # Regenerate from the keyboard: a fresh list from its top, focus back on the button, one step per key.
        head.focus()
        p.keyboard.press("Enter")
        r.focus("ev-feed ev-sheet ev-regen-dialog > Cancel", "Enter on Regenerate asks first")
        r.rebuild(FEED, rows, 2)
        r.focus("ev-wander-ctl > Regenerate", "after Regenerate, on the new header's button")
        fresh = rows()
        selected = lambda: p.evaluate(STATE)[:3]
        r.until(selected, [fresh[0], fresh[0], 0], "the first new artist is selected")
        r.ready()
        p.keyboard.press("j")
        r.until(selected, [fresh[1], fresh[1], 1], "J goes one artist on")
        r.ready()
        p.keyboard.press("l")
        r.until(selected, [fresh[2], fresh[2], 2], "L rates it and goes on")
        r.toast(f"More like {fresh[1]}")
        want = {**{a: "thumbs_up seen" for a in [*path[:-1], "The Clash", "The Kinks", "Cocteau Twins", fresh[1]]}, "The Cure": "thumbs_down seen"}
        r.until(r.db, want, "DB: every artist ends as the person left it")
        up = lambda a: f"POST feedback {a} thumbs_up"
        return r.done([up("The Cure"), "DELETE feedback/The Cure", "DELETE dismiss/The Cure", "POST feedback The Cure thumbs_down", "POST feedback The Smiths skip",
                       "DELETE dismiss/The Smiths", up("The Smiths"), "DELETE feedback/The Smiths", "POST saves The Clash", "DELETE saves The Clash", up("The Clash"), up("The Kinks"),
                       *map(up, path[:-1]), up("Cocteau Twins"), "POST recommendations/generate", GENERATE, up(fresh[1])],
                      allow=(jp.GEN_429,))     # the background ask can fall inside the cooldown that leaving onboarding started



def feed_offline():
    """Feed without a network: a rating, a save, an Undo and a Regenerate that fail put things back and say so; then a failed read after Regenerate keeps the old cards (features/feed.md)."""
    with F(f"feed-offline-{STAMP}") as r:
        p = r.page
        loading = set()
        chunk = lambda q: "/_next/static/" in q.url
        p.on("request", lambda q: chunk(q) and loading.add(q))
        for done in ("requestfinished", "requestfailed"):
            p.on(done, lambda q: loading.discard(q))
        r.open_feed("offline")
        # The poll that opening the Feed started fails three times and gives up, so what fills the Feed at the end is Regenerate's own.
        broken = lambda route: route.fulfill(status=500, body="{}") if route.request.method == "GET" else route.fallback()
        p.route("**/api/recommendations", broken)
        opened = time.monotonic()
        pane = p.get_by_role("region", name="Selected artist")
        rows = lambda: p.locator(jp.QUEUE).evaluate_all("els => els.map(e => e.getAttribute('aria-label').slice(7))")
        liked = lambda: p.locator(".ev-row[data-liked] .ev-row-name-t").all_inner_texts()
        see = lambda name: r.until(lambda: pane.get_by_role("heading", level=2).inner_text(), name, f"{name} is in the pane")

        def press(button):
            r.ready()
            pane.get_by_role("button", name=button, exact=True).click()

        see("The Beatles")
        # The other two layouts' code is fetched while the browser is idle; wait for that, so the resize below can need no network.
        p.wait_for_load_state("load")
        p.evaluate("() => new Promise(r => requestIdleCallback(() => requestIdleCallback(r)))")
        r.until(lambda: len(loading), 0, "every script the page asked for has arrived")
        r.ctx.set_offline(True)

        press("More like this")
        r.toast("Couldn't save feedback. Try again.")            # "More like The Beatles", with its Undo, went with the rating
        see("The Cure")                                           # the selection has moved on and stays there
        r.expect(liked() == [], "the like is taken back")
        r.ready()
        p.keyboard.press("z")
        see("The Cure")
        r.expect(len(r.sent()) == 1, f"and nothing is left to undo: {r.sent()}")
        press("Dismiss this artist")
        see("The Smiths")
        r.until(rows, FEED, "a dismissal that fails puts the row back in its place")
        press("Save for later")
        r.until(r.toasts, lambda t: "Couldn't save. Try again." in t and "Saved The Smiths" not in t, "the failed save says so, and its own toast is gone")
        r.expect(pane.get_by_role("button", name="Save for later").get_attribute("aria-pressed") == "false", "the button is back to Save")

        # Resizing needs no network.
        p.set_viewport_size({"width": TABLET[0], "height": TABLET[1]})
        r.until(lambda: p.locator(".ev-m-stage article h2").all_inner_texts(), ["The Smiths"], "offline, the tablet layout still opens")
        p.set_viewport_size({"width": PHONE[0], "height": PHONE[1]})
        r.until(lambda: p.evaluate(PHONE_AT), ["The Smiths", 2], "and the phone layout")
        p.set_viewport_size({"width": DESKTOP[0], "height": DESKTOP[1]})
        see("The Smiths")

        # A Regenerate that never reaches the server keeps the Feed.
        head = p.locator(".ev-wander-ctl").get_by_role("button", name="Regenerate")
        head.click()
        p.get_by_role("dialog").get_by_role("button", name="Yes, regenerate").click()
        r.until(r.toasts, lambda t: "Lost the connection. Looking for your new Feed." in t, "a failed Regenerate says so, in plain words")
        r.until(lambda: head.get_attribute("aria-disabled"), None, "its button is usable again")
        r.expect(rows() == FEED, f"every card is still there: {rows()}")
        r.focus("ev-wander-ctl > Regenerate", "after the failure")
        r.shot("offline")
        r.expect(r.db() == {}, f"DB: nothing was stored: {r.db()}")

        # Online again the same buttons work; an Undo that fails keeps the like.
        r.ctx.set_offline(False)
        press("More like this")
        see("The Clash")
        r.until(r.db, {"The Smiths": "thumbs_up seen"}, "online again the like is stored")
        r.ctx.set_offline(True)
        r.ready()
        p.keyboard.press("z")
        r.until(r.toasts, lambda t: "Couldn't undo. Try again." in t, "a failed Undo says so")
        see("The Smiths")
        r.until(liked, ["The Smiths"], "and the like is back")
        r.ctx.set_offline(False)
        press("Liked")
        r.until(liked, [], "taking the like back works again")
        r.until(r.db, {"The Smiths": "seen"}, "DB: the like is gone")

        # V9 (#327): Regenerate works but reading the new list fails, with nothing rated: the old cards stay until the new ones arrive.
        r.until(lambda: len(r.polls(opened)), 3, "the first poll has given up")
        p.unroute("**/api/recommendations", broken)
        cut = lambda route: route.abort("internetdisconnected") if route.request.method == "GET" else route.fallback()
        p.route("**/api/recommendations", cut)
        head.click()

        def kept():
            since = time.monotonic()
            r.until(lambda: len(r.polls(since)), lambda n: n >= 2, "V9: Regenerate's own read of the new list fails, and so does the next poll", timeout=40)
            r.expect(rows() == FEED, f"V9: every old card is still there: {rows()}")
            heading = pane.get_by_role("heading", level=2).inner_text()
            r.expect(heading in FEED, f"V9: the pane still shows an old artist: {heading!r}")
            r.shot("v9-kept")
            p.unroute("**/api/recommendations", cut)
        r.rebuild(FEED, rows, 12, between=kept)
        r.until(lambda: pane.get_by_role("heading", level=2).inner_text(), rows()[0], "then the poll brings the new cards, the first one selected")
        failed = ["POST feedback The Beatles thumbs_up", "POST feedback The Cure skip", "POST saves The Smiths", GENERATE]
        return r.done([*failed, "POST feedback The Smiths thumbs_up", "DELETE feedback/The Smiths", "DELETE feedback/The Smiths", GENERATE], allow=(OFFLINE, POLL_500))


def feed_regenerate_edges():
    """Regenerate when the answer is lost on the way (the server finished) and when it finds nothing: plain words, the new Feed picked up, rated cards kept (features/feed.md)."""
    with F(f"feed-regen-edges-{STAMP}") as r:
        p = r.page
        r.open_feed("regen")
        rows = lambda: p.locator(jp.QUEUE).evaluate_all("els => els.map(e => e.getAttribute('aria-label').slice(7))")
        pane = p.get_by_role("region", name="Selected artist")
        head = p.locator(".ev-wander-ctl").get_by_role("button", name="Regenerate")
        generate = "**/api/recommendations/generate*"

        # The request reaches the server and it finishes, but the answer never comes back: no "Failed to fetch", and the new Feed shows without a reload.
        def lost(route):
            route.fetch()
            route.abort("connectionreset")
        p.route(generate, lost)
        # A rating's Undo toast, held up by the mouse resting on it (sonner pauses it), goes with the cards it could undo.
        r.ready()
        pane.get_by_role("button", name="More like this", exact=True).click()
        r.toast(f"More like {FEED[0]}")
        r.until(lambda: p.locator("[data-sonner-toast]").evaluate("e => e.getBoundingClientRect().bottom <= innerHeight && getComputedStyle(e).transform"), lambda v: v in ("none", "matrix(1, 0, 0, 1, 0, 0)"), "the toast has slid into place")
        box = p.locator("[data-sonner-toast]").bounding_box()
        x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
        p.mouse.move(x, y)
        head.focus()
        p.keyboard.press("Enter")
        # The modal dialog covers the toast (its timer runs again); once it closes, the mouse moves on the toast again.
        r.rebuild(FEED, rows, 11, keys=True, between=lambda: p.mouse.move(x + 2, y))
        r.until(r.toasts, lambda t: "Lost the connection. Looking for your new Feed." in t and not any("Failed to fetch" in x for x in t), "a lost answer says so in plain words")
        r.expect(not any("More like" in t for t in r.toasts()), f"the swap took the old Undo toast away: {r.toasts()}")
        r.until(lambda: head.get_attribute("aria-disabled"), None, "its button is usable again")
        p.unroute(generate, lost)

        # Nothing new: the server keeps the old queue, so the Feed keeps every card, the rated one too, and says so.
        r.ready()
        pane.get_by_role("button", name="More like this", exact=True).click()
        liked = lambda: p.locator(".ev-row[data-liked] .ev-row-name-t").all_inner_texts()
        r.until(liked, lambda v: len(v) == 1, "one card is rated")
        before = rows()
        empty = lambda route: route.fulfill(status=200, content_type="application/json", body='{"success":true,"count":0,"pending":false}') if route.request.method == "POST" else route.fallback()
        p.route(generate, empty)
        head.click()
        p.get_by_role("dialog").get_by_role("button", name="Yes, regenerate").click()
        r.until(r.toasts, lambda t: "No new artists found. Try adding genres or artists in Settings." in t, "a Regenerate that finds nothing says so")
        r.expect(rows() == before and len(liked()) == 1, f"every card is still there, the rated one too: {rows()}")
        r.shot("regen-empty")
        p.unroute(generate, empty)
        first = before[0]
        return r.done([f"POST feedback {FEED[0]} thumbs_up", GENERATE, f"POST feedback {first} thumbs_up", GENERATE], allow=("net::ERR_CONNECTION_RESET",))


FEED_JOURNEYS = {"feed-phone": feed_phone, "feed-tablet": feed_tablet, "feed-keys": feed_keys, "feed-offline": feed_offline, "feed-regenerate-edges": feed_regenerate_edges}
