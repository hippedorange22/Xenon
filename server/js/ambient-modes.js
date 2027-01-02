'use strict';
// Blackout and Lights out, as the server reports them: each is off, entering, on
// or leaving, plus a result per part (monitors, brightness, lights). Placeholder:
// it exposes the state (window.AmbientModes.state, <body data-blackout
// data-lights-out>, an 'ambient-modes' event) and draws nothing yet.
(function () {
  const api = {
    state: null,
    covered: false,
    update(state) {
      if (!state) return;
      api.state = state;
      document.body.dataset.blackout = state.blackout;
      document.body.dataset.lightsOut = state.lightsOut;
      if (window.Deck) window.Deck.refreshStates({ blackout: state.blackout, lightsOut: state.lightsOut });
      window.dispatchEvent(new CustomEvent('ambient-modes', { detail: state }));
    },
    // Idle mode's panel is in front of this page. Everything that pauses while the page
    // is hidden (canvases, polling, the visualizer) listens to document.hidden, so this
    // makes the page count as hidden; CSS animations are paused by the class.
    cover(covered) {
      if (covered === api.covered) return;
      api.covered = covered;
      if (covered) Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      else delete document.hidden;
      document.documentElement.classList.toggle('idle-covered', covered);
      document.dispatchEvent(new Event('visibilitychange'));
    },
    run(type, mode) {
      return fetch('/actions/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, mode }) })
        .then((r) => r.json());
    },
  };
  const style = document.createElement('style');
  style.textContent = '.idle-covered *, .idle-covered *::before, .idle-covered *::after { animation-play-state: paused !important; }';
  document.head.append(style);
  window.AmbientModes = api;
})();
