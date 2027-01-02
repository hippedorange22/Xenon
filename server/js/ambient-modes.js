'use strict';
// Blackout and Lights out, as the server reports them: each is off, entering, on
// or leaving, plus a result per part (monitors, brightness, lights). Placeholder:
// it exposes the state (window.AmbientModes.state, <body data-blackout
// data-lights-out>, an 'ambient-modes' event) and draws nothing yet.
(function () {
  const api = {
    state: null,
    update(state) {
      if (!state) return;
      api.state = state;
      document.body.dataset.blackout = state.blackout;
      document.body.dataset.lightsOut = state.lightsOut;
      if (window.Deck) window.Deck.refreshStates({ blackout: state.blackout, lightsOut: state.lightsOut });
      window.dispatchEvent(new CustomEvent('ambient-modes', { detail: state }));
    },
    run(type, mode) {
      return fetch('/actions/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, mode }) })
        .then((r) => r.json());
    },
  };
  window.AmbientModes = api;
})();
