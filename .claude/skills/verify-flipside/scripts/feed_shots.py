#!/usr/bin/env python3
"""Screenshots and timings of the Feed, to compare two commits on this machine (#288). Images are never committed.

    FV_FAKES=1 fv launch && python3 feed_shots.py take && fv stop      # on the first commit
    git switch --detach <second> ; the same again                      # each run is filed under the commit that was built
    python3 feed_shots.py compare <commit> <commit>                    # exit code 1 if any picture differs

`take` writes ~/.cache/flipside-verify/evidence/feed-shots/<commit>/: four sizes, four states each (fresh, one liked,
playing, end), reduced motion, the same seeded cards; and timings.json: the median of 20 swipes (letting go to the next
card in view, normal motion) and of 20 preview starts (tap to the audio's `playing` event). Times are only printed side by
side: judge them against a second `take` of the same commit.
"""
import json
import statistics
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from journeys_feed import AUDIO, FEED, PHONE_AT, F, jp, sql  # noqa: E402
from fvdrive import EVIDENCE, HOME  # noqa: E402

SIZES = [(390, 844), (844, 390), (768, 1024), (1440, 900)]
OUT = EVIDENCE / "feed-shots"
# What differs between two runs of one commit: the avatar (drawn from the account) and how far the clip has played.
ART = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 6 6"><rect width="6" height="6" fill="#d95"/><circle cx="3" cy="3" r="3" fill="#246"/><path d="M0 0h2v1H0z" fill="#fff"/></svg>'
STEADY = ".ev-track-bar, .ev-player-bar { visibility: hidden !important } .ev-eq i { animation: none !important }"


def pictures(out):
    for w, h in SIZES:
        phone = h < 500 or w < 640
        with F(f"feed-shots-{w}x{h}", viewport=(w, h), mobile=phone) as r:
            p = r.page
            p.emulate_media(reduced_motion="reduce")
            r.ctx.route("**/_next/image**", lambda route: route.fulfill(status=200, body=ART, content_type="image/svg+xml"))   # artwork that shows its crop
            r.open_feed(f"shots{w}")
            settled = """() => document.fonts.status === 'loaded' && [...document.images].every(i => i.complete || i.loading === 'lazy')
              && document.getAnimations().every(a => a.playState !== 'running' || a.effect.getTiming().iterations === Infinity)"""

            def shot(state):
                r.until(r.toasts, [], f"{w}x{h} {state}: the toast has gone (its edges differ by a few pixels from run to run)")
                r.until(lambda: p.evaluate(settled), True, f"{w}x{h} {state}: fonts, pictures and animations are done")
                p.screenshot(path=str(out / f"{w}x{h}-{state}.png"), animations="disabled", style=STEADY, mask=[p.locator(".shell-avatar, .shell-user")])

            card = lambda name: p.get_by_role("article", name=name).or_(p.get_by_role("region", name="Selected artist")).first
            r.until(lambda: p.locator(".ev-chal").count(), 1, "the challenge strip has streamed in")
            shot("fresh")
            card("The Beatles").get_by_role("button", name="More like this").click()
            r.toast("More like The Beatles")
            shot("one-liked")
            r.ready()
            p.keyboard.press("1")
            r.playing("The Cure")
            shot("playing")
            p.keyboard.press("1")
            for name in FEED[1:]:
                r.ready()
                p.keyboard.press("l" if name in ("The Smiths", "Radiohead") else "x")
                r.toast(f"{'More' if name in ('The Smiths', 'Radiohead') else 'Less'} like {name}")
            r.until(lambda: p.get_by_text("You’ve heard all 12.").first.is_visible(), True, "every artist is rated")
            shot("end")
            if not all(ok for ok, _ in r.results):
                sys.exit(1)


