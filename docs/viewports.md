# Screen sizes and touch gestures

An agent can look at one page at several screen sizes in a single call, and can tap, swipe, drag
and pinch on a page. A multi-size screenshot never modifies your own tab.

## Several sizes in one picture

Ask for sizes in plain words: "show me this page at 375, 768 and 1280 px wide". The agent calls
`page_screenshot` with a `viewports` list:

```text
page_screenshot(tab_id=12, viewports=["375x812", "768x1024", "1280"])
```

An entry is `WxH` in CSS pixels, or only a width. A bare width gets a height from its size: 812
up to 480 wide, 1024 up to 1024 wide, 800 above. Add `@touch` (`"390@touch"`) and that frame
reports a touch screen to the page's scripts. A list holds 1 to 8 entries, widths run 200 to
3840 and heights 200 to 2400, and a size may appear twice, plain and `@touch`. `full_page`,
`format`, `quality` and `settle_ms` work as they do for one size. `selector` does not combine
with `viewports`.

The reply is one image with every size in it, each under a label such as `A 375x812`, and one
text line per size: where its tile sits, its frame id, the viewport and pixel ratio the frame
measured, and the page's height. Every tile is drawn at the same scale, as large as the image
limit allows (1600 px on the long edge, 1.6 megapixels). With `full_page`, a long page is cut
into up to six side-by-side columns under one label, with a thin gap between them, so it stays
legible.

### How it works

BrowserPlug opens a background tab on the same site as your page, so your logins apply, and
replaces its document with a page that holds one frame per size. Each frame is exactly that many
CSS pixels wide and tall and loads your page's address. Layout and media queries run at each
frame's own width. Your tab is never modified.

The viewport tab stays open, so the agent can work in it:

- `page_act` with a `frame_id` acts in one size. Without a `frame_id` the same steps run in
  every size, one after another, and the reply has one section per size. A size whose frame
  is gone or never loaded is listed as skipped, with the reason; if none could run the steps,
  the call fails. When the steps need more time in each size than the call has, nothing runs
  and the error says how many sizes there are, so the agent can pass a `frame_id` or send fewer
  steps. If the viewport tab was closed or navigated away since the last shot, the call is
  refused and nothing is done on whatever page the tab shows now.
- `page_screenshot` of the viewport tab shoots every size again, for example after a change
  to the page.
- `tabs(action="close")` closes it like any tab.

To have the tab close itself after each picture, clear "Keep the viewport tab open after a
multi-size screenshot" under Options > Advanced > Multi-size screenshots. The reply then says
the tab was closed.

### What can go wrong

- A site that forbids framing (`X-Frame-Options`, or a `frame-ancestors` policy) fails for that
  size, and the reply gives the reason with the header the server sent, for example
  `X-Frame-Options: DENY`. If every size fails, the call fails.
- Only http and https pages work. `file:`, `about:`, `chrome:` and extension pages are refused.
- A frame that navigates to another site is reported as failed.
- Every size loads the page again with a plain GET, in a tab of its own. A page that does
  something on load (counts a visit, sends an e-mail, uses a one-time link) does it once per
  size, and again each time the sizes are rebuilt. A page that only works with state held in
  memory, `sessionStorage` or a link that works once may show its sign-in or error page in the
  frames, not the page the source tab has.
- Firefox containers: the viewport tab opens in the default container. Firefox lets an
  extension open a tab in a container only with the `cookies` permission, and BrowserPlug does
  not ask for it. A source tab in another container shows its signed-out side in the frames.
- With `full_page`, a header or sidebar that is fixed or sticky appears in every slice of the
  long page, because each slice is a separate picture of the frame. The frames' own scrollbars
  are hidden while a full-page shot is taken, so they do not repeat down the picture; a shot of
  one viewport keeps them. Hiding a scrollbar can shift the page by its width.
- Up to four viewport tabs stay open. A fifth closes the one used longest ago and the reply
  says which. If every one is in the middle of a call, the fifth opens anyway and the reply
  says `5 viewport tabs open`.
- A viewport tab that the browser unloaded is loaded again and rebuilt the next time it is
  used. A tab you navigated to another page, or reloaded, is no longer a viewport tab: it is
  left open and untouched, and the next `page_screenshot` of the source tab opens a new one.
- On Chrome and Edge a browser window that another app covers is not painted, and the picture
  fails. The error says the window is covered or not painted; bring it to the front and retry.
- `@touch` is JavaScript only. `navigator.maxTouchPoints` is 5, `'ontouchstart' in window` is
  true, `TouchEvent` and `Touch` exist, and `matchMedia` answers `(pointer: coarse)` and
  `(hover: none)` as matching. CSS media queries for pointer and hover still describe your real
  mouse, because an extension cannot change them. The reply says so. If the browser could not
  fake touch in a frame, the reply says that frame is plain and labels it `(touch not applied)`.

### The window size

`tabs(action="window", width=375)` sizes the whole browser window, and browsers enforce a
minimum window width, so the page can end up wider than asked. The reply gives the
viewport the page has. When the browser refused the size, it says so and names the
`viewports` call that gives an exact narrow viewport. An ordinary `page_screenshot` reply
states the viewport and pixel ratio of the tab it captured in the same way.

## Gestures

`page_act` takes four more step actions. Each acts on an element found the usual way (a ref
from `page_snapshot`, a CSS selector or its text).

| Action | `value` | Sends |
|---|---|---|
| `tap` | none | a touch tap, then the mouse events and click a browser follows it with |
| `drag` | where to: a target, or an offset such as `+0,+300` | a mouse drag; with a draggable source, the HTML drag-and-drop events too |
| `swipe` | where to, as for `drag` | the same movement as a touch swipe |
| `pinch` | a scale above 0: `2` spreads two fingers, `0.5` brings them together | two touch points moving apart or together |

```text
page_act(steps=[{"action": "swipe", "target": "e12", "value": "-300,+0"}], tab_id=5)
```

These are synthetic events, sent to the page's scripts at the element's centre. They reach
handlers such as `touchstart`, `pointermove` and `drop`, so a carousel, a drag handle or a map
script that listens for them reacts. They do not scroll or zoom the page itself, because a
page cannot make the browser do that. A step reports what it changed, and when it changed
nothing it says that too. Firefox on desktop has no `Touch` or `TouchEvent` constructors; there
the touch events go out as plain events carrying `touches`, `targetTouches` and
`changedTouches`, which is enough for a handler that reads `e.touches[0].clientX`. The step
report mentions it once.
