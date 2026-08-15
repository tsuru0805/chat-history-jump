// The scroll-provenance gate — docs/client-algorithm.md §4 "The scroll-provenance gate",
// pitfall #21.
//
// The browser reports a programmatic scroll through exactly the same `scroll` event as a
// real one, so paging can never be armed by `scroll` alone: the landing scroll of
// open()/jumpTo() reports "you are at the top", which pages, which releases the pending
// anchor (§4 rule 3), which prepends 40 rows — the app opens in the middle of the history
// and it looks like a landing bug.
//
// Provenance is not recoverable after the fact, so it is tracked as one explicit boolean,
// set from a real gesture and cleared before every programmatic scroll. Two web-specific
// notes:
//
//  * there is no "momentum end" event, so a gesture is considered over once the scrolling it
//    caused has been quiet for COAST_MS. Every scroll event during the coast re-arms it,
//    which is what makes flick-with-momentum page and drag-that-stops-dead stop paging (the
//    second of the three failure modes in §4);
//  * `wheel` and `keydown` have no end at all — they only ever pulse, so they rely on the
//    same coast timer.
//
// §4 says "ANY user input that scrolls", and that includes the keyboard: arrows,
// PageUp/PageDown, Home/End and space all scroll a list. Forgetting them locks keyboard-only
// users out of paging entirely — they reach the top of the loaded window and nothing more
// ever arrives. Typing is not scrolling, so keys coming from a text field never arm the gate.
//
// Framework-free on purpose: App.tsx wires DOM events to these methods and the unit test
// drives them directly. The gate is where the bug lives, so it has to be where a test can
// reach it.

/** "near top / near bottom" threshold for paging, in CSS pixels. */
export const EDGE_PX = 200

/** How long after the last user-caused scroll the gesture is considered finished. */
export const COAST_MS = 250

export interface ScrollMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export interface PagingActions {
  loadOlder(): void
  loadNewer(): void
}

export interface ProvenanceOptions {
  edgePx?: number
  coastMs?: number
}

/** The keys that scroll a list. `' '` is space; the older `'Spacebar'` spelling is accepted
 *  too. Everything else — letters, Tab, Enter, modifiers — is not scrolling and must not arm
 *  the gate, or every keystroke would leave it open for the next programmatic scroll. */
const SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
])

export function isScrollKey(key: string): boolean {
  return SCROLL_KEYS.has(key)
}

/** Where a key is being typed rather than used to scroll. Structural on purpose (no DOM
 *  types): it takes anything with the two fields a real element has, so the unit test can
 *  pass plain objects. */
export interface KeyTarget {
  tagName?: string
  isContentEditable?: boolean
}

export function isTextEntry(target: KeyTarget | null | undefined): boolean {
  if (!target) return false
  if (target.isContentEditable === true) return true
  const tag = (target.tagName ?? '').toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export class ScrollProvenance {
  /** §4: `userDriving`. False initially — our own scrolling never pages. */
  private driving = false
  /** A pointer/finger is still down: the gesture cannot have ended yet. */
  private held = false
  private timer: ReturnType<typeof setTimeout> | null = null

  readonly edgePx: number
  readonly coastMs: number

  constructor(opts: ProvenanceOptions = {}) {
    this.edgePx = opts.edgePx ?? EDGE_PX
    this.coastMs = opts.coastMs ?? COAST_MS
  }

  get userDriving(): boolean {
    return this.driving
  }

  /** `pointerdown` / `touchstart`: a real gesture began and is still held. */
  gestureStart(): void {
    this.held = true
    this.driving = true
    this.clearTimer()
  }

  /** `wheel`: a user gesture with no end event of its own; the coast timer ends it. */
  wheel(): void {
    this.pulse()
  }

  /**
   * `keydown`: the keyboard is a scrolling input too (§4). Arms only for keys that actually
   * scroll, and never for keys typed into a field — a user searching must not leave the gate
   * open for the next programmatic scroll. Like `wheel`, it has no end event: the coast timer
   * closes it once the scrolling the key caused goes quiet.
   *
   * Returns whether it armed the gate (the test reads it; callers may ignore it).
   */
  keydown(key: string, target?: KeyTarget | null): boolean {
    if (isTextEntry(target)) return false
    if (!isScrollKey(key)) return false
    this.pulse()
    return true
  }

  /** A user input that scrolls but has no end event of its own. */
  private pulse(): void {
    this.driving = true
    if (!this.held) this.armCoast()
  }

  /** `pointerup` / `pointercancel` / `touchend` / `touchcancel`: the finger left. Momentum
   *  may still be coasting, so the flag dies with the scrolling, not with the gesture. */
  gestureEnd(): void {
    this.held = false
    if (this.driving) this.armCoast()
  }

  /** Every `scroll` event. While the user's own scrolling is still arriving, keep the flag
   *  alive; a scroll with no gesture behind it (ours) does not resurrect it. */
  noteScroll(): void {
    if (this.driving && !this.held) this.armCoast()
  }

  /** Call before every programmatic scroll (§4). Our own scrolling is never the user's. */
  programmaticScroll(): void {
    this.driving = false
    this.held = false
    this.clearTimer()
  }

  /** §4: `maybePage()`. Does nothing at all unless the user is driving. */
  maybePage(m: ScrollMetrics, actions: PagingActions): void {
    if (!this.driving) return
    if (m.scrollTop < this.edgePx) actions.loadOlder()
    if (m.scrollHeight - m.scrollTop - m.clientHeight < this.edgePx) actions.loadNewer()
  }

  dispose(): void {
    this.clearTimer()
    this.driving = false
    this.held = false
  }

  private armCoast(): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      this.driving = false
    }, this.coastMs)
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }
}