def timings():
    swipes, starts = [], []
    for n in (1, 2):
        with F(f"feed-shots-times-{n}", viewport=(390, 844)) as r:
            p = r.page
            r.open_feed(f"times{n}")
            for i, name in enumerate(FEED[:10]):
                r.until(lambda: p.evaluate(PHONE_AT), [name, i], f"{name} is in view")
                r.ready()
                button = r.card(name).get_by_role("button", name=f"Play {r.tracks[name][0]['name']}", exact=True)
                starts.append(button.evaluate("""b => new Promise(done => { const A = window.Audio, t = performance.now()
                  window.Audio = function (...a) { const e = new A(...a); e.addEventListener('playing', () => done(performance.now() - t), { once: true }); window.Audio = A; return e }
                  b.click() })"""))
                p.keyboard.press("1")
                r.until(lambda: p.evaluate(AUDIO), [], "paused")
                t0 = r.drag(name, 160)
                r.until(lambda: p.evaluate(PHONE_AT), [FEED[i + 1], i + 1], "the next card is in view")
                swipes.append(p.evaluate("t => performance.now() - t", t0))
    return {"swipe to next card, ms": round(statistics.median(swipes)), "tap to sound, ms": round(statistics.median(starts), 1), "runs": len(swipes)}


def compare(a, b):
    from playwright.sync_api import sync_playwright
    dirs = [next(iter(sorted(OUT.glob(f"{c}*"))), OUT / c) for c in (a, b)]
    names = [sorted(f.name for f in d.glob("*.png")) for d in dirs]
    if names[0] != names[1] or len(names[0]) != 4 * len(SIZES):
        sys.exit(f"not the same full set of pictures: {dirs[0]} has {len(names[0])}, {dirs[1]} has {len(names[1])}")
    changed = 0
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        for n in names[0]:
            x, y = ((d / n).read_bytes() for d in dirs)
            note = "same"
            if x != y:       # different bytes can still be the same picture: count the pixels
                import base64
                off, step = page.evaluate("""async urls => { const [a, b] = await Promise.all(urls.map(async u => { const i = new Image(); i.src = u; await i.decode()
                    const c = new OffscreenCanvas(i.width, i.height).getContext('2d'); c.drawImage(i, 0, 0); return c.getImageData(0, 0, i.width, i.height) }))
                  if (a.width !== b.width || a.height !== b.height) return [-1, 0]
                  let n = 0, most = 0; for (let k = 0; k < a.data.length; k += 4) { const step = Math.max(...[0, 1, 2, 3].map(c => Math.abs(a.data[k + c] - b.data[k + c]))); if (step) n++; most = Math.max(most, step) } return [n, most] }""",
                                    ["data:image/png;base64," + base64.b64encode(v).decode() for v in (x, y)])
                # Two runs of one commit differ now and then by 2 pixels at the edge of a letter, or by 32 at the rounded corners
                # of a card, at most 11 of 255 levels apart. A 1 px wider gap changes over 10,000.
                note = "same" if 0 <= off <= 8 or 0 <= off <= 100 and step <= 24 else f"DIFFERENT ({off} pixels)" if off > 0 else "DIFFERENT SIZE"
            changed += note != "same"
            print(f"{note:24} {n}")
        browser.close()
    for d in dirs:
        print(d.name[:7], json.loads((d / "timings.json").read_text()))
    print(f"{changed} of {len(names[0])} pictures differ ({dirs[0]} , {dirs[1]})")
    sys.exit(1 if changed else 0)


if __name__ == "__main__":
    if sys.argv[1:2] == ["take"]:
        out = OUT / (sys.argv[2] if len(sys.argv) > 2 else (HOME / "run/build-commit").read_text().strip())
        out.mkdir(parents=True, exist_ok=True)
        sql("delete from login_attempts")       # sign-in allows 10 a minute from one address
        pictures(out)
        t = timings()
        (out / "timings.json").write_text(json.dumps(t))
        print(t, out)
    elif sys.argv[1:2] == ["compare"] and len(sys.argv) == 4:
        compare(*sys.argv[2:])
    else:
        print(__doc__)
        sys.exit(2)
