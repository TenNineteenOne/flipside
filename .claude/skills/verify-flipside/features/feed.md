# Feed

The Feed ("Today's flipside") is the queue of recommended artists. Each card has artwork, why it
was picked, three decisions (Less, Dismiss, More), Save, an open-in-platform link, Share and up to
three 30-second previews. Desktop shows a queue list beside a focus pane; phones show one
full-height card per artist in a vertical snap scroller.

## Sub-features

- `feed-render` a seeded queue renders at 390px and 1440px with no console errors, CSP violations, broken images or horizontal overflow.
- `feed-more` More like this stores a thumbs-up, tags the row Liked, keeps it in the queue and selects the next artist.
- `feed-less` Less like this stores a thumbs-down and the row leaves the queue.
- `feed-skip` Dismiss stamps `skip_at` (History calls it Dismissed) and the row leaves the queue.
- `feed-save` Save stores a `saves` row and the button reads Saved (pressed); one more tap unsaves.
- `feed-saved-on-load` an unrated card whose artist is already saved reads Saved on a fresh page load.
- `feed-preview` a preview row's button turns from `Play <track>` to `Pause <track>` while it plays, and back.
- `feed-landscape` on a phone held sideways (844x390) the preview rows are hidden and the artwork is a button: `Play <artist> preview` starts the first preview, `Pause <artist> preview` pauses it (#214). Not shown in portrait.
- `feed-persist` after a reload, decided artists are gone from the queue and listed in History.

## How to get to it (user POV)

- Sign in: an onboarded account lands on `/feed`.
- Desktop: `Feed` in the left rail (`navigation "Main"`). Phone: `Feed` in the bottom tab bar, or the wordmark.
- `/explore` redirects here.

## Driving it with Playwright

Preconditions:

- An account that finished onboarding, with `fv seed <name> feed` run before `/feed` was opened (12 unrated cards, The Beatles first).
- Desktop recipes below use 1440x900. Journeys: `feed-render`, `feed-triage`, `feed-save`; on a `FV_FAKES=1` stack also `feed-phone` (swipes, scrolling, end page, Regenerate), `feed-tablet` (768x720, then a resize to the other layouts), `feed-keys` (desktop, see shortcuts.md) `feed-offline` (failed ratings, saves, Undo and Regenerate) and `feed-regenerate-edges` (a Regenerate whose answer is lost on the way, and one that finds nothing).
- Before moving Feed code between layouts, `python3 feed_shots.py take` on both commits and `compare` them (its docstring has the steps).

- **Queue (desktop).** `queue = p.get_by_role("list", name="Artist queue")`; `queue.get_by_role("listitem")` counts 12. `pane = p.get_by_role("region", name="Selected artist")` shows `heading "The Beatles"`.
- **Cards (phone, 390x844).** `p.get_by_role("article")` counts 12 and `p.get_by_role("heading", name="The Beatles")` is visible; `navigation "Main"` is the bottom tab bar.
- **Clean console.** Note `len(r.console)` before `p.goto(".../feed")`, wait for `networkidle` plus 3s, then `r.problems()` restricted to the lines after the mark is empty. Also assert `[...document.images].filter(i => i.complete && i.naturalWidth === 0)` is empty.
- **Select.** `p.get_by_role("button", name="Select The Cure").click()`; the pane's heading becomes The Cure.
- **More.** `pane.get_by_role("button", name="More like this").click()` (wait for the `POST /api/feedback` response). The pane moves to the next artist, the row keeps a `Liked` tag, `feedback.signal = thumbs_up` and `recommendation_cache.seen_at` is set.
- **Less.** `pane.get_by_role("button", name="Less like this").click()`. The row leaves the queue; `feedback.signal = thumbs_down`.
- **Dismiss.** `pane.get_by_role("button", name="Dismiss this artist").click()`. The row leaves; `skip_at` is set and there is no feedback row.
- **Save.** `pane.get_by_role("button", name="Save for later").click()` (wait for `POST /api/saves`). The button is now named `Saved` with `aria-pressed="true"`, the row shows a `Saved` tag, a `saves` row exists.
- **Unsave.** `pane.get_by_role("button", name="Saved").click()` once. A `DELETE /api/saves` goes out, the button is `Save for later` again, the `saves` row is gone.
- **Preview.** `pane.get_by_role("button", name="Play Hey Jude").click()`. Within a few seconds the button is named `Pause Hey Jude`, the queue row's art button is `Pause The Beatles`, and `.ev-track-bar > span` has a `scaleX` above 0 (audio is advancing). Click it: back to `Play Hey Jude`.
- **Landscape phone (844x390, `Run(..., viewport=LANDSCAPE, mobile=True)`).** `card = p.get_by_role("article").first`; `card.get_by_role("button", name="Play The Beatles preview").tap()`. The button becomes `Pause The Beatles preview`, the player bar above the tab bar shows Hey Jude and `.ev-player-bar > span` has a `scaleX` above 0. Tap again: `Play …` and the bar stops. Journey: `feed-landscape` (also asserts the button is absent at 390x844).
- **Persistence.** `p.reload()`: decided artists are not in the queue. `/history` lists them as Liked, Less, Dismissed.
- **Proof.** Screenshot at each viewport with the viewport in the file name; `notes.txt` holds the `recommendation_cache` / `feedback` / `saves` row before and after each tap.

## Gotchas

- **Needs `LASTFM_API_KEY` in the launch environment** (export `LASTFM_API_KEY` before `fv launch`) for everything that builds a feed: the empty-queue "Building your feed" loader, `Regenerate`, and the background top-up that starts when fewer than 8 unrated cards are loaded. Seeded rows cover rendering and triage only; nothing here proves the engine.
- **Saving marks the artist as seen.** `POST /api/saves` stamps `recommendation_cache.seen_at`, so after a reload a card that was saved without a rating is no longer in the Feed (it is in History, labelled Saved). `feed-saved-on-load` is therefore only reachable when a `saves` row exists for an artist whose `seen_at` is null: History > `Return to feed` on a Saved row, or the seed (Radiohead and Slowdive after `fv seed <name> all`). `journeys.py feed-save` records this as a FAIL on the "still a Feed card after reload" line as of commit 3084bea; that line is the product finding, not a broken journey.
- A second advancing decision on a different artist within 350ms of the last one is ignored by design. Wait for the pane's heading to change before the next tap.
- Dismiss in the Feed is History's "Dismissed". History's "Unrated" is a seen row with no rating.
- Passed and dismissed rows animate out; wait about half a second before asserting they are gone.
- The preview audio element is created with `new Audio()` on the first play and is not in the DOM; every later track swaps its `src` (one element, `window.__audios` has one entry). Read play state from the button names and the progress bar. Whether the phone hand-over keeps playing on a real iPhone is still unverified (#342).
- Previews and artwork are real iTunes URLs fetched at seed time. With no network at first seed, cards have no previews and the Feed drops them (the seed prints a WARNING and exits 3).
- The weekly challenge strip is created on first Feed load (a `user_challenges` row); its text depends on the calendar week.
- The artwork play button exists only where the rows are hidden: a Snap page under 410px tall, or 560px and wider and under 290px tall. At 932x430 the page is tall enough for the rows, so there is no artwork button there.
- The tablet layout is 640 to 899px wide and at least 680px tall; `feed-tablet` drives it.
- Phone swipes in Chromium: `scroll-snap-stop: always` holds one swipe to one page only from the moment the browser starts snapping, about two frames after the finger lifts. A finger that is both fast and nearly a whole page along passes the next page's edge in those frames, and the browser goes on to the page after, with no scroll or resize from the app (#342). `flick()` therefore moves 440 px at 2750 px/s or less; a 600 px swipe at 3750 px/s still moves two pages in about half of the tries. Not measured on a real phone.
- What the layouts do today that looks unintended, recorded by the journeys and `components/feed/feed-recorded.test.tsx` until someone decides: V1 the desktop queue only scrolls to the selected row on `j` / `k`, the tablet list always centres it; V2 only desktop announces the end state (`aria-live`); V3 only desktop shows "N of M left"; V4 the tablet list does not mark a saved artist; V5 only on the phone does selecting another artist without rating move playback on; V6 a swipe right on a liked card does nothing, the button and `l` take the like back; V7 turning on reduced motion mid-visit is only half followed (not driven); V8 after Regenerate from the phone's end page focus lands on the top bar's button. V9 is fixed (#327): if reading the new list fails after a Regenerate, every card stays until the poll brings the new ones, which then take the unrated cards' place (`feed-offline`). A Regenerate whose answer is lost on the way toasts "Lost the connection. Looking for your new Feed." and still reads the new list, and its swap takes away a rating's Undo toast that was still up; one that finds nothing toasts the loader's "No new artists found" words and leaves every card, rated ones included (`feed-regenerate-edges`); one whose queue the server kept over failed music-source lookups (`X-Feed-Kept`) toasts "Couldn't reach the music source for new artists. Your Feed is unchanged." instead (unit-tested in `lib/client/feed-list.test.ts`, no journey).
