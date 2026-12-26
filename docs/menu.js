/* Handy: Deep Scope und Wal-Radar hinter einem kleinen Pfeil in der Kopfzeile.
   Am Laptop ist der Pfeil ausgeblendet und die Links stehen wie gewohnt da. */
(function () {
  var header = document.querySelector('header');
  var btn = header && header.querySelector('.menu-toggle');
  if (!btn) return;
  function set(open) {
    header.classList.toggle('menu-open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'Tools schließen' : 'Tools öffnen');
  }
  btn.addEventListener('click', function (e) { e.stopPropagation(); set(!header.classList.contains('menu-open')); });
  document.addEventListener('click', function (e) { if (!header.contains(e.target)) set(false); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') set(false); });
})();
