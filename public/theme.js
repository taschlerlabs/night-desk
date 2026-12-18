// Light by default, which reads best on most projectors. Dark for an LED wall or a dimmed room: ?theme=dark or
// ?theme=light in the URL, or T on the dashboard. Remembered per device. Runs before the page paints.
(function () {
  var key = 'nd-theme';
  var asked = new URLSearchParams(location.search).get('theme');
  if (asked === 'dark' || asked === 'light') localStorage.setItem(key, asked);
  document.documentElement.dataset.theme = localStorage.getItem(key) === 'dark' ? 'dark' : 'light';
  window.ndSetTheme = function (next) {
    localStorage.setItem(key, next);
    document.documentElement.dataset.theme = next;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = next === 'dark' ? '#0d1220' : '#f5f3ee';
  };
  window.ndToggleTheme = function () {
    window.ndSetTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  };
})();
