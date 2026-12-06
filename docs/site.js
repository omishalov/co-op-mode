// Two small things, and nothing else: the room in the hero plays once, and the Copy buttons copy.
// No libraries, and nothing is fetched.

(() => {
  /* ---------- the room in the hero ----------
     The page is written in the illustration's final state, which is what shows without this script and with
     reduced motion. Playing it steps through twelve moments: what has not happened yet is hidden but keeps its
     place, so nothing on the page moves. */
  const demo = document.getElementById('demo');
  const replay = document.getElementById('replay');
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (demo && replay) {
    // When each moment comes, in milliseconds from the start.
    const times = [0, 300, 1000, 1700, 2400, 3200, 3900, 4600, 5300, 5900, 7000, 7600, 8800];
    const last = times.length - 1;
    const said = [...demo.querySelectorAll('.demo-log > li')];
    const waiting = [...demo.querySelectorAll('.demo-line li')];
    const empty = demo.querySelector('.demo-line-empty');
    const seats = [...demo.querySelectorAll('.demo-tab li')];
    const words = (n) => (n === 0 ? 'Nothing yet' : n === 1 ? '1 message' : `${n} messages`);
    let timers = [];
    let watch = null;

    function show(step) {
      for (const li of said) {
        li.classList.toggle('off', step < Number(li.dataset.at));
        if (li.dataset.done) {
          const done = step >= Number(li.dataset.done);
          li.querySelector('.text').classList.toggle('off', !done);
          li.classList.toggle('running', step >= Number(li.dataset.at) && !done);
        }
      }
      let any = false;
      for (const li of waiting) {
        const there = step >= Number(li.dataset.from) && step < Number(li.dataset.to);
        li.hidden = !there;
        any = any || there;
      }
      empty.hidden = any;
      for (const li of seats) {
        const n = li.dataset.runs.split(' ').filter((at) => step >= Number(at)).length;
        const fill = li.querySelector('.fill');
        fill.classList.toggle('n1', n === 1);
        fill.classList.toggle('n2', n >= 2);
        li.querySelector('.count').textContent = words(n);
      }
    }

    function play() {
      for (const t of timers) clearTimeout(t);
      timers = [];
      demo.classList.add('playing');
      show(0);
      times.forEach((ms, step) => {
        if (step === 0) return;
        timers.push(setTimeout(() => {
          show(step);
          if (step === last) demo.classList.remove('playing');
        }, ms));
      });
    }

    function stop() {
      watch?.disconnect();
      for (const t of timers) clearTimeout(t);
      timers = [];
      demo.classList.remove('playing');
      show(last);
    }

    // It plays once, the first time most of it is in view: at once on a wide screen, and on a phone when it
    // is scrolled to. Until then it waits at its start, out of sight.
    if (!still.matches) {
      replay.hidden = false;
      if ('IntersectionObserver' in window) {
        show(0);
        demo.classList.add('playing');
        watch = new IntersectionObserver((seen) => {
          if (!seen.some((e) => e.isIntersecting)) return;
          watch.disconnect();
          play();
        }, { threshold: 0.4 });
        watch.observe(demo);
      } else play();
    }
    replay.addEventListener('click', () => play());
    // Someone who turns on reduced motion part way gets the final state at once.
    still.addEventListener('change', () => {
      if (still.matches && demo.classList.contains('playing')) stop();
      replay.hidden = still.matches;
    });
  }

  /* ---------- Copy buttons ---------- */
  const status = document.getElementById('copy-status');
  for (const button of document.querySelectorAll('button[data-copy]')) {
    const label = button.textContent;
    let back = 0;
    const say = (text, told) => {
      button.textContent = text;
      if (status) status.textContent = told;
      clearTimeout(back);
      back = setTimeout(() => (button.textContent = label), 2000);
    };
    button.addEventListener('click', async () => {
      const code = document.getElementById(button.dataset.copy);
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code.textContent);
        say('Copied', 'Copied to the clipboard.');
      } catch {
        // No clipboard here (an older browser, or a page not served over HTTPS): select the text instead.
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        say('Selected', 'The command is selected. Copy it with your keyboard.');
      }
    });
  }
})();
