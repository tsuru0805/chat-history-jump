// The scroll-provenance gate — docs/client-algorithm.md §4 ("The scroll-provenance gate")
// and pitfalls #21.
//
// Every platform reports a programmatic scroll through the same channel as a real one: on
// iOS `scrollToEnd` / `scrollToIndex` emit onMomentumScrollBegin/End exactly like a flick
// does. If paging is gated on "we got a scroll callback near the top", the very first
// landing scroll of `open()` calls loadOlder(), which releases the pending anchor (§4 rule 3)
// and prepends a page — the app opens in the middle of the archive and it *looks* like a
// landing bug.
//
// So the provenance is modelled as one explicit boolean, never guessed from event types:
//
//   on drag start:                 userDriving = true
//   on drag end with no momentum:  userDriving = false
//   on momentum end:               userDriving = false
//   before any programmatic scroll (landing / jump): userDriving = false
//
// It lives here, framework-free, because it is the piece all three reference clients got
// wrong: keeping it out of the view makes the sequences (drag → drag-end → programmatic
// scroll) unit-testable instead of "verify by flicking on a simulator".

/** How close (in viewports) to an edge a *user* scroll must be before we page. */
export const EDGE_THRESHOLD_VIEWPORTS = 0.75;

/**
 * How long to wait for `onMomentumScrollBegin` after a drag that looked like it would coast.
 * If the coast never starts (or the platform gave us no velocity to judge by), the gate
 * closes anyway — the flag must never be able to stick at `true`.
 */
export const MOMENTUM_GRACE_MS = 150;

/** Below this |velocity.y| (points/ms, iOS) a drag ends dead: no momentum will follow. */
export const MOMENTUM_VELOCITY_EPSILON = 0.01;

/**
 * `userDriving`, spelled out. Two independent halves of one gesture:
 *  * `dragging`  — a finger is on the glass;
 *  * `coasting`  — the drag ended and the momentum *it* caused is still running.
 * `momentumConfirmed` only exists so the grace timeout can tell "the coast never started"
 * from "the coast is running".
 */
export interface GateState {
  dragging: boolean;
  coasting: boolean;
  momentumConfirmed: boolean;
}

export const idleGate = (): GateState => ({
  dragging: false,
  coasting: false,
  momentumConfirmed: false,
});

export function isUserDriving(g: GateState): boolean {
  return g.dragging || g.coasting;
}

export type GateEvent =
  | { type: 'dragStart' }
  /** `momentumExpected` comes from the drag-end velocity (see `momentumExpected()`). */
  | { type: 'dragEnd'; momentumExpected: boolean }
  | { type: 'momentumBegin' }
  | { type: 'momentumEnd' }
  /** The coast we predicted at drag-end never began — close the gate (fallback, never a no-op). */
  | { type: 'momentumMissing' }
  /** Our own scrolling: landing, jump, anything the code asked for. */
  | { type: 'programmatic' };

export function gateReduce(g: GateState, e: GateEvent): GateState {
  switch (e.type) {
    case 'dragStart':
      return { dragging: true, coasting: false, momentumConfirmed: false };
    case 'dragEnd':
      // The finger left the glass. Provenance survives *only* for momentum that belongs to
      // this real drag; a drag that stops dead ends the gesture here and now.
      return { dragging: false, coasting: e.momentumExpected, momentumConfirmed: false };
    case 'momentumBegin':
      // A programmatic scroll emits this callback too (pitfall #21), so it can only ever
      // confirm a coast that a real gesture already opened the gate for — never open it.
      return isUserDriving(g) ? { ...g, coasting: true, momentumConfirmed: true } : g;
    case 'momentumEnd':
      return { dragging: g.dragging, coasting: false, momentumConfirmed: false };
    case 'momentumMissing':
      if (g.dragging || g.momentumConfirmed) return g; // a real gesture is still running
      return idleGate();
    case 'programmatic':
      return idleGate();
  }
}

/**
 * Will a coast follow this drag? iOS reports the release velocity; a drag that stops dead
 * reports ~0. When the platform reports nothing we assume a coast *may* follow and let the
 * grace timeout close the gate — assuming "no momentum" would drop the page the user is
 * flicking towards, assuming "momentum" only costs `MOMENTUM_GRACE_MS` of provenance.
 */
export function momentumExpected(velocity?: { x: number; y: number } | null): boolean {
  if (!velocity) return true;
  return Math.abs(velocity.y) > MOMENTUM_VELOCITY_EPSILON;
}

export interface EdgeMetrics {
  offsetY: number;
  contentHeight: number;
  viewportHeight: number;
}

/** What the stream can page right now — read from the store at event time. */
export interface PagingCaps {
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  loadingOlder: boolean;
  loadingNewer: boolean;
}

export interface PageIntent {
  older: boolean;
  newer: boolean;
}

const NO_PAGE: PageIntent = { older: false, newer: false };

/** §4: `maybePage()` — our own scrolling never pages, whatever the offset says. */
export function pageDecision(g: GateState, m: EdgeMetrics, caps: PagingCaps): PageIntent {
  if (!isUserDriving(g)) return NO_PAGE;
  const threshold = m.viewportHeight * EDGE_THRESHOLD_VIEWPORTS;
  const fromEnd = m.contentHeight - m.viewportHeight - m.offsetY;
  return {
    older: m.offsetY <= threshold && caps.hasMoreBefore && !caps.loadingOlder,
    newer: fromEnd <= threshold && caps.hasMoreAfter && !caps.loadingNewer,
  };
}

/**
 * The gate as the list uses it: one call per scroll callback, each returning what to page.
 * Deterministic and timer-free — the view owns the `MOMENTUM_GRACE_MS` timer and calls
 * `momentumGraceExpired()`, so every sequence in here is reproducible in a test.
 */
export class ScrollGate {
  private g: GateState = idleGate();

  get state(): GateState {
    return this.g;
  }

  get userDriving(): boolean {
    return isUserDriving(this.g);
  }

  /** A coast was predicted at drag-end and has not reported itself yet: arm the grace timer. */
  get awaitingMomentum(): boolean {
    return this.g.coasting && !this.g.momentumConfirmed;
  }

  dragBegin(m: EdgeMetrics, caps: PagingCaps): PageIntent {
    this.g = gateReduce(this.g, { type: 'dragStart' });
    return pageDecision(this.g, m, caps);
  }

  scroll(m: EdgeMetrics, caps: PagingCaps): PageIntent {
    return pageDecision(this.g, m, caps);
  }

  /** The sample at drag-end is still the user's — decide on it, *then* close the gate. */
  dragEnd(m: EdgeMetrics, caps: PagingCaps, velocity?: { x: number; y: number } | null): PageIntent {
    const before = this.g;
    this.g = gateReduce(this.g, { type: 'dragEnd', momentumExpected: momentumExpected(velocity) });
    return pageDecision(before, m, caps);
  }

  momentumBegin(): void {
    this.g = gateReduce(this.g, { type: 'momentumBegin' });
  }

  /** Same shape as `dragEnd`: the coast's last sample belongs to the gesture that caused it. */
  momentumEnd(m: EdgeMetrics, caps: PagingCaps): PageIntent {
    const before = this.g;
    this.g = gateReduce(this.g, { type: 'momentumEnd' });
    return pageDecision(before, m, caps);
  }

  momentumGraceExpired(): void {
    this.g = gateReduce(this.g, { type: 'momentumMissing' });
  }

  programmatic(): void {
    this.g = gateReduce(this.g, { type: 'programmatic' });
  }
}
