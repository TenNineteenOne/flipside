"""Promise journeys (#287): what a person sees and what is in the database, never internal functions.

They need the stack launched with the fake services:  FV_FAKES=1 .claude/skills/verify-flipside/scripts/fv launch
Last.fm, stats.fm, iTunes and Deezer then answer from fakes/ (iTunes and Deezer: real recorded answers;
Last.fm and stats.fm: hand-shaped, see fakes/world.mjs). Nothing here reads engine code, so a rewrite of
lib/recommendation/engine.ts must keep them green.

Scaffolding the journeys use, besides the real UI: SQL to clear the 30 s generate cooldown between
Regenerates and (in two journeys) to empty a cache so the fake's mode is what the app meets; the fake's
control door (/__mode) to make iTunes answer 429 or Last.fm 500; Playwright routing at the browser edge to
serve a local audio clip for the CDN hosts and a blank image for artwork.
"""
import io
import json
import math
import re
import struct
import sys
import time
import urllib.request
import wave
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from fvdrive import DESKTOP, HOME, Run, at, sql  # noqa: E402

FAKE = "http://127.0.0.1:54340"
STAMP = time.strftime("%H%M%S")
_n = [0]
QUEUE = 'ul[aria-label="Artist queue"] li:not([data-leaving]) .ev-row-select'
GENRE_OF = {}  # filled from fakes/world.mjs by cluster_names()

