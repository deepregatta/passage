# Fine coastline speed at throttled CPU

_28 November 2026. A measurement record, not current product guidance. The fine coastline (`FINE_LAND_ENABLED`) stays switched off in everything committed; it was switched on only in local scratch builds for the "switch on" rows._

**No physical device was measured.** Desktop Chromium with CPU throttling stands in for a phone, and it throttles only the page's thread: a dedicated Worker runs at desktop speed. The "in-page stand-in" columns rerun the same steps on the throttled page thread, as the stand-in for what a slow phone's Worker would take.

## Answer in short

- **Routes are unchanged.** Old (3bd5053) against new on the planner's steps: every window, route and error identical on 1,308 random outline passages, 76 near 180°, the harbour sets on both masks and 131 random fine passages, three departures each. In the browser, all 36 cases show the same route or the same alert as before.
- **The download estimate no longer freezes the page** with the switch on. Its window search runs in the scan Worker: the longest block at 6× is 0.1 to 0.24 s, against 0.3 to 18.8 s before. The far failing passages show their estimate in 0.9 s (Worker at desktop speed), against 12.5 and 18.8 s; on the throttled page thread the same search takes 4.6 to 5.3 s at 6×, against 12 to 19 s.
- **Compute searches the window once.** It reuses the estimate's area for the same ends and rebuilds only the land mask. With the switch on it still routes on the page: at 6× the page's timer lag during Compute is 0.4 to 1.1 s on four of the six passages, and 1.9 s for Rade de Brest to La Coruña, against 0.7 to 16.7 s before. That one passage misses the 1 s goal.
- **The comparison is about twice as fast** on both coastlines (Worker at desktop speed: Cowes to Cherbourg 7.8 → 4.4 s; on the page thread at 6×: 46.7 → 25 to 28 s). With the switch on it is still 2 to 6 times its switch-off time, because the fine end patches search 7 to 10 times as many graph nodes.
- **Switch off.** The comparison is 1.2 to 2× faster, and Compute's timer lag is lower or within 60 ms of before (single runs). In some rows the estimate line shows 20 to 80 ms later than before, with its longest block lower in most. Two single-run frame gaps during Compute went up (Cowes 6×, Barcelona 4×) with no main-thread lag behind them (285 and 186 ms of timer lag, as before): paint noise of the headless browser.

## What changed

- **The window search (`routingAreas.js`)** is worked out once per pair of ends and kept (the last four pairs, by their exact coordinates and the switch). The download quote and Compute of those ends share it.
  - With the switch on, it runs in the scan Worker, one at a time; an ask replaced while it waits never starts. The page rebuilds only the window's land mask and checks that it reads as the Worker's. It searches itself, as before, when no Worker can answer or the mask differs.
  - With the switch on, the comparison in the Worker routes on the very area the estimate found. With it off, the comparison runs in the Worker with areas of its own and searches its area again there (a few milliseconds on the outline). *Corrected 2026-11-29: this record first said the comparison shared the area in both cases.*
  - *Fixed 2026-11-29:* a quote's ask for other ends could replace the waiting ask Compute was relying on, so Compute could fail with an internal sentence. Compute now asks again, and its ask is never dropped.
- **The window search itself (engine `landmask.ts`, `fineLandMask.ts`)**, every answer the same:
  - a fine window is read row by row in runs of sea cells, eight cells a byte where a whole byte is land or sea;
  - a window's sea blocks are worked out once for both of `seaWayInWindow`'s questions;
  - an end's bounded fill that meets the other end gives the answer at once;
  - the fill keeps no array per cell;
  - the land check's 8 × 8 block summary reads whole bytes.
- **The router (`isochrone.ts`)**, every route the same:
  - the wind and current are read once per node expansion, not once per leg;
  - node coordinates sit in typed arrays;
  - the heap is two parallel arrays with the same sift steps;
  - each graph edge's land check is kept with the mask, so the departures of a comparison check each edge once.
  - A mask is therefore read-only once routed on, as the sea-fill cache already assumed. One test that opened a wall in place now routes on a new mask.

## What the profile showed (Node, desktop CPU)

