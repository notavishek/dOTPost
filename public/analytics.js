// Vercel Web Analytics (plain HTML, CSP-safe external script).
// Skips localhost/loopback so self-hosted dev stays free of 404 console noise.
(() => {
  const host = window.location.hostname;
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return;
  window.va =
    window.va ||
    function () {
      (window.vaq = window.vaq || []).push(arguments);
    };
  const script = document.createElement('script');
  script.defer = true;
  script.src = '/_vercel/insights/script.js';
  document.head.appendChild(script);
})();
