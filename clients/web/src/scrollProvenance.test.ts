import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  COAST_MS,
  EDGE_PX,
  ScrollProvenance,
  isTextEntry,
  type ScrollMetrics,
} from './scrollProvenance'

// docs/client-algorithm.md §4 "The scroll-provenance gate" / pitfall #21.
//
// The gate is the thing that shipped broken, so it is the thing under test: a store-level
// test cannot see it, because at store level `loadOlder()` looks perfectly reasonable — the
// bug is that nobody should have called it.

/** A list scrolled to the very top of a long conversation. */
const atTop = (): ScrollMetrics => ({ scrollTop: 0, scrollHeight: 10_000, clientHeight: 800 })
/** …to the very bottom (where open() lands). */
const atBottom = (): ScrollMetrics => ({
  scrollTop: 9_200,
  scrollHeight: 10_000,
  clientHeight: 800,
})
/** …and somewhere in the middle, far from both edges. */
const midway = (): ScrollMetrics => ({ scrollTop: 5_000, scrollHeight: 10_000, clientHeight: 800 })

function spies() {
  return { loadOlder: vi.fn(), loadNewer: vi.fn() }
}

describe('ScrollProvenance (§4 the scroll-provenance gate)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts closed: a scroll with no gesture behind it never pages', () => {
    const g = new ScrollProvenance()
    const a = spies()
    expect(g.userDriving).toBe(false)
    g.noteScroll()
    g.maybePage(atTop(), a)
    g.maybePage(atBottom(), a)
    expect(a.loadOlder).not.toHaveBeenCalled()
    expect(a.loadNewer).not.toHaveBeenCalled()
  })

  it('a real gesture pages at the edges and not in the middle', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.gestureStart()
    expect(g.userDriving).toBe(true)
    g.maybePage(midway(), a)
    expect(a.loadOlder).not.toHaveBeenCalled()
    expect(a.loadNewer).not.toHaveBeenCalled()
    g.maybePage(atTop(), a)
    expect(a.loadOlder).toHaveBeenCalledTimes(1)
    expect(a.loadNewer).not.toHaveBeenCalled()
    g.maybePage(atBottom(), a)
    expect(a.loadNewer).toHaveBeenCalledTimes(1)
    expect(a.loadOlder).toHaveBeenCalledTimes(1)
  })

  it('the threshold is EDGE_PX from either end', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.gestureStart()
    g.maybePage({ scrollTop: EDGE_PX, scrollHeight: 10_000, clientHeight: 800 }, a)
    expect(a.loadOlder).not.toHaveBeenCalled()
    g.maybePage({ scrollTop: EDGE_PX - 1, scrollHeight: 10_000, clientHeight: 800 }, a)
    expect(a.loadOlder).toHaveBeenCalledTimes(1)
    g.maybePage({ scrollTop: 10_000 - 800 - EDGE_PX, scrollHeight: 10_000, clientHeight: 800 }, a)
    expect(a.loadNewer).not.toHaveBeenCalled()
    g.maybePage(
      { scrollTop: 10_000 - 800 - EDGE_PX + 1, scrollHeight: 10_000, clientHeight: 800 },
      a,
    )
    expect(a.loadNewer).toHaveBeenCalledTimes(1)
  })

  // The bug from pitfall #21, in the shape it takes on the web.
  it('a programmatic scroll closes the gate: the landing of open()/jumpTo() cannot page', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.gestureStart() // the user was scrolling a moment ago…
    g.programmaticScroll() // …then tapped a hit and we scroll to the anchor
    expect(g.userDriving).toBe(false)
    // the browser now reports our scroll exactly like a user's, several times over as the
    // rows lay out (§4: scrollTo is re-issued on every layout change)
    for (let i = 0; i < 5; i++) {
      g.noteScroll()
      g.maybePage(atTop(), a)
      g.programmaticScroll()
    }
    expect(a.loadOlder).not.toHaveBeenCalled()
    expect(a.loadNewer).not.toHaveBeenCalled()
  })

  it('a landing at the very bottom (open()) does not load newer either', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.programmaticScroll()
    g.noteScroll()
    g.maybePage(atBottom(), a)
    expect(a.loadNewer).not.toHaveBeenCalled()
  })

  // Failure mode 2 of §4: set on drag start and never cleared, so the *next* programmatic
  // scroll pages. Both endings have to clear it.
  it('a drag that ends with no momentum clears the flag once the list goes quiet', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.gestureStart()
    g.noteScroll() // one scroll while the finger is down
    g.gestureEnd() // released, nothing coasting
    expect(g.userDriving).toBe(true) // …not yet: momentum may still start
    vi.advanceTimersByTime(COAST_MS - 1)
    expect(g.userDriving).toBe(true)
    vi.advanceTimersByTime(1)
    expect(g.userDriving).toBe(false) // quiet ⇒ the gesture is over
    g.maybePage(atTop(), a)
    expect(a.loadOlder).not.toHaveBeenCalled()
  })

  it('momentum after the finger leaves still pages, and the flag dies with the coast', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.gestureStart()
    g.gestureEnd() // flick: the finger is gone but the list keeps moving
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(COAST_MS - 50)
      g.noteScroll() // each momentum frame re-arms the coast
      expect(g.userDriving).toBe(true)
    }
    g.maybePage(atTop(), a)
    expect(a.loadOlder).toHaveBeenCalledTimes(1) // user-caused: this one must page
    vi.advanceTimersByTime(COAST_MS)
    expect(g.userDriving).toBe(false)
    g.maybePage(atTop(), a)
    expect(a.loadOlder).toHaveBeenCalledTimes(1) // and stops once the coast is over
  })

  it('a held pointer keeps the gate open however long the drag lasts', () => {
    const g = new ScrollProvenance()
    g.gestureStart()
    vi.advanceTimersByTime(COAST_MS * 10) // a slow drag with no scroll events at all
    expect(g.userDriving).toBe(true)
    g.gestureEnd()
    vi.advanceTimersByTime(COAST_MS)
    expect(g.userDriving).toBe(false)
  })

  it('wheel/trackpad opens the gate and the coast closes it', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.wheel()
    g.noteScroll()
    g.maybePage(atTop(), a)
    expect(a.loadOlder).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(COAST_MS + 1)
    expect(g.userDriving).toBe(false)
    g.maybePage(atTop(), a)
    expect(a.loadOlder).toHaveBeenCalledTimes(1)
  })

  // §4: "ANY user input that scrolls … AND keyboard". A keyboard-only user reaches the top of
  // the loaded window with PageUp; without this they would never get another page.
  it('PageUp arms the gate and the scroll it causes pages', () => {
    const g = new ScrollProvenance()
    const a = spies()
    const armed = g.keydown('PageUp', { tagName: 'DIV' })
    expect(armed).toBe(true)
    expect(g.userDriving).toBe(true)
    g.noteScroll() // the browser scrolls the list and reports it, exactly like a wheel
    g.maybePage(atTop(), a)
    expect(a.loadOlder).toHaveBeenCalledTimes(1)
  })

  it('every scrolling key arms it; typing keys and Tab/Enter do not', () => {
    const g = new ScrollProvenance()
    for (const key of ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']) {
      g.programmaticScroll()
      expect([key, g.keydown(key, { tagName: 'DIV' })]).toEqual([key, true])
      expect([key, g.userDriving]).toEqual([key, true])
    }
    for (const key of ['a', 'A', '🌊', 'Tab', 'Enter', 'Escape', 'Shift', 'Backspace']) {
      g.programmaticScroll()
      expect([key, g.keydown(key, { tagName: 'DIV' })]).toEqual([key, false])
      expect([key, g.userDriving]).toEqual([key, false])
    }
  })

  it('a keystroke in the search box never arms the gate — typing is not scrolling', () => {
    const g = new ScrollProvenance()
    const a = spies()
    const input = { tagName: 'INPUT' }
    // the whole word, including the space, which *is* a scrolling key outside a field
    for (const key of ['b', 'a', 'k', 'e', 'r', 'y', ' ', 'Home', 'End', 'ArrowUp']) {
      expect([key, g.keydown(key, input)]).toEqual([key, false])
    }
    expect(g.userDriving).toBe(false)
    // …so the programmatic scroll that follows (the panel opening, a jump) cannot page
    g.noteScroll()
    g.maybePage(atTop(), a)
    expect(a.loadOlder).not.toHaveBeenCalled()
    // same for a textarea and a rich-text field
    expect(g.keydown('PageDown', { tagName: 'TEXTAREA' })).toBe(false)
    expect(g.keydown('PageDown', { tagName: 'DIV', isContentEditable: true })).toBe(false)
    expect(g.userDriving).toBe(false)
  })

  it('a scrolling key is closed by the coast timer, just like a drag', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.keydown('PageUp', { tagName: 'DIV' })
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(COAST_MS - 50) // key repeat / smooth scrolling keeps it alive
      g.noteScroll()
      expect(g.userDriving).toBe(true)
    }
    vi.advanceTimersByTime(COAST_MS)
    expect(g.userDriving).toBe(false)
    g.maybePage(atTop(), a)
    expect(a.loadOlder).not.toHaveBeenCalled()
  })

  it('isTextEntry: the target check on its own', () => {
    expect(isTextEntry(null)).toBe(false)
    expect(isTextEntry(undefined)).toBe(false)
    expect(isTextEntry({ tagName: 'DIV' })).toBe(false)
    expect(isTextEntry({ tagName: 'BODY' })).toBe(false)
    expect(isTextEntry({ tagName: 'input' })).toBe(true) // tag case is not guaranteed
    expect(isTextEntry({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isTextEntry({ tagName: 'SELECT' })).toBe(true)
    expect(isTextEntry({ tagName: 'SPAN', isContentEditable: true })).toBe(true)
  })

  it('our own scroll events never resurrect a closed gate', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.wheel()
    g.programmaticScroll() // e.g. keepViewport() adjusting scrollTop after a prepend
    for (let i = 0; i < 10; i++) {
      g.noteScroll()
      vi.advanceTimersByTime(10)
    }
    expect(g.userDriving).toBe(false)
    g.maybePage(atTop(), a)
    expect(a.loadOlder).not.toHaveBeenCalled()
  })

  it('dispose() closes the gate and cancels the coast timer', () => {
    const g = new ScrollProvenance()
    const a = spies()
    g.gestureStart()
    g.dispose()
    expect(g.userDriving).toBe(false)
    vi.advanceTimersByTime(COAST_MS * 2) // no timer left to fire
    g.maybePage(atTop(), a)
    expect(a.loadOlder).not.toHaveBeenCalled()
  })

  it('§9 item 1, in miniature: the whole landing of open() pages nothing', () => {
    const g = new ScrollProvenance(),
      a = spies()
    // open() → scrollTo('bottom') on every layout callback, then the settle correction.
    // Each one is followed by the browser's scroll event; the list is short enough that the
    // bottom landing is also within EDGE_PX of the top.
    const shortList: ScrollMetrics = { scrollTop: 40, scrollHeight: 840, clientHeight: 800 }
    for (let i = 0; i < 4; i++) {
      g.programmaticScroll()
      g.noteScroll()
      g.maybePage(shortList, a)
    }
    g.programmaticScroll() // settle: positions the list and nothing else — no maybePage here
    g.noteScroll()
    g.maybePage(shortList, a)
    expect(a.loadOlder).not.toHaveBeenCalled()
    expect(a.loadNewer).not.toHaveBeenCalled()
    // …and the user's first flick afterwards does page
    g.gestureStart()
    g.maybePage(shortList, a)
    expect(a.loadOlder).toHaveBeenCalledTimes(1)
    expect(a.loadNewer).toHaveBeenCalledTimes(1)
  })
})

describe('keydown reports whether it armed the gate (App only evaluates paging when it did)', () => {
  it('returns true for a scrolling key outside a field, false otherwise', () => {
    const gate = new ScrollProvenance()
    expect(gate.keydown('PageUp', null)).toBe(true)
    expect(gate.keydown('e', null)).toBe(false)
    expect(gate.keydown('PageUp', { tagName: 'INPUT' })).toBe(false)
  })

  it('a rejected keystroke does not re-open a gate that a wheel left open', () => {
    // the sharp case: wheel armed the gate, then the user types in the search box. The scroll
    // position has not changed, so evaluating again could only page without being asked.
    const gate = new ScrollProvenance()
    gate.wheel()
    expect(gate.userDriving).toBe(true)
    expect(gate.keydown('a', { tagName: 'INPUT' })).toBe(false) // App skips evaluatePaging()
  })
})