| Step | Before | After |
|---|---|---|
| **Window search, fine, far failing passages** (Barcelona → Lisbon, Stockholm → Oslo): flood fills and the way-by-sea walk read every cell of windows of 15 to 43 million cells | 2.8 and 3.2 s | 0.84 and 0.79 s |
| **Window search, Falmouth → Padstow:** the way by sea over 2.6 million cells, a full search (a shorter-path trick would change the window) | 0.36 s | 0.34 s |
| **Routing a fine departure:** the main grid fails at once ("No sea node near"), then the end-patch graph (about 80,000 nodes, 24,000 to 40,000 settled) is searched. The time was spread over wind sampling (22 %), land checks (25 to 30 %) and the loop's closures | Cowes → Cherbourg, 21 departures: 4.2 s | 1.9 s |
| **Routing an outline departure** | Brest → La Coruña, 21 departures: 2.2 s | 0.85 s |

Each wind read was repeated for every leg of an expansion, and each edge's land check for every departure. A single cold fine route is still mostly land checks (Rade de Brest: 0.3 s cold against 0.1 s with the checks kept).

## Method

- **Harness.** The same one as the first measurement (scripts kept outside the repository):
  - the repository's perf probe (`viewer/e2e/perf/probe.js`) and server, port 5194, one Playwright worker;
  - Pixel 7 emulation in headless Playwright Chromium 1.61.1 on an AMD Ryzen 7 7735HS;
  - `Emulation.setCPUThrottlingRate` at 1×, 4× and 6×, set before a reload;
  - production builds with `VITE_FORECAST_BASE_URL=/forecast`;
  - the synthetic forecast fixture, widened to 30–60°N, 20°W–20°E;
  - the invented polar;
  - the real 0.05° outline and the nweu fine index.
- **One run per case.** Single runs vary by up to about 1 s at 6×, which shows in the frame gaps. A second after-run of the switch-on set gave the same picture. The two runs' timer lags are in the Compute table below.
- **Block.** The longer of the 10 ms timer-lag sampler's longest lag and the longest gap between frames, as in the first record. Chromium's long-task API reports 0 ms here.
- **Estimate.** From the planner mounting to the "Downloads up to …" line.
- **Compute.** From the click to the painted route or alert.
- **Comparison (Worker).** At desktop speed.
- **Comparison on the page thread.** The same 21 departures run again with `__deepweatherScanInPage`, throttled.
- **In-page stand-in.** The whole switch-on run again with `__deepweatherScanInPage` set before load, so the estimate's window search runs on the throttled page.

## Results (ms)

### Switch off (production setting): before → after

| Passage | CPU | Estimate | Est. block | Compute | Compute block | Comparison (Worker) | Page block in comparison | Comparison on the page thread | Heap page / Worker (MB) |
|---|---|---|---|---|---|---|---|---|---|
| Cowes → Cherbourg | 1× | 48 → 64 | 0 → 0 | 212 → 280 | 51 → 73 | 1,259 → 1,062 | 0 → 0 | 1,068 → 803 | 51 / 20 |
|  | 4× | 121 → 201 | 130 → 73 | 1,132 → 779 | 628 → 160 | 1,339 → 1,058 | 104 → 77 | 4,122 → 3,135 | 13 / 32 |
|  | 6× | 174 → 201 | 160 → 304 | 1,280 → 1,645 | 287 → 1,069 | 1,479 → 1,079 | 103 → 75 | 6,397 → 4,704 | 32 / 18 |
| Rade de Brest → off La Coruña | 1× | 47 → 57 | 0 → 0 | 308 → 238 | 177 → 123 | 2,898 → 1,516 | 0 → 0 | 2,736 → 1,410 | 79 / 49 |
|  | 4× | 172 → 224 | 123 → 107 | 1,141 → 861 | 638 → 359 | 2,946 → 1,582 | 59 → 71 | 11,471 → 5,573 | 80 / 49 |
|  | 6× | 262 → 172 | 108 → 149 | 1,808 → 1,299 | 1,040 → 598 | 2,967 → 1,613 | 99 → 98 | 16,533 → 8,406 | 68 / 44 |
| Falmouth → Padstow | 1× | 42 → 40 | 0 → 0 | 229 → 220 | 74 → 55 | 2,343 → 1,815 | 0 → 0 | 2,139 → 1,579 | 32 / 56 |
|  | 4× | 128 → 155 | 48 → 134 | 1,069 → 993 | 269 → 263 | 2,334 → 1,970 | 32 → 87 | 8,255 → 6,490 | 57 / 64 |
|  | 6× | 220 → 187 | 289 → 103 | 1,606 → 1,510 | 732 → 401 | 2,430 → 1,899 | 116 → 113 | 12,678 → 9,347 | 105 / 65 |
| Barcelona → Lisbon (fails) | 1× | 60 → 70 | 0 → 0 | 490 → 520 | 65 → 47 | – → – | – → – | – → – | 42 / None |
|  | 4× | 189 → 213 | 194 → 78 | 1,861 → 1,855 | 318 → 1,380 | – → – | – → – | – → – | 37 / None |
|  | 6× | 343 → 336 | 241 → 232 | 2,845 → 2,777 | 912 → 534 | – → – | – → – | – → – | 38 / None |
| Stockholm → Oslo (fails) | 1× | 60 → 71 | 0 → 0 | 278 → 277 | 100 → 75 | – → – | – → – | – → – | 16 / None |
|  | 4× | 231 → 203 | 92 → 72 | 1,196 → 1,114 | 491 → 380 | – → – | – → – | – → – | 32 / None |
|  | 6× | 262 → 297 | 332 → 239 | 1,796 → 1,680 | 893 → 853 | – → – | – → – | – → – | 38 / None |
| Open sea, Biscay | 1× | 46 → 57 | 0 → 0 | 278 → 228 | 159 → 120 | 2,601 → 1,498 | 0 → 0 | 2,528 → 1,312 | 64 / 47 |
|  | 4× | 127 → 162 | 159 → 69 | 948 → 761 | 470 → 329 | 2,643 → 1,412 | 82 → 67 | 10,062 → 4,827 | 46 / 34 |
|  | 6× | 186 → 219 | 108 → 136 | 1,424 → 1,222 | 758 → 723 | 2,715 → 1,437 | 81 → 118 | 15,592 → 7,270 | 46 / 19 |


