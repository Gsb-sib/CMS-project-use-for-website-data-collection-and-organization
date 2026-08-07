(() => {
  const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content;
  if (csrfToken) {
    document.querySelectorAll('form[method="post" i]').forEach((form) => {
      if (form.querySelector('input[name="_csrf"]')) return;
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = '_csrf';
      input.value = csrfToken;
      form.append(input);
    });
  }

  const toggle = document.querySelector('[data-nav-toggle]');
  const nav = document.querySelector('#main-nav');

  if (toggle && nav) {
    toggle.addEventListener('click', () => {
      const expanded = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!expanded));
      nav.classList.toggle('is-open', !expanded);
    });
  }

  function openConfirmDialog(message, onConfirm) {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    overlay.innerHTML = `
      <section class="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
        <h2 id="confirm-title">操作确认</h2>
        <p></p>
        <div class="confirm-actions">
          <button class="button button-quiet" type="button" data-confirm-cancel>取消</button>
          <button class="button button-danger" type="button" data-confirm-ok>确认</button>
        </div>
      </section>
    `;
    overlay.querySelector('p').textContent = message || '确定执行此操作吗？';
    document.body.append(overlay);
    const cancel = overlay.querySelector('[data-confirm-cancel]');
    const ok = overlay.querySelector('[data-confirm-ok]');
    const close = () => overlay.remove();
    cancel.focus();
    cancel.addEventListener('click', close);
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) close();
    });
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close();
    });
    ok.addEventListener('click', () => {
      close();
      onConfirm();
    });
  }

  document.querySelectorAll('form[data-confirm]').forEach((form) => {
    form.addEventListener('submit', (event) => {
      if (form.dataset.confirmed === 'true') {
        delete form.dataset.confirmed;
        return;
      }
      event.preventDefault();
      openConfirmDialog(form.dataset.confirm || '确定执行此操作吗？', () => {
        form.dataset.confirmed = 'true';
        form.requestSubmit();
      });
    });
  });

  document.querySelectorAll('[data-flash-close]').forEach((button) => {
    button.addEventListener('click', () => button.closest('[data-flash]')?.remove());
  });

  document.querySelectorAll('[data-history-back]').forEach((button) => {
    button.addEventListener('click', () => window.history.back());
  });

  document.querySelectorAll('[data-copy-target]').forEach((button) => {
    button.addEventListener('click', async () => {
      const target = document.getElementById(button.dataset.copyTarget);
      const value = target?.textContent?.trim();
      if (!value) return;

      try {
        await navigator.clipboard.writeText(value);
        const originalLabel = button.textContent;
        button.textContent = '已复制';
        button.classList.add('is-copied');
        window.setTimeout(() => {
          button.textContent = originalLabel;
          button.classList.remove('is-copied');
        }, 1600);
      } catch (_error) {
        const range = document.createRange();
        range.selectNodeContents(target);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
      }
    });
  });

  const mirrorLayoutToggle = document.querySelector('[data-mirror-layout-toggle]');
  const mirrorHomepageOption = document.querySelector('[data-mirror-homepage-option]');
  if (mirrorLayoutToggle && mirrorHomepageOption) {
    const homepageInput = mirrorHomepageOption.querySelector('input');
    const syncMirrorHomepage = () => {
      const enabled = mirrorLayoutToggle.checked;
      homepageInput.disabled = !enabled;
      if (!enabled) homepageInput.checked = false;
      mirrorHomepageOption.classList.toggle('is-disabled', !enabled);
    };
    mirrorLayoutToggle.addEventListener('change', syncMirrorHomepage);
    syncMirrorHomepage();
  }

  const importForm = document.querySelector('[data-import-form]');
  if (importForm) {
    const modeInputs = [...importForm.querySelectorAll('[data-import-mode]')];
    const structureFields = [...importForm.querySelectorAll('[data-import-structure-only]')];
    const singlePageFields = [...importForm.querySelectorAll('[data-import-single-page-only]')];
    const submitButton = importForm.querySelector('[data-import-submit]');
    const progressPanel = importForm.querySelector('[data-import-progress]');
    const progressTitle = importForm.querySelector('[data-import-progress-title]');
    const progressText = importForm.querySelector('[data-import-progress-text]');
    const progressPercent = importForm.querySelector('[data-import-progress-percent]');
    const progressBar = importForm.querySelector('[data-import-progress-bar]');
    const progressLink = importForm.querySelector('[data-import-progress-link]');
    const storageKey = 'cms.activeImportJobId';
    let progressTimer = null;
    let pollTimer = null;
    const syncImportMode = () => {
      const mode = modeInputs.find((item) => item.checked)?.value || 'single-page';
      const structureMode = mode === 'site-structure';
      structureFields.forEach((field) => { field.hidden = !structureMode; });
      singlePageFields.forEach((field) => { field.hidden = structureMode; });
    };
    const updateProgress = (value, text) => {
      const percent = Math.max(0, Math.min(100, Math.round(value)));
      if (progressPercent) progressPercent.textContent = `${percent}%`;
      if (progressBar) progressBar.style.width = `${percent}%`;
      if (progressText && text) progressText.textContent = text;
    };
    const setImportBusy = (busy) => {
      if (!submitButton) return;
      submitButton.disabled = busy;
      submitButton.textContent = busy ? '采集任务进行中...' : '开始采集并入库';
    };
    const renderJob = (job) => {
      if (!job) return;
      if (progressPanel) progressPanel.hidden = false;
      if (progressTitle) progressTitle.textContent = job.title || '正在采集';
      updateProgress(job.progress || 8, job.message || '正在处理采集任务。');
      if (progressLink) {
        progressLink.hidden = job.status !== 'finished' || !job.redirectUrl;
        progressLink.href = job.redirectUrl || '#';
      }
      setImportBusy(job.status === 'running');
      if (job.status === 'finished') {
        window.localStorage.removeItem(storageKey);
        window.clearInterval(pollTimer);
        updateProgress(100, job.message || '采集完成。');
      } else if (job.status === 'failed') {
        window.localStorage.removeItem(storageKey);
        window.clearInterval(pollTimer);
        setImportBusy(false);
        updateProgress(100, job.error || '采集失败，请检查目标网址后重试。');
      }
    };
    const pollJob = async (jobId) => {
      try {
        const response = await fetch(`/api/import-jobs/${encodeURIComponent(jobId)}`, {
          headers: { accept: 'application/json' },
        });
        if (!response.ok) throw new Error('采集任务不存在或已过期');
        renderJob(await response.json());
      } catch (error) {
        window.localStorage.removeItem(storageKey);
        window.clearInterval(pollTimer);
        setImportBusy(false);
        if (progressPanel) progressPanel.hidden = true;
      }
    };
    const resumeJob = (jobId) => {
      if (!jobId) return;
      if (progressPanel) progressPanel.hidden = false;
      setImportBusy(true);
      updateProgress(12, '正在恢复上一次采集任务进度。');
      pollJob(jobId);
      window.clearInterval(pollTimer);
      pollTimer = window.setInterval(() => pollJob(jobId), 1600);
    };
    const resumeLatestJob = async () => {
      if (window.localStorage.getItem(storageKey)) return;
      try {
        const response = await fetch('/api/import-jobs-active', {
          headers: { accept: 'application/json' },
        });
        if (!response.ok) return;
        const job = await response.json();
        if (!job?.id) return;
        window.localStorage.setItem(storageKey, job.id);
        renderJob(job);
        if (job.status === 'running') resumeJob(job.id);
      } catch {}
    };
    modeInputs.forEach((input) => input.addEventListener('change', syncImportMode));
    syncImportMode();
    resumeJob(window.localStorage.getItem(storageKey));
    resumeLatestJob();
    importForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const mode = modeInputs.find((item) => item.checked)?.value || 'single-page';
      const structureMode = mode === 'site-structure';
      setImportBusy(true);
      if (progressTitle) progressTitle.textContent = structureMode ? '正在迁移整站结构' : '正在采集页面';
      if (progressPanel) progressPanel.hidden = false;
      if (progressLink) progressLink.hidden = true;
      updateProgress(8, structureMode ? '正在分析首页和导航栏目。' : '正在连接目标页面。');
      window.clearInterval(progressTimer);
      try {
        const body = new URLSearchParams(new FormData(importForm));
        const response = await fetch('/api/import-jobs', {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          body,
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || '采集任务创建失败');
        window.localStorage.setItem(storageKey, payload.id);
        renderJob(payload);
        resumeJob(payload.id);
      } catch (error) {
        setImportBusy(false);
        updateProgress(100, error instanceof Error ? error.message : '采集任务创建失败');
      }
    });
  }

  document.querySelectorAll('form[data-progress-form]').forEach((form) => {
    form.addEventListener('submit', () => {
      const button = form.querySelector('button[type="submit"], input[type="submit"]');
      if (button) {
        button.disabled = true;
        if (button.tagName === 'BUTTON') button.textContent = form.dataset.progressTitle || '正在处理...';
      }
      let progress = document.querySelector('[data-global-progress]');
      if (!progress) {
        progress = document.createElement('div');
        progress.className = 'global-progress';
        progress.dataset.globalProgress = '';
        progress.innerHTML = '<div><strong></strong><span>0%</span></div><i></i>';
        document.body.append(progress);
      }
      const title = progress.querySelector('strong');
      const percent = progress.querySelector('span');
      const bar = progress.querySelector('i');
      if (title) title.textContent = form.dataset.progressTitle || '正在处理';
      progress.hidden = false;
      let value = 12;
      if (percent) percent.textContent = `${value}%`;
      if (bar) bar.style.width = `${value}%`;
      window.setInterval(() => {
        value = Math.min(95, value + Math.max(1, 14 - value / 10));
        if (percent) percent.textContent = `${Math.round(value)}%`;
        if (bar) bar.style.width = `${Math.round(value)}%`;
      }, 900);
    });
  });

  document.querySelectorAll('[data-render-mode-select]').forEach((select) => {
    const warning = select.parentElement?.querySelector('[data-mirror-snapshot-warning]');
    if (!warning) return;
    const syncMirrorWarning = () => {
      warning.hidden = select.value !== 'mirror' || select.dataset.hasMirrorSnapshot === 'true';
    };
    select.addEventListener('change', syncMirrorWarning);
    syncMirrorWarning();
  });

  const mirrorEditorForm = document.querySelector('[data-mirror-editor-form]');
  if (mirrorEditorForm) {
    const blocks = [...mirrorEditorForm.querySelectorAll('[data-mirror-block]')];
    const search = mirrorEditorForm.querySelector('[data-mirror-search]');
    const filterButtons = [...mirrorEditorForm.querySelectorAll('[data-mirror-filter]')];
    const visibleCount = mirrorEditorForm.querySelector('[data-mirror-visible-count]');
    const changedCount = mirrorEditorForm.querySelector('[data-mirror-changed-count]');
    const noResults = mirrorEditorForm.querySelector('[data-mirror-no-results]');
    const expandButton = mirrorEditorForm.querySelector('[data-mirror-expand-all]');
    const initialStates = new Map();
    let activeFilter = 'all';

    const originalState = (block) => ({
      value: block.querySelector('[data-mirror-original]')?.value || '',
      mediaId: ''
    });

    const currentState = (block) => {
      if (block.dataset.blockType === 'image' || block.dataset.blockType === 'video') {
        const urlSelector = block.dataset.blockType === 'video' ? '[data-mirror-video-url]' : '[data-mirror-image-url]';
        return {
          value: block.querySelector(urlSelector)?.value.trim() || '',
          mediaId: block.querySelector('[data-mirror-media]')?.value || ''
        };
      }
      return { value: block.querySelector('[data-mirror-value]')?.value || '', mediaId: '' };
    };

    const isChanged = (block) => {
      const initial = initialStates.get(block) || originalState(block);
      const current = currentState(block);
      return current.mediaId !== initial.mediaId || current.value !== initial.value;
    };

    const updateChangedState = () => {
      let count = 0;
      blocks.forEach((block) => {
        const changed = isChanged(block);
        block.querySelector('[data-mirror-change-badge]')?.toggleAttribute('hidden', !changed);
        if (changed) count += 1;
      });
      if (changedCount) {
        changedCount.textContent = count ? `${count} 个区块有未保存修改` : '尚无未保存修改';
        changedCount.classList.toggle('has-changes', count > 0);
      }
    };

    const updateImagePreview = (block) => {
      const select = block.querySelector('[data-mirror-media]');
      const urlInput = block.querySelector('[data-mirror-image-url]');
      const selectedUrl = select?.selectedOptions[0]?.dataset.mediaUrl || '';
      const url = selectedUrl || urlInput?.value.trim() || block.querySelector('[data-mirror-original]')?.value || '';
      let image = block.querySelector('[data-mirror-image-preview]');
      const empty = block.querySelector('[data-mirror-image-empty]');
      if (!image && url) {
        image = document.createElement('img');
        image.dataset.mirrorImagePreview = '';
        image.alt = '页面图片预览';
        empty?.replaceWith(image);
      }
      if (image) {
        image.src = url;
        image.hidden = !url;
      }
    };

    const updateVideoPreview = (block) => {
      const select = block.querySelector('[data-mirror-media]');
      const urlInput = block.querySelector('[data-mirror-video-url]');
      const selectedUrl = select?.selectedOptions[0]?.dataset.mediaUrl || '';
      const url = selectedUrl || urlInput?.value.trim() || block.querySelector('[data-mirror-original]')?.value || '';
      let video = block.querySelector('[data-mirror-video-preview]');
      const empty = block.querySelector('[data-mirror-video-empty]');
      if (!video && url) {
        video = document.createElement('video');
        video.dataset.mirrorVideoPreview = '';
        video.controls = true;
        video.preload = 'metadata';
        empty?.replaceWith(video);
      }
      if (video) {
        if (video.getAttribute('src') !== url) {
          video.src = url;
          video.load();
        }
        video.hidden = !url;
      }
    };

    const updateMediaPreview = (block) => {
      if (block.dataset.blockType === 'video') updateVideoPreview(block);
      else if (block.dataset.blockType === 'image') updateImagePreview(block);
    };

    const applyFilters = () => {
      const query = (search?.value || '').trim().toLocaleLowerCase();
      let count = 0;
      blocks.forEach((block) => {
        const typeMatches = activeFilter === 'all' || block.dataset.blockType === activeFilter;
        const textMatches = !query || block.textContent.toLocaleLowerCase().includes(query)
          || [...block.querySelectorAll('input, textarea')].some((input) => input.value.toLocaleLowerCase().includes(query));
        const visible = typeMatches && textMatches;
        block.hidden = !visible;
        if (visible) count += 1;
      });
      if (visibleCount) visibleCount.textContent = String(count);
      if (noResults) noResults.hidden = count !== 0;
    };

    blocks.forEach((block) => initialStates.set(block, currentState(block)));

    filterButtons.forEach((button) => {
      button.addEventListener('click', () => {
        activeFilter = button.dataset.mirrorFilter || 'all';
        filterButtons.forEach((item) => item.classList.toggle('is-active', item === button));
        applyFilters();
      });
    });
    search?.addEventListener('input', applyFilters);

    expandButton?.addEventListener('click', () => {
      const visibleBlocks = blocks.filter((block) => !block.hidden);
      const shouldOpen = visibleBlocks.some((block) => !block.open);
      visibleBlocks.forEach((block) => { block.open = shouldOpen; });
      expandButton.textContent = shouldOpen ? '收起全部' : '展开全部';
    });

    blocks.forEach((block) => {
      initialStates.set(block, currentState(block));
      block.querySelectorAll('input, textarea, select').forEach((field) => {
        field.addEventListener('input', updateChangedState);
        field.addEventListener('change', updateChangedState);
      });
      const mediaSelect = block.querySelector('[data-mirror-media]');
      const urlInput = block.querySelector('[data-mirror-image-url], [data-mirror-video-url]');
      mediaSelect?.addEventListener('change', () => {
        if (mediaSelect.value && urlInput) urlInput.value = '';
        updateMediaPreview(block);
        updateChangedState();
      });
      urlInput?.addEventListener('input', () => {
        if (urlInput.value.trim() && mediaSelect) mediaSelect.value = '';
        updateMediaPreview(block);
        updateChangedState();
      });
      block.querySelector('[data-mirror-reset-block]')?.addEventListener('click', () => {
        const initial = originalState(block);
        const textInput = block.querySelector('[data-mirror-value]');
        if (textInput) textInput.value = initial.value;
        if (urlInput) urlInput.value = initial.value;
        if (mediaSelect) mediaSelect.value = '';
        updateMediaPreview(block);
        updateChangedState();
      });
    });

    mirrorEditorForm.addEventListener('submit', () => {
      const overrides = {};
      blocks.forEach((block) => {
        const state = currentState(block);
        const original = originalState(block);
        if (block.dataset.blockType === 'image') {
          if (state.mediaId) overrides[block.dataset.blockId] = { mediaId: state.mediaId };
          else if (state.value && state.value !== original.value) overrides[block.dataset.blockId] = { imageUrl: state.value };
        } else if (block.dataset.blockType === 'video') {
          if (state.mediaId) overrides[block.dataset.blockId] = { mediaId: state.mediaId };
          else if (state.value && state.value !== original.value) overrides[block.dataset.blockId] = { videoUrl: state.value };
        } else if (state.value !== original.value) {
          overrides[block.dataset.blockId] = { value: state.value };
        }
      });
      const output = mirrorEditorForm.querySelector('[data-mirror-overrides-json]');
      if (output) output.value = JSON.stringify(overrides);
      const changedOutput = mirrorEditorForm.querySelector('[data-mirror-changed-block-ids]');
      if (changedOutput) {
        changedOutput.value = JSON.stringify(
          blocks.filter((block) => isChanged(block)).map((block) => block.dataset.blockId),
        );
      }
    });

    updateChangedState();
    applyFilters();
  }
})();
