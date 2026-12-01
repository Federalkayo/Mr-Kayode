(() => {
  const FRAME_DIR = 'Man_putting_on_glasses_d17e598c-ezgif-split';
  const TOTAL_SOURCE_FRAMES = 238;
  const SOURCE_CROP_Y = 160;
  const SOURCE_CROP_HEIGHT = 960;
  const EDGE_FADE_RATIO = 0.14;
  const MAX_CONCURRENT_LOADS = 6;
  const DAMPING = 14;
  const SNAP_EPSILON = 0.001;
  const CROSSFADE_THRESHOLD = 0.02;

  const canvas = document.querySelector('.scroll-sequence__canvas');
  if (!canvas) return;

  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  // Source sequence uses 24fps-in-30fps pulldown (every 5th frame starting at 3 is an exact duplicate).
  const frameUrls = [];
  for (let i = 1; i <= TOTAL_SOURCE_FRAMES; i += 1) {
    if (i % 5 === 3) continue;
    const padded = String(i).padStart(3, '0');
    frameUrls.push(`${FRAME_DIR}/ezgif-frame-${padded}.png`);
  }

  const frameCount = frameUrls.length;
  const frames = new Array(frameCount).fill(null);
  const frameStates = new Uint8Array(frameCount); // 0 = idle, 1 = loading, 2 = ready, 3 = error
  const loadQueue = [];

  let activeLoads = 0;
  let canvasCssWidth = 0;
  let canvasCssHeight = 0;
  let canvasDpr = 1;
  let targetFrame = 0;
  let currentFrame = 0;
  let lastDrawnKey = '';
  let rafId = 0;
  let lastTimestamp = 0;

  const fgCanvas = document.createElement('canvas');
  const fgCtx = fgCanvas.getContext('2d');

  const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let prefersReducedMotion = reducedMotionQuery.matches;

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function getScrollProgress() {
    const scrollable = document.documentElement.scrollHeight - document.documentElement.clientHeight;
    if (scrollable <= 0) return 0;
    return clamp(window.scrollY / scrollable, 0, 1);
  }

  function findNearestReadyIndex(index) {
    const clamped = clamp(Math.round(index), 0, frameCount - 1);
    if (frameStates[clamped] === 2) return clamped;

    for (let offset = 1; offset < frameCount; offset += 1) {
      const right = clamped + offset;
      if (right < frameCount && frameStates[right] === 2) return right;
      const left = clamped - offset;
      if (left >= 0 && frameStates[left] === 2) return left;
    }
    return -1;
  }

  function getContainBox(img) {
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    if (!iw || !ih || !canvasCssWidth || !canvasCssHeight) return null;

    const sx = 0;
    const sy = ih >= SOURCE_CROP_Y + SOURCE_CROP_HEIGHT ? SOURCE_CROP_Y : 0;
    const sw = iw;
    const sh = ih >= SOURCE_CROP_Y + SOURCE_CROP_HEIGHT ? SOURCE_CROP_HEIGHT : ih;

    const scale = Math.min(canvasCssWidth / sw, canvasCssHeight / sh);
    const drawWidth = sw * scale;
    const drawHeight = sh * scale;
    const dx = (canvasCssWidth - drawWidth) * 0.5;
    const dy = (canvasCssHeight - drawHeight) * 0.5;

    return { sx, sy, sw, sh, dx, dy, drawWidth, drawHeight };
  }

  function drawStudioBackdrop() {
    const cx = canvasCssWidth * 0.5;
    const cy = canvasCssHeight * 0.36;
    const radius = Math.max(canvasCssWidth, canvasCssHeight) * 0.72;
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, '#190f09');
    grad.addColorStop(0.55, '#0c0704');
    grad.addColorStop(1, '#050302');

    ctx.globalAlpha = 1;
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvasCssWidth, canvasCssHeight);
  }

  function applySmoothEdgeMask(width, height) {
    if (!fgCtx) return;

    const needsHorizontalFade = canvasCssWidth > width + 2;
    const needsVerticalFade = canvasCssHeight > height + 2;
    if (!needsHorizontalFade && !needsVerticalFade) return;

    fgCtx.globalCompositeOperation = 'destination-in';

    const addSmoothStops = (grad) => {
      const f = EDGE_FADE_RATIO;
      grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
      grad.addColorStop(f * 0.25, 'rgba(0, 0, 0, 0.16)');
      grad.addColorStop(f * 0.55, 'rgba(0, 0, 0, 0.58)');
      grad.addColorStop(f, 'rgba(0, 0, 0, 1)');
      grad.addColorStop(1 - f, 'rgba(0, 0, 0, 1)');
      grad.addColorStop(1 - f * 0.55, 'rgba(0, 0, 0, 0.58)');
      grad.addColorStop(1 - f * 0.25, 'rgba(0, 0, 0, 0.16)');
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    };

    if (needsHorizontalFade) {
      const gradX = fgCtx.createLinearGradient(0, 0, width, 0);
      addSmoothStops(gradX);
      fgCtx.fillStyle = gradX;
      fgCtx.fillRect(0, 0, width, height);
    }

    if (needsVerticalFade) {
      const gradY = fgCtx.createLinearGradient(0, 0, 0, height);
      addSmoothStops(gradY);
      fgCtx.fillStyle = gradY;
      fgCtx.fillRect(0, 0, width, height);
    }

    fgCtx.globalCompositeOperation = 'source-over';
  }

  function compositeFrame(box, lowerImg, upperImg = null, upperAlpha = 0) {
    drawStudioBackdrop();

    if (!fgCtx) {
      ctx.globalAlpha = 1;
      ctx.drawImage(lowerImg, box.sx, box.sy, box.sw, box.sh, box.dx, box.dy, box.drawWidth, box.drawHeight);
      if (upperImg) {
        ctx.globalAlpha = upperAlpha;
        ctx.drawImage(upperImg, box.sx, box.sy, box.sw, box.sh, box.dx, box.dy, box.drawWidth, box.drawHeight);
        ctx.globalAlpha = 1;
      }
      return;
    }

    const fgWidth = Math.max(1, Math.round(box.drawWidth * canvasDpr));
    const fgHeight = Math.max(1, Math.round(box.drawHeight * canvasDpr));
    if (fgCanvas.width !== fgWidth || fgCanvas.height !== fgHeight) {
      fgCanvas.width = fgWidth;
      fgCanvas.height = fgHeight;
    }

    fgCtx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
    fgCtx.imageSmoothingEnabled = true;
    fgCtx.imageSmoothingQuality = 'high';
    fgCtx.globalCompositeOperation = 'source-over';
    fgCtx.clearRect(0, 0, box.drawWidth, box.drawHeight);

    fgCtx.globalAlpha = 1;
    fgCtx.drawImage(lowerImg, box.sx, box.sy, box.sw, box.sh, 0, 0, box.drawWidth, box.drawHeight);
    if (upperImg) {
      fgCtx.globalAlpha = upperAlpha;
      fgCtx.drawImage(upperImg, box.sx, box.sy, box.sw, box.sh, 0, 0, box.drawWidth, box.drawHeight);
      fgCtx.globalAlpha = 1;
    }

    applySmoothEdgeMask(box.drawWidth, box.drawHeight);

    ctx.globalAlpha = 1;
    ctx.drawImage(fgCanvas, 0, 0, fgWidth, fgHeight, box.dx, box.dy, box.drawWidth, box.drawHeight);
  }

  function render(force = false) {
    if (!canvasCssWidth || !canvasCssHeight) return;

    if (prefersReducedMotion) {
      const staticIndex = findNearestReadyIndex(frameCount - 1);
      if (staticIndex === -1) return;
      const box = getContainBox(frames[staticIndex]);
      if (!box) return;
      const key = `static:${staticIndex}:${canvasCssWidth}x${canvasCssHeight}`;
      if (!force && key === lastDrawnKey) return;

      compositeFrame(box, frames[staticIndex]);
      lastDrawnKey = key;
      return;
    }

    const baseFloat = clamp(currentFrame, 0, frameCount - 1);
    const lowerIndex = Math.floor(baseFloat);
    const upperIndex = Math.min(frameCount - 1, lowerIndex + 1);
    const fraction = baseFloat - lowerIndex;

    const lowerReady = frameStates[lowerIndex] === 2 ? lowerIndex : findNearestReadyIndex(lowerIndex);
    if (lowerReady === -1) return;

    const canCrossfade =
      lowerReady === lowerIndex &&
      upperIndex !== lowerIndex &&
      fraction > CROSSFADE_THRESHOLD &&
      fraction < 1 - CROSSFADE_THRESHOLD &&
      frameStates[upperIndex] === 2;

    const quantFrac = canCrossfade ? Math.round(fraction * 100) : 0;
    const key = `${lowerReady}:${canCrossfade ? upperIndex : -1}:${quantFrac}:${canvasCssWidth}x${canvasCssHeight}`;
    if (!force && key === lastDrawnKey) return;

    const box = getContainBox(frames[lowerReady]);
    if (!box) return;

    compositeFrame(
      box,
      frames[lowerReady],
      canCrossfade ? frames[upperIndex] : null,
      canCrossfade ? fraction : 0
    );

    lastDrawnKey = key;
  }

  function loadFrame(index) {
    if (index < 0 || index >= frameCount || frameStates[index] !== 0) return;

    frameStates[index] = 1;
    activeLoads += 1;

    const img = new Image();
    img.decoding = 'async';

    const finalize = () => {
      activeLoads = Math.max(0, activeLoads - 1);
      pumpQueue();
    };

    const markReady = () => {
      frames[index] = img;
      frameStates[index] = 2;
      if (
        index === 0 ||
        (prefersReducedMotion && index === frameCount - 1) ||
        Math.abs(index - currentFrame) <= 2
      ) {
        render(true);
      }
      finalize();
    };

    img.onload = () => {
      if (typeof img.decode === 'function') {
        img.decode().then(markReady, markReady);
      } else {
        markReady();
      }
    };

    img.onerror = () => {
      frameStates[index] = 3;
      finalize();
    };

    img.src = frameUrls[index];
  }

  function pumpQueue() {
    while (activeLoads < MAX_CONCURRENT_LOADS && loadQueue.length > 0) {
      const nextIndex = loadQueue.shift();
      if (frameStates[nextIndex] === 0) {
        loadFrame(nextIndex);
      }
    }
  }

  function prioritizeAround(centerIndex) {
    const center = clamp(Math.round(centerIndex), 0, frameCount - 1);
    for (let offset = 2; offset >= -2; offset -= 1) {
      const idx = center + offset;
      if (idx >= 0 && idx < frameCount && frameStates[idx] === 0 && !loadQueue.includes(idx)) {
        loadQueue.unshift(idx);
      }
    }
    pumpQueue();
  }

  function buildInitialQueue() {
    const seen = new Set([0]);
    const strides = [16, 8, 4, 2, 1];
    for (const stride of strides) {
      for (let i = 0; i < frameCount; i += stride) {
        if (!seen.has(i)) {
          seen.add(i);
          loadQueue.push(i);
        }
      }
    }
  }

  function tick(timestamp) {
    if (prefersReducedMotion) {
      rafId = 0;
      render();
      return;
    }

    const dt = lastTimestamp ? clamp((timestamp - lastTimestamp) / 1000, 0, 0.05) : 1 / 60;
    lastTimestamp = timestamp;

    const delta = targetFrame - currentFrame;
    if (Math.abs(delta) < SNAP_EPSILON) {
      currentFrame = targetFrame;
      render();
      rafId = 0;
      lastTimestamp = 0;
      return;
    }

    const alpha = 1 - Math.exp(-DAMPING * dt);
    currentFrame += delta * alpha;
    render();

    rafId = window.requestAnimationFrame(tick);
  }

  function requestAnimation() {
    if (prefersReducedMotion) {
      render();
      return;
    }
    if (!rafId) {
      lastTimestamp = 0;
      rafId = window.requestAnimationFrame(tick);
    }
  }

  function updateCanvasSize() {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    canvasCssWidth = width;
    canvasCssHeight = height;
    canvasDpr = dpr;

    const backingWidth = Math.round(width * dpr);
    const backingHeight = Math.round(height * dpr);

    if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
      canvas.width = backingWidth;
      canvas.height = backingHeight;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (!prefersReducedMotion) {
      targetFrame = getScrollProgress() * (frameCount - 1);
      requestAnimation();
    }
    render(true);
  }

  function onScroll() {
    if (prefersReducedMotion) return;
    targetFrame = getScrollProgress() * (frameCount - 1);
    prioritizeAround(targetFrame);
    requestAnimation();
  }

  function onReducedMotionChange(event) {
    prefersReducedMotion = event.matches;
    if (prefersReducedMotion && rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (prefersReducedMotion) {
      prioritizeAround(frameCount - 1);
      document.querySelectorAll('.timeline-item.reveal-pending').forEach((item) => {
        item.classList.add('is-visible');
      });
    } else {
      targetFrame = getScrollProgress() * (frameCount - 1);
      currentFrame = targetFrame;
      requestAnimation();
    }
    render(true);
  }

  if (typeof ResizeObserver === 'function') {
    const resizeObserver = new ResizeObserver(updateCanvasSize);
    resizeObserver.observe(canvas);
  } else {
    window.addEventListener('resize', updateCanvasSize, { passive: true });
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  reducedMotionQuery.addEventListener('change', onReducedMotionChange);

  updateCanvasSize();
  targetFrame = getScrollProgress() * (frameCount - 1);
  currentFrame = targetFrame;

  loadFrame(prefersReducedMotion ? frameCount - 1 : 0);
  if (!prefersReducedMotion && targetFrame > 0) {
    prioritizeAround(targetFrame);
  }
  render(true);

  // Support optional configurable URLs on project cards via data-project-url
  document.querySelectorAll('.project-card[data-project-url]').forEach((card) => {
    const rawUrl = (card.getAttribute('data-project-url') || '').trim();
    if (!rawUrl || !/^(https?:\/\/|\/)/i.test(rawUrl)) return;
    card.setAttribute('tabindex', '0');
    card.setAttribute('role', 'link');
    const openUrl = () => {
      window.open(rawUrl, '_blank', 'noopener,noreferrer');
    };
    card.addEventListener('click', openUrl);
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openUrl();
      }
    });
  });

  // Render verified testimonials if present in window.PORTFOLIO_TESTIMONIALS
  const testimonialsContainer = document.getElementById('testimonials-container');
  const testimonialsData = Array.isArray(window.PORTFOLIO_TESTIMONIALS)
    ? window.PORTFOLIO_TESTIMONIALS.filter(
        (item) =>
          item &&
          typeof item.quote === 'string' &&
          item.quote.trim() &&
          typeof item.name === 'string' &&
          item.name.trim() &&
          typeof item.role === 'string' &&
          item.role.trim()
      )
    : [];

  if (testimonialsContainer && testimonialsData.length > 0) {
    const grid = document.createElement('div');
    grid.className = 'testimonials-grid';

    const getInitials = (fullName) =>
      fullName
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part[0].toUpperCase())
        .join('');

    testimonialsData.forEach((item) => {
      const card = document.createElement('article');
      card.className = 'testimonial-card';

      const quote = document.createElement('blockquote');
      quote.className = 'testimonial-card__quote';
      quote.textContent = item.quote.trim();

      const author = document.createElement('footer');
      author.className = 'testimonial-card__author';

      const avatarSrc = typeof item.avatar === 'string' ? item.avatar.trim() : '';
      if (avatarSrc && !/^(javascript|data|vbscript):/i.test(avatarSrc)) {
        const img = document.createElement('img');
        img.className = 'testimonial-card__avatar';
        img.src = avatarSrc;
        img.alt = item.name.trim();
        img.loading = 'lazy';
        img.decoding = 'async';
        author.appendChild(img);
      } else {
        const initials = document.createElement('span');
        initials.className = 'testimonial-card__initials';
        initials.setAttribute('aria-hidden', 'true');
        initials.textContent = getInitials(item.name);
        author.appendChild(initials);
      }

      const meta = document.createElement('div');
      meta.className = 'testimonial-card__meta';

      const nameEl = document.createElement('p');
      nameEl.className = 'testimonial-card__name';
      nameEl.textContent = item.name.trim();

      const roleEl = document.createElement('p');
      roleEl.className = 'testimonial-card__role';
      const org = typeof item.organization === 'string' ? item.organization.trim() : '';
      roleEl.textContent = org ? `${item.role.trim()} · ${org}` : item.role.trim();

      meta.append(nameEl, roleEl);
      author.appendChild(meta);
      card.append(quote, author);
      grid.appendChild(card);
    });

    testimonialsContainer.replaceChildren(grid);
  }

  // Contact form validation & submission handling
  const contactForm = document.getElementById('contact-form');
  if (contactForm) {
    const submitBtn = document.getElementById('contact-submit');
    const submitLabel = submitBtn ? submitBtn.querySelector('span') : null;
    const statusEl = document.getElementById('contact-status');
    const fields = Array.from(contactForm.querySelectorAll('input[required], textarea[required]'));
    const interacted = new WeakMap();

    const setFieldError = (field, showError) => {
      const errorId = field.dataset.error;
      const errorEl = errorId ? document.getElementById(errorId) : null;
      const ids = (field.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .filter((id) => id && id !== errorId);

      field.setAttribute('aria-invalid', showError ? 'true' : 'false');
      field.classList.toggle('user-invalid-fallback', showError);
      field.classList.toggle('user-valid-fallback', !showError && field.value.trim().length > 0);

      if (errorEl) {
        errorEl.hidden = !showError;
      }
      if (showError && errorId) {
        ids.push(errorId);
      }
      if (ids.length) {
        field.setAttribute('aria-describedby', ids.join(' '));
      } else {
        field.removeAttribute('aria-describedby');
      }
    };

    const validateField = (field) => {
      const trimmed = field.value.trim();
      if (trimmed.length === 0) {
        field.setCustomValidity('Required');
      } else {
        field.setCustomValidity('');
      }
      const isValid = field.checkValidity();
      setFieldError(field, !isValid);
      return isValid;
    };

    fields.forEach((field) => {
      field.setAttribute('aria-invalid', 'false');

      field.addEventListener('input', () => {
        const state = interacted.get(field) || { dirty: false, blurred: false };
        state.dirty = true;
        interacted.set(field, state);
        if (state.blurred || field.getAttribute('aria-invalid') === 'true') {
          validateField(field);
        }
      });

      field.addEventListener('blur', () => {
        const state = interacted.get(field) || { dirty: false, blurred: false };
        state.blurred = true;
        interacted.set(field, state);
        if (state.dirty) {
          validateField(field);
        }
      });
    });

    const showStatus = (message, isError = false) => {
      if (!statusEl) return;
      statusEl.textContent = message;
      statusEl.hidden = false;
      statusEl.classList.toggle('form-status--error', isError);
      statusEl.classList.toggle('form-status--success', !isError);
    };

    contactForm.addEventListener('submit', async (event) => {
      event.preventDefault();

      const honey = contactForm.querySelector('input[name="_honey"]');
      if (honey && honey.value.trim() !== '') return;

      let firstInvalid = null;
      for (const field of fields) {
        interacted.set(field, { dirty: true, blurred: true });
        if (!validateField(field) && !firstInvalid) {
          firstInvalid = field;
        }
      }

      if (firstInvalid) {
        firstInvalid.focus();
        return;
      }

      const endpoint = (contactForm.dataset.formEndpoint || '').trim();
      const recipientEmail = (contactForm.dataset.recipientEmail || '').trim();
      const targetUrl = endpoint || (recipientEmail ? `https://formsubmit.co/ajax/${encodeURIComponent(recipientEmail)}` : '');

      if (!targetUrl) {
        showStatus(
          'Contact email delivery is not configured yet. Add your email address in data-recipient-email (or an endpoint in data-form-endpoint) to enable live submissions.',
          true
        );
        return;
      }

      const payload = {
        name: contactForm.elements.name.value.trim(),
        email: contactForm.elements.email.value.trim(),
        subject: contactForm.elements.subject.value.trim(),
        message: contactForm.elements.message.value.trim(),
      };

      if (submitBtn) submitBtn.disabled = true;
      if (submitLabel) submitLabel.textContent = 'Sending...';

      try {
        const response = await fetch(targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(payload),
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        contactForm.reset();
        fields.forEach((field) => {
          interacted.delete(field);
          field.setAttribute('aria-invalid', 'false');
          field.classList.remove('user-invalid-fallback', 'user-valid-fallback');
          const errorId = field.dataset.error;
          const errorEl = errorId ? document.getElementById(errorId) : null;
          if (errorEl) errorEl.hidden = true;
          field.removeAttribute('aria-describedby');
        });
        showStatus(
          "Thank you for reaching out! Your message has been received. I'll get back to you as soon as possible.",
          false
        );
      } catch (err) {
        showStatus('Unable to send your message right now. Please try again later.', true);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
        if (submitLabel) submitLabel.textContent = 'Send Message';
      }
    });
  }

  // Subtle viewport-entry reveal for Experience timeline items
  const timelineItems = Array.from(document.querySelectorAll('.timeline-item'));
  if (!prefersReducedMotion && timelineItems.length > 0 && 'IntersectionObserver' in window) {
    timelineItems.forEach((item) => {
      const rect = item.getBoundingClientRect();
      if (rect.top > window.innerHeight * 0.96) {
        item.classList.add('reveal-pending');
      }
    });

    const revealObserver = new IntersectionObserver(
      (entries, observer) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        });
      },
      { threshold: 0.12, rootMargin: '0px 0px -40px 0px' }
    );

    timelineItems.forEach((item) => {
      if (item.classList.contains('reveal-pending')) {
        revealObserver.observe(item);
      }
    });
  }

  // Dynamic copyright year & Back to Top button
  const copyrightYearEl = document.getElementById('copyright-year');
  if (copyrightYearEl) {
    copyrightYearEl.textContent = String(new Date().getFullYear());
  }

  const backToTopBtn = document.getElementById('back-to-top');
  if (backToTopBtn) {
    backToTopBtn.addEventListener('click', () => {
      window.scrollTo({
        top: 0,
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
      });
    });
  }

  const startBackgroundPreload = () => {
    buildInitialQueue();
    pumpQueue();
  };

  if (document.readyState === 'complete') {
    window.setTimeout(startBackgroundPreload, 0);
  } else {
    window.addEventListener('load', () => {
      window.setTimeout(startBackgroundPreload, 0);
    }, { once: true });
  }
})();
