(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const api = () => window.electronAPI || {};

  function setStatus(id, msg, type) {
    const el = $(id); if (!el) return;
    el.textContent = msg || '';
    el.className = 'status' + (type ? ' ' + type : '');
  }

  function renderResumes(state) {
    const resumes = state?.profile?.resumes || [];
    const activeId = state?.profile?.activeResumeId || '';
    const select = $('resumeSelect');
    const list = $('resumeList');
    select.innerHTML = '';
    list.innerHTML = '';
    for (const r of resumes) {
      const opt = document.createElement('option');
      opt.value = r.id;
      opt.textContent = `${r.name}${r.id === activeId ? ' (Active)' : ''}`;
      if (r.id === activeId) opt.selected = true;
      select.appendChild(opt);
    }
    if (!resumes.length) {
      const opt = document.createElement('option');
      opt.value = ''; opt.textContent = 'No resumes uploaded yet';
      select.appendChild(opt);
    }
    for (const r of resumes) {
      const item = document.createElement('div');
      item.className = 'resume-item' + (r.id === activeId ? ' active' : '');
      const left = document.createElement('div');
      left.innerHTML = `<div><strong>${escapeHtml(r.name)}</strong> ${r.id === activeId ? '<span class="pill">Active</span>' : ''}</div><div class="resume-meta">${escapeHtml(r.fileName || '')} • ${r.textChars || 0} chars</div>`;
      const btn = document.createElement('button');
      btn.textContent = r.id === activeId ? 'Active' : 'Use';
      btn.disabled = r.id === activeId;
      btn.onclick = async () => { await setActiveResume(r.id); };
      item.appendChild(left); item.appendChild(btn);
      list.appendChild(item);
    }
    const active = resumes.find(r => r.id === activeId);
    $('activeResumeLabel').value = active ? `${active.name} (${active.fileName || 'resume'})` : 'No active resume selected';
  }

  function renderContext(state) {
    const ctx = state?.profile?.companyContext || {};
    $('company').value = ctx.company || '';
    $('role').value = ctx.role || '';
    $('location').value = ctx.location || '';
    $('jobDescription').value = ctx.jobDescription || '';
  }

  function renderKeys(state) {
    const keys = state?.profile?.apiKeys || {};
    // Only prefill if empty to avoid overwriting user typing; show masked placeholders.
    if (!$('apiKey1').value && keys.primary) $('apiKey1').placeholder = `Saved: ${keys.primaryMasked || 'configured'}`;
    if (!$('apiKey2').value && keys.backup2) $('apiKey2').placeholder = `Saved: ${keys.backup2Masked || 'configured'}`;
    if (!$('apiKey3').value && keys.backup3) $('apiKey3').placeholder = `Saved: ${keys.backup3Masked || 'configured'}`;
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  async function refresh() {
    try {
      const state = await api().getDashboardState?.();
      if (!state) throw new Error('Dashboard state unavailable');
      renderResumes(state);
      renderContext(state);
      renderKeys(state);
      setStatus('resumeStatus', `Loaded ${state.profile?.resumes?.length || 0} resume profile(s).`, 'ok');
      return state;
    } catch (e) {
      setStatus('resumeStatus', e?.message || String(e), 'err');
      return null;
    }
  }

  async function uploadResume() {
    const name = $('resumeName').value.trim();
    setStatus('resumeStatus', 'Uploading and parsing resume...', '');
    try {
      const res = await api().uploadResume?.({ name, setActive: true });
      if (res?.canceled) { setStatus('resumeStatus', 'Upload canceled.', ''); return; }
      if (!res?.success) throw new Error(res?.error || 'Upload failed');
      $('resumeName').value = '';
      setStatus('resumeStatus', 'Resume uploaded and activated.', 'ok');
      await refresh();
    } catch (e) {
      setStatus('resumeStatus', e?.message || String(e), 'err');
    }
  }

  async function setActiveResume(id) {
    const resumeId = id || $('resumeSelect').value;
    if (!resumeId) return;
    try {
      const res = await api().setActiveResume?.(resumeId);
      if (!res?.success) throw new Error(res?.error || 'Failed to set active resume');
      setStatus('resumeStatus', 'Active resume updated. Context cache refreshed.', 'ok');
      await refresh();
    } catch (e) {
      setStatus('resumeStatus', e?.message || String(e), 'err');
    }
  }

  async function deleteResume() {
    const resumeId = $('resumeSelect').value;
    if (!resumeId) return;
    if (!confirm('Delete selected resume profile?')) return;
    try {
      const res = await api().deleteResume?.(resumeId);
      if (!res?.success) throw new Error(res?.error || 'Delete failed');
      setStatus('resumeStatus', 'Resume deleted.', 'ok');
      await refresh();
    } catch (e) {
      setStatus('resumeStatus', e?.message || String(e), 'err');
    }
  }

  async function saveKeys() {
    setStatus('keysStatus', 'Saving API keys...', '');
    try {
      const keys = {
        primary: $('apiKey1').value.trim(),
        backup2: $('apiKey2').value.trim(),
        backup3: $('apiKey3').value.trim(),
      };
      // If user leaves blank, keep existing saved keys by not sending empty override? Main merges with existing.
      const res = await api().saveDashboardApiKeys?.(keys);
      if (!res?.success) throw new Error(res?.error || 'Failed to save keys');
      $('apiKey1').value = ''; $('apiKey2').value = ''; $('apiKey3').value = '';
      setStatus('keysStatus', 'API keys saved. Runtime failover pool updated.', 'ok');
      await refresh();
    } catch (e) {
      setStatus('keysStatus', e?.message || String(e), 'err');
    }
  }

  async function saveContext() {
    setStatus('contextStatus', 'Saving and activating context...', '');
    try {
      const ctx = {
        company: $('company').value.trim(),
        role: $('role').value.trim(),
        location: $('location').value.trim(),
        jobDescription: $('jobDescription').value.trim(),
      };
      const res = await api().saveCompanyContext?.(ctx);
      if (!res?.success) throw new Error(res?.error || 'Failed to save context');
      setStatus('contextStatus', 'Context saved and activated. LLM prompt cache updated.', 'ok');
      await refresh();
    } catch (e) {
      setStatus('contextStatus', e?.message || String(e), 'err');
    }
  }

  async function launchOverlay() {
    try { await api().launchOverlayFromDashboard?.(); }
    catch (e) { setStatus('contextStatus', e?.message || String(e), 'err'); }
  }

  window.addEventListener('DOMContentLoaded', () => {
    $('uploadResumeBtn').addEventListener('click', uploadResume);
    $('setActiveResumeBtn').addEventListener('click', () => setActiveResume());
    $('deleteResumeBtn').addEventListener('click', deleteResume);
    $('saveKeysBtn').addEventListener('click', saveKeys);
    $('saveContextBtn').addEventListener('click', saveContext);
    $('refreshBtn').addEventListener('click', refresh);
    $('launchOverlayBtn').addEventListener('click', launchOverlay);
    $('launchOverlayBtn2').addEventListener('click', launchOverlay);
    refresh();
  });
})();