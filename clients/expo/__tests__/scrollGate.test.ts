// docs/client-algorithm.md §4 "The scroll-provenance gate" + pitfalls #21.
//
// The sequences below are the ones a simulator cannot check reliably: a programmatic scroll
// emits the same callbacks a finger does, so the only observable difference is what the gate
// remembers about *why* the list is moving.

import {
  EDGE_THRESHOLD_VIEWPORTS,
  ScrollGate,
  gateReduce,
  idleGate,
  isUserDriving,
  momentumExpected,
  pageDecision,
  type EdgeMetrics,
  type PagingCaps,
} from '../src/scrollGate';

const VIEWPORT = 800;
const CONTENT = 8000;
/** Both edges reachable, nothing in flight. */
const CAPS: PagingCaps = {
  hasMoreBefore: true,
  hasMoreAfter: true,
  loadingOlder: false,
  loadingNewer: false,
};

const at = (offsetY: number): EdgeMetrics => ({
  offsetY,
  contentHeight: CONTENT,
  viewportHeight: VIEWPORT,
});
const TOP = at(0);
const MIDDLE = at(CONTENT / 2);
const BOTTOM = at(CONTENT - VIEWPORT);

/** A flick: iOS reports the release velocity in points/ms. A dead stop reports ~0. */
const FLICK = { x: 0, y: -1.4 };
const DEAD_STOP = { x: 0, y: 0 };

describe('the gate is closed unless a finger opened it', () => {
  test('a fresh gate never pages, however close to an edge the list is', () => {
    const g = new ScrollGate();
    expect(g.userDriving).toBe(false);
    expect(g.scroll(TOP, CAPS)).toEqual({ older: false, newer: false });
    expect(g.scroll(BOTTOM, CAPS)).toEqual({ older: false, newer: false });
    // this is the landing of open(): momentum callbacks, at offset 0, from *our* scroll
    expect(g.momentumEnd(TOP, CAPS)).toEqual({ older: false, newer: false });
    expect(g.userDriving).toBe(false);
  });

  test('drag → near top → pages older', () => {
    const g = new ScrollGate();
    expect(g.dragBegin(MIDDLE, CAPS)).toEqual({ older: false, newer: false });
    expect(g.userDriving).toBe(true);
    expect(g.scroll(TOP, CAPS)).toEqual({ older: true, newer: false });
  });

  test('drag → near bottom → pages newer', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    expect(g.scroll(BOTTOM, CAPS)).toEqual({ older: false, newer: true });
  });

  test('the threshold is 0.75 viewports from the edge', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    const edge = VIEWPORT * EDGE_THRESHOLD_VIEWPORTS;
    expect(g.scroll(at(edge + 1), CAPS).older).toBe(false);
    expect(g.scroll(at(edge), CAPS).older).toBe(true);
  });

  test('what the stream cannot do is not requested', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    expect(g.scroll(TOP, { ...CAPS, hasMoreBefore: false }).older).toBe(false);
    expect(g.scroll(TOP, { ...CAPS, loadingOlder: true }).older).toBe(false);
    expect(g.scroll(BOTTOM, { ...CAPS, hasMoreAfter: false }).newer).toBe(false);
    expect(g.scroll(BOTTOM, { ...CAPS, loadingNewer: true }).newer).toBe(false);
  });
});