### Switch on (local build only): before → after

| Passage | CPU | Estimate | Est. block | Compute | Compute block | Comparison (Worker) | Page block in comparison | Comparison on the page thread | In-page stand-in: estimate / est. block / Compute / Compute block | Heap page / Worker (MB) |
|---|---|---|---|---|---|---|---|---|---|---|
| Cowes → Cherbourg | 1× | 99 → 101 | 0 → 0 | 526 → 395 | 286 → 179 | 7,832 → 4,398 | 0 → 0 | 7,693 → 4,331 | 94 / 0 / 330 / 162 | 34 / 95 |
|  | 4× | 289 → 184 | 291 → 56 | 2,463 → 1,582 | 1,445 → 737 | 7,879 → 4,854 | 108 → 36 | 31,192 → 18,776 | 327 / 186 / 1,364 / 676 | 167 / 132 |
|  | 6× | 550 → 191 | 277 → 239 | 2,691 → 3,429 | 1,596 → 2,140 | 7,991 → 4,997 | 112 → 318 | 46,736 → 28,074 | 352 / 445 / 2,532 / 1,617 | 162 / 83 |
| Rade de Brest → off La Coruña | 1× | 225 → 176 | 168 → 0 | 742 → 492 | 414 → 326 | 6,078 → 3,030 | 0 → 0 | 5,965 → 2,951 | 188 / 118 / 383 / 239 | 32 / 112 |
|  | 4× | 886 → 244 | 641 → 89 | 2,994 → 2,021 | 2,103 → 1,295 | 6,103 → 3,115 | 88 → 76 | 24,648 → 11,435 | 682 / 457 / 1,668 / 1,037 | 123 / 89 |
|  | 6× | 1,260 → 315 | 1,033 → 89 | 4,682 → 3,077 | 3,260 → 2,200 | 6,139 → 2,858 | 86 → 74 | 36,948 → 17,379 | 993 / 912 / 2,404 / 1,608 | 94 / 135 |
| Falmouth → Padstow | 1× | 452 → 420 | 381 → 0 | 763 → 391 | 329 → 148 | 5,462 → 3,534 | 0 → 0 | 5,418 → 3,526 | 438 / 361 / 311 / 150 | 30 / 133 |
|  | 4× | 1,661 → 459 | 1,663 → 79 | 3,587 → 1,508 | 1,657 → 600 | 5,444 → 3,560 | 84 → 90 | 21,101 → 13,712 | 1,613 / 1,450 / 1,323 / 594 | 37 / 79 |
|  | 6× | 2,417 → 510 | 2,164 → 111 | 4,509 → 2,374 | 2,323 → 998 | 5,545 → 3,627 | 138 → 118 | 32,011 → 19,950 | 2,357 / 2,053 / 2,030 / 861 | 36 / 99 |
| Barcelona → Lisbon (fails) | 1× | 2,564 → 846 | 2,512 → 0 | 3,252 → 834 | 2,461 → 356 | – → – | – → – | – → – | 860 / 765 / 692 / 280 | 35 / 2 |
|  | 4× | 8,316 → 912 | 8,166 → 75 | 10,579 → 3,134 | 7,781 → 1,413 | – → – | – → – | – → – | 3,492 / 3,429 / 2,696 / 1,588 | 40 / 2 |
|  | 6× | 12,486 → 932 | 12,170 → 97 | 15,990 → 4,629 | 11,778 → 2,123 | – → – | – → – | – → – | 4,577 / 4,639 / 3,679 / 132 | 33 / 2 |
| Stockholm → Oslo (fails) | 1× | 2,925 → 860 | 2,866 → 0 | 2,986 → 371 | 2,723 → 154 | – → – | – → – | – → – | 903 / 851 / 300 / 54 | 38 / 2 |
|  | 4× | 11,866 → 931 | 11,681 → 54 | 12,164 → 1,376 | 11,168 → 673 | – → – | – → – | – → – | 3,513 / 3,324 / 1,016 / 174 | 32 / 2 |
|  | 6× | 18,812 → 975 | 18,770 → 80 | 18,224 → 2,134 | 16,737 → 980 | – → – | – → – | – → – | 5,291 / 5,083 / 1,551 / 1,093 | 32 / 2 |
| Open sea, Biscay | 1× | 106 → 117 | 0 → 0 | 286 → 248 | 135 → 83 | 2,743 → 1,392 | 0 → 0 | 2,638 → 1,306 | 82 / 0 / 182 / 91 | 21 / 17 |
|  | 4× | 301 → 179 | 143 → 72 | 1,147 → 867 | 549 → 335 | 2,781 → 1,377 | 59 → 85 | 10,550 → 4,987 | 242 / 256 / 741 / 364 | 16 / 42 |
|  | 6× | 432 → 205 | 203 → 116 | 1,853 → 1,263 | 988 → 502 | 2,796 → 1,424 | 128 → 128 | 15,878 → 7,714 | 362 / 427 / 1,166 / 582 | 68 / 44 |

