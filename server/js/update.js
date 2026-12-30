'use strict';

// Updates are switched off in this personal build: nothing here contacts GitHub,
// and there is no update prompt, badge or "What's New" popup. The object below
// stays because the original desktop shell looks for `nativeOrchestrate` and
// would otherwise try to offer its own dashboard update.
(function () {
  const none = () => Promise.resolve(null);
  window.XenonUpdate = {
    check: none,
    openModal() {},
    refresh: none,
    nativeOrchestrate: none,
  };
})();
