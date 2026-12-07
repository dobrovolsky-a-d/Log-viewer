function attachTouchChart(div) {
  const surface = document.createElement('div');
  surface.className = 'plot-touch-surface';
  div.style.position = 'relative';
  div.append(surface);

  let tap;
  let pinch;
  const distance = touches => Math.hypot(
    touches[0].clientX - touches[1].clientX,
    touches[0].clientY - touches[1].clientY
  );
  const midpoint = touches => (touches[0].clientX + touches[1].clientX) / 2;
  const axisPixel = clientX => clientX - div.getBoundingClientRect().left - div._fullLayout.xaxis._offset;

  surface.addEventListener('touchstart', event => {
    if (event.touches.length === 1) {
      const touch = event.touches[0];
      tap = { x: touch.clientX, y: touch.clientY };
      return;
    }
    tap = null;
    if (event.touches.length !== 2) return;
    const axis = div._fullLayout.xaxis;
    const span = distance(event.touches);
    if (span < 1 || !axis?._length) return;
    pinch = {
      span,
      width: axis._length,
      range: axis.range.slice(),
      anchor: axis.p2l(axisPixel(midpoint(event.touches))),
      next: null,
    };
    event.preventDefault();
  }, { passive: false });

  surface.addEventListener('touchmove', event => {
    if (!pinch || event.touches.length !== 2) return;
    event.preventDefault();
    const scale = Math.max(0.1, Math.min(10, pinch.span / Math.max(1, distance(event.touches))));
    const width = (pinch.range[1] - pinch.range[0]) * scale;
    const offset = axisPixel(midpoint(event.touches)) / pinch.width;
    const start = pinch.anchor - width * offset;
    pinch.next = [start, start + width];
  }, { passive: false });

  surface.addEventListener('touchend', event => {
    if (pinch) {
      if (pinch.next) {
        const [start, end] = pinch.next;
        Plotly.relayout(div, { 'xaxis.range[0]': start, 'xaxis.range[1]': end });
      }
      pinch = null;
      return;
    }
    const touch = event.changedTouches[0];
    if (!tap || Math.hypot(touch.clientX - tap.x, touch.clientY - tap.y) > 10) return;
    tap = null;
    const axis = div._fullLayout.xaxis;
    const pixel = axisPixel(touch.clientX);
    if (pixel < 0 || pixel > axis._length) return;
    const value = axis.p2l(pixel);
    updateCrosshairBar(value);
    togglePinAt(div, value);
    event.preventDefault();
  }, { passive: false });

  surface.addEventListener('touchcancel', () => {
    tap = null;
    pinch = null;
  });
}

sidebarToggle.addEventListener('click', () => {
  sidebarToggle.setAttribute('aria-expanded', String(!sidebar.classList.contains('collapsed')));
});

const themeButton = $('themeButton');
const themeMeta = document.querySelector('meta[name="theme-color"]');

function updateThemeButton() {
  const dark = document.documentElement.dataset.theme === 'dark';
  themeButton.setAttribute('aria-pressed', String(dark));
  themeButton.firstElementChild.textContent = dark ? '\u2600' : '\u263E';
  themeMeta.content = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
}

themeButton.addEventListener('click', () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('dbr:viewer-theme', theme); } catch {}
  updateThemeButton();
  window.dispatchEvent(new Event('themechange'));
});
updateThemeButton();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(error => console.warn('Offline cache:', error));
}