### Compute: the page's timer lag at 4× and 6× (ms), switch on

| Passage | CPU | Before | After (run 1) | After (run 2) | Switch off, after |
|---|---|---|---|---|---|
| Cowes → Cherbourg | 4× | 1,060 | 627 | 708 | 130 |
| | 6× | 1,538 | 948 | 1,117 | 285 |
| Rade de Brest → off La Coruña | 4× | 1,573 | 1,326 | 1,234 | 359 |
| | 6× | 2,402 | 1,942 | 1,918 | 459 |
| Falmouth → Padstow | 4× | 1,268 | 561 | 580 | 173 |
| | 6× | 1,894 | 880 | 877 | 267 |
| Barcelona → Lisbon (fails) | 4× | 7,781 | 1,388 | 1,380 | 186 |
| | 6× | 11,778 | 2,142 | 132 | 302 |
| Stockholm → Oslo (fails) | 4× | 11,168 | 535 | 110 | 251 |
| | 6× | 16,737 | 167 | 191 | 308 |
| Open sea, Biscay | 4× | 496 | 348 | 282 | 238 |
| | 6× | 736 | 445 | 419 | 407 |

Barcelona → Lisbon's Compute lag depends on whether its failing search reaches the page before or after the area arrives; its total is 4.6 s at 6× either way.

## What is still slow, and what would change it

- **Compute on the fine coastline** routes one departure on the page: up to 1.9 s of lag at 6× (Rade de Brest), 0.9 to 1.1 s on Cowes and Falmouth. Most of a cold fine route is land checks on the end patches.
  - **Remedy:** route Compute in the scan Worker, as the comparison does. That moves its forecast read into the Worker too (the page's Check then reads its tiles from the shared cache), so it is a change of its own.
  - **Not done here:** waiting with the first pass's sea fill until the end-patch pass has failed. It would save about 80 ms a cold fine route, but makes closed water slower to report.
- **The comparison on the fine coastline** stays 2 to 6 times its switch-off time: the end-patch graph is that much larger. Only a smaller or coarser patch graph would close the gap, and that changes routes: the owner's decision.
- **The far failing passages** still take 0.9 s in a desktop Worker before failing, and 4.6 to 5.3 s on a throttled page thread. The page does not freeze while the Worker searches. Failing sooner would need a different window rule, which changes routes or messages.
- **Not measured:** a real phone (the Worker's own speed there), and memory beyond the sampled heap peaks (page up to 167 MB, Worker up to 135 MB).