describe('a gesture that ends must close the gate', () => {
  // The bug this file exists for: `userDragging` was set on drag start and only ever cleared
  // by momentum-end, so a slow drag (or a flick that stops dead) left it `true` for good and
  // the next programmatic scroll paged — the app then "opens in the middle of the archive".
  test('drag start → drag end without momentum → programmatic scroll does NOT page', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    g.dragEnd(MIDDLE, CAPS, DEAD_STOP);
    expect(g.userDriving).toBe(false);
    expect(g.awaitingMomentum).toBe(false); // nothing to wait for: no grace timer needed

    g.programmatic(); // open()/jumpTo() landing starts here
    expect(g.scroll(TOP, CAPS)).toEqual({ older: false, newer: false });
    expect(g.momentumEnd(TOP, CAPS)).toEqual({ older: false, newer: false });
  });

  test('drag → momentum → momentum end → programmatic scroll does NOT page', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    g.dragEnd(MIDDLE, CAPS, FLICK);
    expect(g.userDriving).toBe(true); // the coast still belongs to the finger
    g.momentumBegin();
    expect(g.scroll(at(3000), CAPS)).toEqual({ older: false, newer: false }); // mid-list
    g.momentumEnd(at(3000), CAPS);
    expect(g.userDriving).toBe(false);

    g.programmatic();
    expect(g.scroll(TOP, CAPS)).toEqual({ older: false, newer: false });
    expect(g.momentumEnd(TOP, CAPS)).toEqual({ older: false, newer: false });
  });

  test('the coast a real flick caused still pages', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    g.dragEnd(MIDDLE, CAPS, FLICK);
    g.momentumBegin();
    expect(g.scroll(at(100), CAPS)).toEqual({ older: true, newer: false });
    // and the last sample of that coast is still the user's
    expect(g.momentumEnd(TOP, CAPS)).toEqual({ older: true, newer: false });
    expect(g.userDriving).toBe(false); // …but the gate is shut afterwards
  });

  test('the sample at drag-end is the user last word', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    expect(g.dragEnd(TOP, CAPS, DEAD_STOP)).toEqual({ older: true, newer: false });
    expect(g.userDriving).toBe(false);
  });

  test('a predicted coast that never starts is closed by the grace timeout', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    g.dragEnd(MIDDLE, CAPS, FLICK); // velocity said "a coast is coming"
    expect(g.awaitingMomentum).toBe(true);
    g.momentumGraceExpired(); // …it never did (or the platform lied)
    expect(g.userDriving).toBe(false);
    expect(g.scroll(TOP, CAPS)).toEqual({ older: false, newer: false });
  });

  test('the grace timeout cannot shut a coast that is actually running', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    g.dragEnd(MIDDLE, CAPS, FLICK);
    g.momentumBegin();
    expect(g.awaitingMomentum).toBe(false);
    g.momentumGraceExpired(); // a late timer
    expect(g.userDriving).toBe(true);
  });

  test('a new drag during a coast keeps the gate open and re-anchors it', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    g.dragEnd(MIDDLE, CAPS, FLICK);
    g.dragBegin(MIDDLE, CAPS); // finger back on the glass, stopping the coast
    expect(g.state).toEqual({ dragging: true, coasting: false, momentumConfirmed: false });
    g.momentumEnd(MIDDLE, CAPS); // the interrupted coast reports itself
    expect(g.userDriving).toBe(true); // the finger is still down
    g.dragEnd(TOP, CAPS, DEAD_STOP);
    expect(g.userDriving).toBe(false);
  });
});

describe('momentum callbacks alone never open the gate (pitfall #21)', () => {
  test('a programmatic scroll that emits momentumBegin/End stays closed', () => {
    const g = new ScrollGate();
    g.programmatic();
    g.momentumBegin(); // scrollToEnd() emits this exactly like a flick does
    expect(g.userDriving).toBe(false);
    expect(g.scroll(TOP, CAPS)).toEqual({ older: false, newer: false });
    expect(g.momentumEnd(TOP, CAPS)).toEqual({ older: false, newer: false });
  });

  test('a programmatic scroll mid-gesture closes the gate', () => {
    const g = new ScrollGate();
    g.dragBegin(MIDDLE, CAPS);
    g.programmatic(); // e.g. a search hit tapped while the list was being dragged
    expect(g.state).toEqual(idleGate());
    expect(g.scroll(TOP, CAPS)).toEqual({ older: false, newer: false });
  });
});

describe('the reducer, directly', () => {
  test('every event is total and terminates in a known state', () => {
    let g = idleGate();
    expect(isUserDriving(g)).toBe(false);
    g = gateReduce(g, { type: 'dragStart' });
    expect(isUserDriving(g)).toBe(true);
    g = gateReduce(g, { type: 'dragEnd', momentumExpected: false });
    expect(isUserDriving(g)).toBe(false);
    g = gateReduce(g, { type: 'momentumBegin' }); // not ours: no effect
    expect(g).toEqual(idleGate());
    g = gateReduce(g, { type: 'momentumEnd' });
    expect(g).toEqual(idleGate());
    g = gateReduce(g, { type: 'momentumMissing' });
    expect(g).toEqual(idleGate());
    g = gateReduce(g, { type: 'programmatic' });
    expect(g).toEqual(idleGate());
  });

  test('velocity decides whether a coast is expected; no velocity means "assume yes"', () => {
    expect(momentumExpected({ x: 0, y: -1.4 })).toBe(true);
    expect(momentumExpected({ x: 0, y: 0 })).toBe(false);
    expect(momentumExpected({ x: 0, y: 0.005 })).toBe(false); // noise, not a flick
    expect(momentumExpected({ x: 0, y: 0.9 })).toBe(true); // upward flicks count too
    expect(momentumExpected(undefined)).toBe(true); // Android: the grace timeout closes it
    expect(momentumExpected(null)).toBe(true);
  });

  test('pageDecision is a pure function of (gate, metrics, caps)', () => {
    const driving = gateReduce(idleGate(), { type: 'dragStart' });
    expect(pageDecision(idleGate(), TOP, CAPS)).toEqual({ older: false, newer: false });
    expect(pageDecision(driving, TOP, CAPS)).toEqual({ older: true, newer: false });
    // a conversation shorter than the viewport is near both edges at once
    const tiny = { offsetY: 0, contentHeight: 200, viewportHeight: VIEWPORT };
    expect(pageDecision(driving, tiny, CAPS)).toEqual({ older: true, newer: true });
  });
});