# ---- the fake world, read from the same file the fake serves (node prints it as JSON)
def _world():
    import subprocess
    here = Path(__file__).resolve().parent.parent / "fakes"
    out = subprocess.run(["node", "-e", f"import('{here}/world.mjs').then(w=>console.log(JSON.stringify({{clusters:w.CLUSTERS,donor:w.DONOR,profiles:w.PROFILES}})))"], capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


_W = _world()
CLUSTERS = _W["clusters"]
PROFILES = _W["profiles"]
DONOR = {CLUSTERS["IR"][int(i)]: c for i, c in _W["donor"].items()}  # indie-rock artist -> the style a save or like of it opens up
CLUSTER_OF = {n: c for c, names in CLUSTERS.items() for n in names}


def count_in(names, *clusters, minus=()):
    return sum(1 for n in names if CLUSTER_OF.get(n) in clusters and n not in minus)


# ---- fake control door
def fake(path, body=None):
    req = urllib.request.Request(FAKE + path, data=None if body is None else json.dumps(body).encode(), method="GET" if body is None else "POST")
    with urllib.request.urlopen(req, timeout=5) as res:
        return json.loads(res.read())


def fake_ready():
    try:
        fake("/__state")
    except Exception as e:
        raise RuntimeError(f"fake services not running ({e}). Launch the stack with: FV_FAKES=1 fv launch") from e


# ---- browser edge: audio clip, blank artwork, nothing else leaves the machine
def _wav(seconds=20, rate=8000):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(b"".join(struct.pack("<h", int(6000 * math.sin(2 * math.pi * 440 * i / rate))) for i in range(seconds * rate)))
    return buf.getvalue()


WAV = _wav()
_REC = Path(__file__).resolve().parent.parent / "fakes/recorded"
ITUNES_CLIPS = set(re.findall(r'"previewUrl":"([^"]+)"', (_REC / "itunes.json").read_text()))   # the only iTunes links that exist
DEEZER_CLIPS = {k.rsplit("/", 1)[1]: v["preview"].split("?")[0] for k, v in json.loads((_REC / "deezer.json").read_text()).items() if k.startswith("/track/") and v.get("preview")}
PNG = bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082")
AUDIO_JS = "(() => { const A = window.Audio; window.__audios = []; window.Audio = function (...a) { const e = new A(...a); window.__audios.push(e); return e }; window.Audio.prototype = A.prototype })()"


class P(Run):
    """Run plus: audio elements recorded, CDN hosts answered locally, every other outside host refused and listed."""

    def __enter__(self):
        super().__enter__()
        fake_ready()
        fake("/__reset", {})
        self.blocked, self.served, self.deezer_redirects = [], [], []
        self.ctx.add_init_script(AUDIO_JS)
        self.ctx.route(re.compile(r"^https?://"), self._outside)
        return self

    def _wav(self, route, q):
        rng = re.match(r"bytes=(\d+)-(\d*)", q.headers.get("range", ""))
        head = {"content-type": "audio/wav", "access-control-allow-origin": "*", "accept-ranges": "bytes"}
        if rng:
            a, b = int(rng[1]), int(rng[2] or len(WAV) - 1)
            return route.fulfill(status=206, body=WAV[a:b + 1], headers={**head, "content-range": f"bytes {a}-{b}/{len(WAV)}"})
        return route.fulfill(status=200, body=WAV, headers=head)

    def _outside(self, route):
        q = route.request
        if re.match(r"^https?://(localhost|127\.0\.0\.1)[:/]", q.url):
            if "/api/preview/deezer/" not in q.url:
                return route.continue_()
            # The real route answers; its redirect to the Deezer CDN is checked here and the CDN's clip is served
            # locally (Playwright cannot intercept the redirect's second hop, so it would go out to the internet).
            res = route.fetch(max_redirects=0)
            loc = res.headers.get("location", "")
            self.deezer_redirects.append((res.status, loc))
            if res.status == 302 and loc.split("?")[0] == DEEZER_CLIPS.get(q.url.rsplit("/", 1)[1]):   # that track's recorded clip, nothing else
                return self._wav(route, q)
            if res.status == 302:   # a link that is not that track's recorded clip never reaches the network
                self.blocked.append(loc)
                return route.abort()
            return route.fulfill(response=res)
        if q.resource_type == "media" and q.url in ITUNES_CLIPS:
            self.served.append(q.url)
            return self._wav(route, q)
        if q.resource_type == "image":
            return route.fulfill(status=200, body=PNG, headers={"content-type": "image/png", "access-control-allow-origin": "*"})
        self.blocked.append(q.url)
        route.abort()

    def finish(self, allow=()):
        """The journey's last line: nothing left the machine, the fake saw nothing it could not answer, no console errors."""
        st = fake("/__state")
        self.note("fake services", json.dumps(st))
        self.expect(not self.blocked, f"no outside host was reached from the browser: {self.blocked[:3]}")
        self.expect(not st["unknown"] and not st["standIns"], f"every service request was in the recorded world: {(st['unknown'] + st['standIns'])[:3]}")
        return self.passed(allow=allow)


# ---- page helpers
def names(r):
    return r.page.eval_on_selector_all(QUEUE, "els => els.map(e => e.getAttribute('aria-label').slice(7))")


def wait_names(r, at_least=20, timeout=90, differ_from=None):
    """Poll the queue until it has `at_least` artists (and, if given, none of `differ_from` is the whole list)."""
    end, got = time.time() + timeout, []
    while time.time() < end:
        got = names(r)
        if len(got) >= at_least and (differ_from is None or set(got) != set(differ_from)):
            return got
        r.page.wait_for_timeout(500)
    return got


def pick_artists(r, picks):
    p = r.page
    p.get_by_role("button", name=re.compile("^Artists I like")).click()
    for a in picks:
        p.get_by_placeholder("Search artists…").fill(a)
        p.get_by_role("button", name=re.compile(f"^{re.escape(a)}")).first.click()


def start_feed(r, tag, picks):
    """Sign up, pick artists, Get started. Returns (username, user id, seconds from Get started to the first card, names)."""
    _n[0] += 1
    p, name = r.page, f"p-{tag}-{STAMP}-{_n[0]}"
    r.sign_up(name)
    uid = re.search(r'"id":"([0-9a-f-]+)"', sql("select id from users order by created_at desc limit 1")).group(1)
    r.note("account", f"username={name} id={uid}")
    pick_artists(r, picks)
    go = p.get_by_role("button", name="Get started")
    t0 = time.time()
    go.click()
    p.wait_for_url(at("/feed"), timeout=20000)
    try:
        p.locator(QUEUE).first.wait_for(timeout=60000)
    except Exception:
        pass   # no card at all: the journey's own checks report an empty Feed
    first = time.time() - t0
    got = wait_names(r)
    r.full_s = time.time() - t0
    return name, uid, first, got


def regenerate(r, uid, old):
    """Press Regenerate for real (the 30 s cooldown is cleared in SQL first) and wait for a new full Feed. The unseen rows are
    counted from the press on: the old Feed must stay until the new one is there, so the count never reaches 0 (M1)."""
    p = r.page
    sql(f"update users set last_generated_at = null where id = '{uid}'")
    p.get_by_role("button", name="Regenerate").first.click()
    yes = p.get_by_role("button", name="Yes, regenerate")
    try:
        yes.wait_for(timeout=2500)
        yes.click()
    except Exception:
        pass
    low, got, end = 10**6, [], time.time() + 90
    while time.time() < end:
        low = min(low, unseen(uid))
        got = names(r)
        if len(got) >= FEED_SIZE and set(got) != set(old):
            break
        p.wait_for_timeout(150)
    r.expect(low > 0, f"Regenerate keeps the old Feed in the database until the new one is there (fewest unseen rows seen: {low})")
    return got


def decide(r, artist, button):
    """Select an artist in the queue and press one of More like this / Less like this / Save for later."""
    p = r.page
    p.get_by_role("list", name="Artist queue").get_by_role("button", name=f"Select {artist}").click()
    pane = p.get_by_role("region", name="Selected artist")
    pane.get_by_role("heading", name=artist).wait_for()
    p.wait_for_timeout(450)  # the Feed ignores a second advancing decision within 350 ms
    url = "/api/saves" if button == "Save for later" else "/api/feedback"
    with p.expect_response(lambda s: url in s.url and s.request.method == "POST") as resp:
        pane.get_by_role("button", name=button).click()
    assert resp.value.ok, f"{button} on {artist} answered {resp.value.status}"


# ---- the promises ---------------------------------------------------------------------------
# On the 429 line: onboarding's generate and the empty Feed's loader both ask; the second gets the cooldown 429 by design.
GEN_429 = "429 (Too Many Requests)  (https://localhost:3947/api/recommendations/generate)"
PICKS = ["Built to Spill", "Pavement", "Modest Mouse"]          # three indie-rock artists
FIRST_CARD_LIMIT_S = 5       # measured 1.4 to 2.0 s warm, 4.5 s on the first build after launch
FULL_FEED_LIMIT_S = 15
MAX_ITUNES, MAX_LASTFM = 40, 80
FEED_SIZE = 20


def unseen(uid):
    out = sql(f"select count(*)::int as n from recommendation_cache where user_id = '{uid}' and seen_at is null and skip_at is null and expires_at > now()")
    return int(re.search(r'"n":(\d+)', out).group(1))


def first_feed():
    """A first Feed shows its first card within a time limit and fills to 20 different artists (#287)."""
    with P(f"promise-first-feed-{STAMP}") as r:
        sql("delete from lastfm_cache")             # a cold build: nothing cached from an earlier journey
        sql("delete from artist_tracks_cache")
        _, uid, first, got = start_feed(r, "first", PICKS)
        r.note("timing", f"Get started -> first card {first:.1f}s; cards after fill: {len(got)}")
        r.shot("first-feed")
        r.expect(first <= FIRST_CARD_LIMIT_S, f"first card within {FIRST_CARD_LIMIT_S}s of Get started (took {first:.1f}s)")
        r.expect(r.full_s <= FULL_FEED_LIMIT_S, f"all {len(got)} cards within {FULL_FEED_LIMIT_S}s of Get started (took {r.full_s:.1f}s)")
        st = fake("/__state")
        r.note("fake request counts", json.dumps(st["counts"]))
        r.expect(st["counts"]["itunes"] <= MAX_ITUNES and st["counts"]["lastfm"] <= MAX_LASTFM, f"a first Feed asks iTunes {st['counts']['itunes']} times (at most {MAX_ITUNES}) and Last.fm {st['counts']['lastfm']} times (at most {MAX_LASTFM})")
        r.expect(len(got) == FEED_SIZE, f"the Feed fills to {FEED_SIZE} cards (got {len(got)})")
        r.expect(len(set(got)) == len(got) and not set(got) & set(PICKS), "no artist twice, and none of the three picked artists is recommended back")
        r.expect(unseen(uid) == len(got), f"DB: {unseen(uid)} unseen recommendation rows match the {len(got)} cards on screen")
        return r.finish(allow=(GEN_429,))


def _plays(r, artist):
    """Press the row's art button and report (advanced, host the audio really loaded from)."""
    p = r.page
    last = "(() => { const a = window.__audios[window.__audios.length - 1]; return a && { t: a.currentTime, paused: a.paused, src: a.currentSrc } })()"
    before = (p.evaluate(last) or {}).get("src")
    p.get_by_role("list", name="Artist queue").get_by_role("button", name=f"Play {artist}", exact=True).click()
    end, s = time.time() + 8, None
    while time.time() < end:
        s = p.evaluate(last)
        if s and s["t"] > 0.3 and s["src"] != before:   # this card's own clip got past 0.3 s
            return True, s["src"]
        p.wait_for_timeout(200)
    r.note(f"not playing: {artist}", f"state={s} last route answers={r.deezer_redirects[-3:]}")
    return False, (s or {}).get("src")


# promise-itunes-429 opens the app's iTunes breaker (lib/music-provider/itunes.ts: 60 s cooldown) in the running app.
# It stamps this file (in the stack's run dir, so a fresh stack has none); promise-plays waits out the cooldown,
# or every card would play from Deezer.
ITUNES_TRIPPED = HOME / "run" / "itunes-breaker-tripped"
ITUNES_COOLDOWN_S = 65


def previews_play():
    """Every card on screen has a preview that really plays, Deezer-backed cards included (#287)."""
    if ITUNES_TRIPPED.exists():
        time.sleep(max(0, ITUNES_TRIPPED.stat().st_mtime + ITUNES_COOLDOWN_S - time.time()))
    with P(f"promise-plays-{STAMP}") as r:
        sql("delete from artist_tracks_cache")   # every link comes from the fake's answer, none from an earlier journey
        _, uid, _, got = start_feed(r, "plays", PICKS)
        r.expect(len(got) == FEED_SIZE, f"the Feed has {FEED_SIZE} cards (got {len(got)})")
        res = {a: _plays(r, a) for a in got}
        bad = [a for a, (ok, _) in res.items() if not ok]
        r.note("preview sources", json.dumps({a: s for a, (_, s) in res.items()}, indent=1))
        r.expect(not bad, f"every card's preview really plays (audio currentTime advances): not playing {bad}")
        d = [a for a, (_, s) in res.items() if s and "/api/preview/deezer/" in s]
        r.expect(len(d) >= 1, f"{len(d)} of {len(got)} cards played from Deezer (through /api/preview/deezer, which redirected to the Deezer CDN: {len(r.deezer_redirects)} redirects seen)")
        r.expect(len(d) < len(got), "and the rest played from iTunes")
        r.expect(r.page.get_by_text("Couldn't play this preview").count() == 0, "no playback error toast")
        r.shot("after-playing")
        return r.finish(allow=(GEN_429,))


def _clusters_line(got):
    return ", ".join(f"{c}={count_in(got, c)}" for c in CLUSTERS)


def save_like_next_feed():
    """A save changes the next Feed; so does a like: the artists they lead to show up (#287)."""
    with P(f"promise-save-like-{STAMP}") as r:
        _, uid, _, f1 = start_feed(r, "savelike", PICKS)
        leads = [a for a in f1 if a in DONOR]      # indie-rock artists whose own similar list leads to another style
        r.note("feed 1", f"{f1}\n{_clusters_line(f1)}\nartists in Feed 1 that lead elsewhere: { {a: DONOR[a] for a in leads} }")
        r.expect(len(f1) == FEED_SIZE and len(leads) >= 2, f"Feed 1 has {FEED_SIZE} cards, two of them artists that lead to another style ({leads})")
        saved, liked = leads[0], leads[1]
        sc, lc = DONOR[saved], DONOR[liked]
        r.expect(count_in(f1, sc, lc) == 0, f"Feed 1 holds nothing of the two styles they lead to ({sc}, {lc})")
        decide(r, saved, "Save for later")
        decide(r, liked, "More like this")
        r.expect('"n":1' in sql(f"select count(*)::int as n from saves s join artists a on a.id = s.artist_id where s.user_id = '{uid}' and a.name = '{saved}'"), "DB: the save is stored")
        r.expect('"n":1' in sql(f"select count(*)::int as n from feedback f join artists a on a.id = f.artist_id where f.user_id = '{uid}' and a.name = '{liked}' and f.signal = 'thumbs_up'"), "DB: the like is stored")
        f2 = regenerate(r, uid, f1)
        r.note("feed 2", f"{f2}\n{_clusters_line(f2)}")
        r.shot("feed-2")
        r.expect(len(f2) == FEED_SIZE, f"Feed 2 has {FEED_SIZE} cards (got {len(f2)})")
        r.expect(saved not in f2 and liked not in f2, "the saved and the liked artist are not recommended back")
        r.expect(count_in(f2, sc) >= 2, f"the save changed the next Feed: {count_in(f2, sc)} artists of the style {saved} leads to ({sc}) now show (none before; at least 2)")
        r.expect(count_in(f2, lc) >= 1, f"the like changed the next Feed: {count_in(f2, lc)} artists of the style {liked} leads to ({lc}) now show (none before; at least 1)")
        return r.finish(allow=(GEN_429,))


LESS_FEEDS, LESS_MAX = 5, 15
PASS_PICKS = ["Slowdive", "Fleet Foxes", "Built to Spill"]  # shoegaze, folk, indie rock: three styles, so Feed 2 has somewhere else to go


def less_like_this():
    """"Less like this" gives fewer artists like the ones passed on in the next Feed (#287)."""
    with P(f"promise-less-{STAMP}") as r:
        _, uid, _, f1 = start_feed(r, "less", PASS_PICKS)
        sg = [a for a in f1 if CLUSTER_OF.get(a) == "SG"]
        r.note("feed 1", f"{f1}\n{_clusters_line(f1)}")
        r.expect(len(sg) >= 5, f"Feed 1 has at least 5 shoegaze artists (has {len(sg)})")
        passed = sg[:4]
        for a in passed:
            decide(r, a, "Less like this")
        r.expect('"n":4' in sql(f"select count(*)::int as n from feedback f where f.user_id = '{uid}' and f.signal = 'thumbs_down'"), "DB: four thumbs_down rows")
        feeds, prev = [], f1
        for i in range(2, 2 + LESS_FEEDS):   # several Regenerates: one Feed is too small a sample, the engine shuffles
            prev = regenerate(r, uid, prev)
            feeds.append(prev)
            r.note(f"feed {i}", f"{prev}\n{_clusters_line(prev)}")
        r.shot("feed-last")
        r.expect(all(len(f) == FEED_SIZE for f in feeds), f"every new Feed has {FEED_SIZE} cards ({[len(f) for f in feeds]})")
        r.expect(not set(passed) & {a for f in feeds for a in f}, "the four passed artists never come back")
        counts = [count_in(f, "SG") for f in feeds]
        r.expect(sum(counts) <= LESS_MAX, f"fewer artists like the passed ones: shoegaze artists in the next {LESS_FEEDS} Feeds {counts}, together at most {LESS_MAX} (Feed 1 had {len(sg)}; see the PR for healthy and broken runs)")
        return r.finish(allow=(GEN_429,))


def _goto_feed(r):
    r.page.goto(r.url("/feed"))
    return wait_names(r, at_least=1, timeout=15)   # an emptied Feed is a result to report, not a timeout


def _patches(r):
    return [x for x in r.requests if x.startswith("PATCH") and "/api/settings" in x]


def settings_keep_feed():
    """Opening Settings, and changing a setting (How famous?, music platform, a source), never empties the Feed (#287)."""
    with P(f"promise-settings-{STAMP}") as r:
        p = r.page
        _, uid, _, f1 = start_feed(r, "settings", PICKS)
        r.expect(len(f1) == FEED_SIZE, f"a Feed of {FEED_SIZE} to start with (got {len(f1)})")
        p.goto(r.url("/settings"))
        p.get_by_label("How famous?").wait_for()
        back = _goto_feed(r)
        r.expect(set(back) == set(f1), f"after opening Settings and coming back, the same {len(f1)} cards are there (got {len(back)})")

        p.goto(r.url("/settings"))
        slider = p.get_by_label("How famous?")
        slider.wait_for()
        n = len(_patches(r))
        slider.focus()
        slider.press("ArrowRight")
        slider.press("ArrowRight")
        p.wait_for_timeout(1500)  # the slider saves 400 ms after its last change
        r.expect(len(_patches(r)) > n, "the slider change was saved (PATCH /api/settings)")
        r.expect('"fame_level":4' in sql(f"select fame_level from users where id = '{uid}'"), "DB: fame_level is 4 (Anything goes)")
        back = _goto_feed(r)
        r.expect(set(back) == set(f1) and unseen(uid) == len(f1), f"after changing How famous?, the Feed still has its {len(f1)} cards ({len(back)} on screen, {unseen(uid)} unseen in the DB)")

        p.goto(r.url("/settings"))
        p.get_by_role("radiogroup", name="Preferred music platform").wait_for()
        n = len(_patches(r))
        p.get_by_role("radiogroup", name="Preferred music platform").get_by_role("radio").nth(1).click()
        p.wait_for_timeout(1500)
        r.expect(len(_patches(r)) > n, "the music platform change was saved (PATCH /api/settings)")
        back = _goto_feed(r)
        r.expect(set(back) == set(f1) and unseen(uid) == len(f1), f"after changing the music platform, the Feed still has its {len(f1)} cards ({len(back)} on screen)")

        p.goto(r.url("/settings"))
        field = p.get_by_role("textbox", name="stats.fm username")
        field.fill("fixture-streamer")
        field.press("Enter")
        p.get_by_text(re.compile(r"connected · @fixture-streamer")).wait_for(timeout=15000)
        back = _goto_feed(r)
        r.expect(set(back) == set(f1) and unseen(uid) == len(f1), f"after connecting stats.fm, the Feed still has its {len(f1)} cards ({len(back)} on screen)")
        r.shot("feed-after-settings")
        return r.finish(allow=(GEN_429,))


def settings_genres_keep_feed():
    """Picking a genre in Settings leaves the Feed as it is; the next Regenerate uses the new genre (#287, #294)."""
    listed = lambda uid: sql(f"select feed_artist_ids from users where id = '{uid}'")
    with P(f"promise-settings-genres-{STAMP}") as r:
        p = r.page
        _, uid, _, f1 = start_feed(r, "genres", PICKS)
        r.expect(len(f1) == FEED_SIZE and count_in(f1, "JZ") == 0, f"a Feed of {FEED_SIZE} without jazz to start with (got {len(f1)}, {_clusters_line(f1)})")
        before, order = listed(uid), _goto_feed(r)   # the order a fresh load shows
        fake("/__mode", {"tag:bebop": "JZ"})         # in this journey only, bebop's top artists are the jazz island
        sql("delete from lastfm_cache")              # a far pick may have asked for bebop already
        try:
            p.goto(r.url("/settings"))
            p.get_by_role("button", name=re.compile("^Genres")).click()
            p.get_by_placeholder("Search genres").fill("bebop")
            row = p.get_by_role("button", name=re.compile("^Bebop", re.I)).first
            row.wait_for(timeout=15000)
            with p.expect_response(lambda s: "/api/settings" in s.url and s.request.method == "PATCH") as saved:
                row.click()
            r.expect(saved.value.ok and "bebop" in sql(f"select selected_genres from users where id = '{uid}'"), "DB: the genre is saved")
            n = unseen(uid)
            r.expect(n == len(f1) and listed(uid) == before, f"after picking a genre, the {len(f1)} unseen cards and the saved list are untouched (DB has {n} unseen)")
            back = _goto_feed(r)
            r.shot("feed-after-genre")
            r.expect(back == order, f"the Feed shows the same {len(order)} cards in the same order ({len(back)} on screen)")
            f2 = regenerate(r, uid, f1)
            r.note("feed 1 / feed 2", f"{f1}\n{_clusters_line(f1)}\n{f2}\n{_clusters_line(f2)}")
            r.shot("feed-2")
            r.expect(len(f2) == FEED_SIZE, f"Feed 2 has {FEED_SIZE} cards (got {len(f2)})")
            r.expect(count_in(f2, "JZ") >= 2, f"the next Regenerate uses the new genre: {count_in(f2, 'JZ')} jazz artists now show (none before; at least 2)")
        finally:
            sql("delete from lastfm_cache")          # the jazz answer for bebop must not reach a later journey
        return r.finish(allow=(GEN_429,))


def _history(source, tag, user, played_cluster, old_cluster, label):
    with P(f"promise-history-{tag}-{STAMP}") as r:
        p = r.page
        _, uid, _, f1 = start_feed(r, tag, PICKS)
        known = {n for n, _ in PROFILES[user]["current"] + PROFILES[user]["old"]}   # every artist the profile has plays of
        p.goto(r.url("/settings"))
        field = p.get_by_role("textbox", name=f"{label} username")
        field.fill(user)
        field.press("Enter")
        p.get_by_text(re.compile(rf"connected · @{user} · \d+ artists")).wait_for(timeout=20000)
        r.shot("connected")
        r.expect(True, f"{label} connected: status line shows the artist count")
        # M2: wipe what the connect stored; only Sync now can bring it back
        sql(f"delete from listened_artists where user_id = '{uid}' and source = '{source}'")
        sql(f"update users set {source}_taste = null where id = '{uid}'")
        sql(f"update users set last_accumulated_{source}_at = null where id = '{uid}'")
        p.get_by_role("button", name="Sync now").nth(0 if source == "lastfm" else 1).click()
        p.get_by_text(f"{label} sync complete").wait_for(timeout=20000)
        r.expect(True, f"Sync now: toast '{label} sync complete'")
        listened = sql(f"select count(*)::int as n from listened_artists where user_id = '{uid}' and source = '{source}'")
        r.note("listened_artists", listened)
        r.expect(not listened.count('"n":0'), "DB: Sync now stored the played artists again (listened_artists)")
        r.expect('"t":true' in sql(f"select ({source}_taste is not null) as t from users where id = '{uid}'"), f"DB: Sync now stored the taste again (users.{source}_taste)")
        p.goto(r.url("/feed"))
        p.locator(QUEUE).first.wait_for(timeout=30000)
        f2 = regenerate(r, uid, f1)
        r.note("feed 1 / feed 2", f"{f1}\n{_clusters_line(f1)}\n{f2}\n{_clusters_line(f2)}")
        r.shot("feed-2")
        r.expect(len(f2) == FEED_SIZE, f"Feed 2 has {FEED_SIZE} cards (got {len(f2)})")
        r.expect(not known & set(f2), f"artists already played are hidden: {sorted(known & set(f2))}")
        a1, a2 = count_in(f1, played_cluster), count_in(f2, played_cluster, minus=known)
        r.expect(a2 >= 6 and a2 >= a1 + 4, f"the Feed starts from what is played this year: {played_cluster} artists {a1} -> {a2} (at least 6, and 4 more)")
        o2 = count_in(f2, old_cluster, minus=known)
        r.expect(o2 < a2, f"artists played long ago but not this year steer less: {old_cluster} {o2} < {played_cluster} {a2}")
        return r.finish(allow=(GEN_429,))


def history_statsfm():
    """Connect stats.fm, Sync now, Regenerate: the Feed starts from artists played this year and hides the ones already known (#287)."""
    return _history("statsfm", "statsfm", "fixture-streamer", "EL", "JZ", "stats.fm")


def history_lastfm():
    """Connect Last.fm, Sync now, Regenerate: the Feed starts from artists played this year and hides the ones already known (#287)."""
    return _history("lastfm", "lastfm", "fixture-scrobbler", "HH", "SL", "Last.fm")


SOUL = ["Curtis Mayfield", "Bill Withers", "Otis Redding"]
KNOWN_ALONE = {"Charles Bradley", "Bobby Womack"}                                  # in the profile under this very name
KNOWN_CREDITS = {"Gladys Knight & The Pips", "Sharon Jones & The Dap-Kings"}        # the profile has the first-named artist only


def known_never_shown():
    """An artist the person already knows never appears, alone or first in a joint credit (#290)."""
    with P(f"promise-known-{STAMP}") as r:
        p, hidden = r.page, KNOWN_ALONE | KNOWN_CREDITS
        _, uid, _, feed = start_feed(r, "known", SOUL)
        # First without any history: these four do come up from these picks, so their absence later means something.
        met = set(feed)
        for _i in range(6):
            if hidden <= met:
                break
            sql(f"update recommendation_cache set seen_at = null where user_id = '{uid}'")   # no 7-day pause: nothing but history may hide an artist
            feed = regenerate(r, uid, feed)
            met |= set(feed)
        r.expect(hidden <= met, f"before any history is connected, all four show up (missing: {sorted(hidden - met)})")
        p.goto(r.url("/settings"))
        field = p.get_by_role("textbox", name="Last.fm username")
        field.fill("fixture-soul")
        field.press("Enter")
        p.get_by_text(re.compile(r"connected · @fixture-soul · \d+ artists")).wait_for(timeout=20000)
        r.shot("connected")
        p.goto(r.url("/feed"))
        p.locator(QUEUE).first.wait_for(timeout=30000)
        shown = []
        for i in range(3):   # several Feeds: the engine shuffles
            sql(f"update recommendation_cache set seen_at = null where user_id = '{uid}'")
            feed = regenerate(r, uid, feed)
            r.note(f"feed {i + 1} with history", f"{feed}\n{_clusters_line(feed)}")
            r.expect(len(feed) == FEED_SIZE and count_in(feed, "SL") >= 3, f"Feed {i + 1} with history has {FEED_SIZE} cards (got {len(feed)}), {count_in(feed, 'SL')} of them soul")
            shown += feed
        r.shot("feed-last")
        r.expect(not KNOWN_ALONE & set(shown), f"a known artist never appears: {sorted(KNOWN_ALONE & set(shown))}")
        r.expect(not KNOWN_CREDITS & set(shown), f"nor does a joint credit they lead: {sorted(KNOWN_CREDITS & set(shown))}")
        return r.finish(allow=(GEN_429,))


def itunes_429():
    """iTunes refusing everything (429) still gives a full Feed, and the cards play from Deezer (#287)."""
    with P(f"promise-itunes-429-{STAMP}") as r:
        sql("delete from artist_tracks_cache")
        fake("/__mode", {"itunes": "429"})
        ITUNES_TRIPPED.touch()  # again at the end: the cooldown runs from the last refusal
        picks = ["Fugazi", "Descendents", "Rancid"]
        _, uid, first, got = start_feed(r, "i429", picks)
        st = fake("/__state")
        r.note("fake", json.dumps(st))
        r.expect(st["counts"]["itunes"] > 0, f"iTunes was asked and refused ({st['counts']['itunes']} requests)")
        r.expect(len(got) == FEED_SIZE, f"the Feed still fills to {FEED_SIZE} cards (got {len(got)})")
        res = {a: _plays(r, a) for a in got[:5]}
        r.expect(len(res) == 5 and all(ok and "/api/preview/deezer/" in (src or "") for ok, src in res.values()), f"5 cards play from Deezer: {res}")
        fake("/__mode", {"itunes": "ok"})
        ITUNES_TRIPPED.touch()
        return r.finish(allow=(GEN_429,))


def lastfm_down():
    """Last.fm down: Regenerate says so honestly, and the old Feed stays (#287)."""
    with P(f"promise-lastfm-down-{STAMP}") as r:
        p = r.page
        _, uid, _, f1 = start_feed(r, "lfdown", ["Descendents", "Rancid", "NOFX"])
        r.expect(len(f1) == FEED_SIZE, f"a Feed of {FEED_SIZE} to start with (got {len(f1)})")
        sql("delete from lastfm_cache")
        fake("/__mode", {"lastfm": "down"})
        sql(f"update users set last_generated_at = null where id = '{uid}'")
        p.get_by_role("button", name="Regenerate").first.click()
        yes = p.get_by_role("button", name="Yes, regenerate")
        yes.wait_for(timeout=3000)
        yes.click()
        msg = p.get_by_text("Our music source isn't answering right now")
        try:
            msg.wait_for(timeout=60000)
            seen = True
        except Exception:
            seen = False
        r.shot("lastfm-down")
        r.expect(seen, "an honest message shows: Our music source isn't answering right now. Try again in a few minutes.")
        now = names(r)
        r.expect(set(now) == set(f1), f"the old Feed is still there ({len(now)} of {len(f1)} cards)")
        r.expect(unseen(uid) == len(f1), f"DB: the old unseen rows are all still there ({unseen(uid)})")
        fake("/__mode", {"lastfm": "ok"})
        f2 = regenerate(r, uid, f1)
        r.expect(len(f2) == FEED_SIZE and set(f2) != set(f1), f"with Last.fm back, Regenerate works again ({len(f2)} cards, new set)")
        return r.finish(allow=(GEN_429, "503 (Service Unavailable)  (https://localhost:3947/api/recommendations/generate?replace=true)"))


PROMISES = {
    "promise-first-feed": first_feed, "promise-plays": previews_play, "promise-save-like": save_like_next_feed,
    "promise-less-like-this": less_like_this, "promise-settings": settings_keep_feed, "promise-settings-genres": settings_genres_keep_feed,
    "promise-history-statsfm": history_statsfm, "promise-history-lastfm": history_lastfm,
    "promise-known-never-shown": known_never_shown,
    "promise-itunes-429": itunes_429, "promise-lastfm-down": lastfm_down,
}
