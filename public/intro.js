// The opening slide: the right arrow, Enter, Space or a click opens the board, keeping ?present and ?theme.
// Presenter mode (?present=1, or P) hides the hint at the bottom.
(function () {
  var params = new URLSearchParams(location.search);
  var present = params.get('present');
  if (present !== null) sessionStorage.setItem('nd-present', present === '0' ? '0' : '1');
  var slide = document.getElementById('slide');
  var hint = slide.getAttribute('title');
  var setPresenting = function (on) {
    document.body.classList.toggle('presenting', on);
    // No hover tooltip on stage or in the recording.
    if (on) slide.removeAttribute('title'); else slide.setAttribute('title', hint);
    sessionStorage.setItem('nd-present', on ? '1' : '0');
  };
  setPresenting(sessionStorage.getItem('nd-present') === '1');
  var open = function () {
    var next = new URLSearchParams();
    ['present', 'theme'].forEach(function (k) { if (params.get(k)) next.set(k, params.get(k)); });
    location.href = '/' + (next.toString() ? '?' + next : '');
  };
  document.getElementById('slide').addEventListener('click', open);
  document.addEventListener('keydown', function (event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    var k = event.key;
    if (k === 'ArrowRight' || k === 'Enter' || k === ' ' || k === 'PageDown') { event.preventDefault(); open(); }
    if (k.toLowerCase() === 't') window.ndToggleTheme();
    if (k.toLowerCase() === 'p') setPresenting(!document.body.classList.contains('presenting'));
  });
})();
