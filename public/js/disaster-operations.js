/**
 * =============================================================================
 * RELIEFX — DISASTER OPERATIONS, FACILITY DISCOVERY & INTERACTIVE MAP MODULE
 * Loaded by dashboard.html (Admin RBAC protected).
 * =============================================================================
 */
(function () {
    let adminMap = null;
    let adminTileLayer = null;
    let adminTileUrl = null;
    let mapLayerGroup = null;
    let nearbyOverlayGroup = null;
    let selectedOperationId = null;

    function esc(str) {
        if (str === null || str === undefined) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function fmtTs(val) {
        if (!val) return 'N/A';
        const d = new Date(val);
        return isNaN(d.getTime()) ? String(val) : d.toLocaleString();
    }

    function classBadge(cls) {
        const styles = {
            'Verified Operational': 'background:#c8e6c9; color:#1b5e20;',
            'Current Reported': 'background:#bbdefb; color:#0d47a1;',
            'Historical': 'background:#e2e8f0; color:#475569;',
            'Unverified External': 'background:#fff9c4; color:#8d6e00;'
        };
        return `<span class="status-badge" style="${styles[cls] || 'background:#e2e8f0;'}">${esc(cls)}</span>`;
    }

    function verifBadge(st) {
        const styles = {
            'Verified': 'background:#c8e6c9; color:#1b5e20;',
            'Pending Review': 'background:#fff9c4; color:#f57f17;',
            'Rejected': 'background:#ffcdd2; color:#c62828;',
            'Marked Historical': 'background:#e2e8f0; color:#475569;',
            'Unverified': 'background:#fff9c4; color:#8d6e00;'
        };
        return `<span class="status-badge" style="${styles[st] || 'background:#e2e8f0;'}">${esc(st)}</span>`;
    }

    function notify(msg, type = 'success') {
        if (typeof window.showNotification === 'function') {
            window.showNotification(msg, type);
        } else {
            alert(msg);
        }
    }

    function apiFetch(url, options = {}) {
        return fetch(url, { cache: 'no-store', ...options });
    }

    function closeAndResetModal() {
        if (typeof window.closeAdminModal === 'function') {
            window.closeAdminModal();
            return;
        }
        const modal = document.getElementById('modal');
        const saveBtn = document.getElementById('modal-save');
        const body = document.getElementById('modal-form-container');
        if (modal) modal.style.display = 'none';
        if (body) body.innerHTML = '';
        if (saveBtn) {
            saveBtn.onclick = null;
            saveBtn.disabled = false;
            saveBtn.textContent = 'Save';
            saveBtn.style.display = 'block';
        }
    }

    function syncAfterMutation(scope) {
        if (window.ReliefXSync && typeof window.ReliefXSync.refresh === 'function') {
            window.ReliefXSync.refresh(scope);
        } else {
            loadDisasterEvents();
            loadReliefOperations();
            loadExternalFacilities();
            refreshAdminMap();
        }
    }

    // -------------------------------------------------------------------------
    // DISASTER EVENTS & INGESTION
    // -------------------------------------------------------------------------
    async function loadDisasterEvents() {
        const tbody = document.getElementById('disasters-tbody');
        if (!tbody) return;
        const cls = document.getElementById('filter-disaster-class')?.value || '';
        const ver = document.getElementById('filter-disaster-verif')?.value || '';
        const search = document.getElementById('search-disasters')?.value.trim() || '';

        let url = '/dashboard/disasters?';
        if (cls) url += `classification=${encodeURIComponent(cls)}&`;
        if (ver) url += `verification_status=${encodeURIComponent(ver)}&`;
        if (search) url += `search=${encodeURIComponent(search)}&`;

        try {
            const res = await apiFetch(url);
            const events = res.ok ? await res.json() : [];
            if (events.length === 0) {
                tbody.innerHTML = '<tr><td colspan="7" class="text-center">No disaster records imported yet. Use "Fetch External Records" or "Manual CSV/JSON Import" above.</td></tr>';
                return;
            }
            tbody.innerHTML = events.map(ev => {
                const canCreateOp = ev.verification_status === 'Verified' && ev.event_classification === 'Verified Operational';
                const sourceLink = ev.source_url
                    ? `<a href="${esc(ev.source_url)}" target="_blank" rel="noopener noreferrer" style="color:var(--primary);">${esc(ev.source_name)}</a>`
                    : esc(ev.source_name);
                return `
                    <tr>
                        <td>#${ev.event_id}</td>
                        <td>
                            <strong>${esc(ev.title)}</strong><br>
                            <small style="color:var(--gray);">${esc(ev.disaster_type)} · ${esc(ev.location_text || ev.country)}</small>
                            ${ev.latitude !== null && ev.longitude !== null ? `<br><small style="color:#2b6cb0;">Coords: ${ev.latitude}, ${ev.longitude}</small>` : ''}
                        </td>
                        <td>${ev.event_date ? String(ev.event_date).slice(0, 10) : 'Undated'}</td>
                        <td>
                            ${sourceLink}<br>
                            <small style="color:var(--gray);">License: ${esc(ev.source_license || 'See source')}</small><br>
                            <small style="color:var(--gray);">Retrieved: ${fmtTs(ev.retrieved_at)}</small>
                        </td>
                        <td>${classBadge(ev.event_classification)}</td>
                        <td>${verifBadge(ev.verification_status)}</td>
                        <td class="actions" style="flex-wrap:wrap;">
                            <button class="btn btn-primary" style="padding:4px 8px; font-size:0.78rem;" onclick="window.DisasterOps.openVerifyEventModal(${ev.event_id})">Review</button>
                            ${canCreateOp ? `<button class="btn" style="padding:4px 8px; font-size:0.78rem; background:var(--secondary); color:#fff;" onclick="window.DisasterOps.openCreateOperationModal(${ev.event_id})">+ Operation</button>` : ''}
                            ${Number(ev.operation_count || 0) === 0 ? `<button class="btn btn-danger" style="padding:4px 8px; font-size:0.78rem;" onclick="window.DisasterOps.deleteDisasterEvent(${ev.event_id})">Delete</button>` : ''}
                        </td>
                    </tr>
                `;
            }).join('');
            window.__cachedDisasterEvents = new Map(events.map(e => [String(e.event_id), e]));
        } catch (err) {
            tbody.innerHTML = '<tr><td colspan="7" class="text-center">Error loading disaster events.</td></tr>';
        }
    }

    async function deleteDisasterEvent(eventId) {
        if (!confirm(`Delete imported Disaster Event #${eventId}?`)) return;
        const res = await apiFetch(`/dashboard/disasters/${eventId}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
            notify(data.message || 'Disaster event deleted', 'success');
            syncAfterMutation('disasters');
        } else {
            notify(data.error || 'Could not delete disaster event', 'error');
        }
    }

    async function triggerApiIngestion() {
        const source = document.getElementById('ingest-source-select')?.value || 'hdx';
        const query = document.getElementById('ingest-query-input')?.value.trim() || 'India flood cyclone disaster';
        const limit = Number(document.getElementById('ingest-limit-input')?.value) || 8;
        const btn = document.getElementById('btn-run-api-ingest');
        if (btn) { btn.disabled = true; btn.textContent = 'Fetching...'; }

        try {
            const res = await fetch('/dashboard/disasters/ingest', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ source, query, limit })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                notify(`Import #${data.run_id}: ${data.records_inserted} inserted, ${data.records_duplicate} duplicates skipped${data.from_cache ? ' (cached)' : ''}.`, 'success');
                syncAfterMutation('disasters');
            } else {
                notify(data.error || 'External API ingestion failed (logged in Import Runs)', 'error');
            }
        } catch (err) {
            notify('Network error during ingestion', 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-cloud-download-alt"></i> Fetch External Records'; }
        }
    }

    function openManualDisasterImportModal() {
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-form-container');
        const saveBtn = document.getElementById('modal-save');

        title.textContent = 'Manual Disaster Dataset Import (CSV / JSON)';
        body.innerHTML = `
            <p style="font-size:0.85rem; color:var(--gray); margin-bottom:12px;">
                Use this for legally downloaded exports from ISRO/NRSC Bhuvan/NDEM, data.gov.in (GODL-India), ReliefWeb, or HDX.
                Historical events are automatically classified and never activated without admin verification.
            </p>
            <form id="manual-disaster-import-form">
                <div class="form-group">
                    <label for="imp_source_name">Source Name</label>
                    <input type="text" class="form-control" id="imp_source_name" placeholder="e.g., data.gov.in / ISRO NRSC Flood Archive" required>
                </div>
                <div class="form-group">
                    <label for="imp_source_url">Source URL (Optional)</label>
                    <input type="url" class="form-control" id="imp_source_url" placeholder="https://data.gov.in/...">
                </div>
                <div class="form-group">
                    <label for="imp_source_license">Source License</label>
                    <input type="text" class="form-control" id="imp_source_license" value="GODL-India / Open Data" required>
                </div>
                <div class="form-group">
                    <label for="imp_format">Format</label>
                    <select class="form-control" id="imp_format">
                        <option value="json">JSON Array</option>
                        <option value="csv">CSV (with header row)</option>
                    </select>
                </div>
                <div class="form-group">
                    <label for="imp_content">Dataset Content (Paste JSON or CSV)</label>
                    <textarea class="form-control" id="imp_content" rows="6" required placeholder='[{"external_id":"IND-001","title":"Assam Monsoon Flood Report","disaster_type":"Flood","state_region":"Assam","district":"Barpeta","event_date":"2026-07-15","latitude":26.32,"longitude":91.00}]'></textarea>
                </div>
            </form>
        `;
        saveBtn.style.display = 'block';
        saveBtn.textContent = 'Import Records';
        saveBtn.onclick = async () => {
            const payload = {
                source_name: document.getElementById('imp_source_name').value,
                source_url: document.getElementById('imp_source_url').value,
                source_license: document.getElementById('imp_source_license').value,
                format: document.getElementById('imp_format').value,
                content: document.getElementById('imp_content').value
            };
            const res = await fetch('/dashboard/disasters/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                closeAndResetModal();
                notify(`Imported ${data.records_inserted} records (${data.records_duplicate} duplicates, ${data.records_failed} failed).`, 'success');
                syncAfterMutation('disasters');
            } else {
                notify(data.error || 'Import failed', 'error');
            }
        };
        modal.style.display = 'block';
    }

    async function openImportRunsModal() {
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-form-container');
        const saveBtn = document.getElementById('modal-save');

        title.textContent = 'External Data Import History & Freshness Log';
        saveBtn.style.display = 'none';
        body.innerHTML = '<p>Loading import runs...</p>';
        modal.style.display = 'block';

        const res = await fetch('/dashboard/disasters/import-runs');
        const runs = res.ok ? await res.json() : [];
        if (runs.length === 0) {
            body.innerHTML = '<p>No import runs recorded yet.</p>';
            return;
        }
        body.innerHTML = runs.map(r => `
            <div class="timeline-item">
                <div style="display:flex; justify-content:space-between;">
                    <strong>Run #${r.run_id} — ${esc(r.source_name)} (${esc(r.import_mode)})</strong>
                    <span class="status-badge" style="background:${r.status === 'Failed' ? '#ffcdd2; color:#c62828;' : '#c8e6c9; color:#1b5e20;'}">${esc(r.status)}</span>
                </div>
                <div style="font-size:0.85rem; margin-top:4px;">
                    Fetched: ${r.records_fetched} | Inserted: ${r.records_inserted} | Duplicates: ${r.records_duplicate} | Failed: ${r.records_failed}
                </div>
                ${r.error_message ? `<div style="color:#c62828; font-size:0.82rem; margin-top:4px;">Error: ${esc(r.error_message)}</div>` : ''}
                <small style="color:var(--gray);">Triggered by ${esc(r.triggered_by_name)} at ${fmtTs(r.started_at)}</small>
            </div>
        `).join('');
    }

    function openVerifyEventModal(eventId) {
        const ev = window.__cachedDisasterEvents?.get(String(eventId));
        if (!ev) return;
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-form-container');
        const saveBtn = document.getElementById('modal-save');

        title.textContent = `Admin Review — Disaster Event #${ev.event_id}`;
        body.innerHTML = `
            <div style="background:#f8f9fa; padding:10px; border-radius:6px; margin-bottom:14px; font-size:0.9rem;">
                <strong>${esc(ev.title)}</strong><br>
                Source: ${esc(ev.source_name)} | Event Date: ${ev.event_date ? String(ev.event_date).slice(0, 10) : 'Undated'}<br>
                Current Classification: ${classBadge(ev.event_classification)}
            </div>
            <form id="verify-event-form">
                <div class="form-group">
                    <label for="ver_status">Admin Verification Decision</label>
                    <select class="form-control" id="ver_status" required>
                        <option value="Verified" ${ev.verification_status === 'Verified' ? 'selected' : ''}>Verified (Approve for Operational Use)</option>
                        <option value="Marked Historical" ${ev.verification_status === 'Marked Historical' ? 'selected' : ''}>Marked Historical (Archive Only)</option>
                        <option value="Rejected" ${ev.verification_status === 'Rejected' ? 'selected' : ''}>Rejected (Unreliable / Duplicate)</option>
                    </select>
                </div>
                ${ev.event_classification === 'Historical' ? `
                <div class="form-group">
                    <label style="display:flex; gap:8px; align-items:center; color:#b45309;">
                        <input type="checkbox" id="ver_override_hist">
                        Explicitly confirm promoting this Historical record for an admin-authorized operational exercise/recurrence
                    </label>
                </div>` : ''}
                <div class="form-group">
                    <label for="ver_state">State / Region</label>
                    <input type="text" class="form-control" id="ver_state" value="${esc(ev.state_region || '')}">
                </div>
                <div class="form-group">
                    <label for="ver_district">District</label>
                    <input type="text" class="form-control" id="ver_district" value="${esc(ev.district || '')}">
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                    <div class="form-group">
                        <label for="ver_lat">Latitude (Admin-verified only)</label>
                        <input type="number" step="0.000001" class="form-control" id="ver_lat" value="${ev.latitude !== null ? ev.latitude : ''}">
                    </div>
                    <div class="form-group">
                        <label for="ver_lon">Longitude (Admin-verified only)</label>
                        <input type="number" step="0.000001" class="form-control" id="ver_lon" value="${ev.longitude !== null ? ev.longitude : ''}">
                    </div>
                </div>
                <div class="form-group">
                    <label for="ver_notes">Verification Notes</label>
                    <textarea class="form-control" id="ver_notes">${esc(ev.verification_notes || '')}</textarea>
                </div>
            </form>
        `;
        saveBtn.style.display = 'block';
        saveBtn.textContent = 'Save Verification';
        saveBtn.onclick = async () => {
            const payload = {
                verification_status: document.getElementById('ver_status').value,
                confirm_historical_override: Boolean(document.getElementById('ver_override_hist')?.checked),
                state_region: document.getElementById('ver_state').value,
                district: document.getElementById('ver_district').value,
                latitude: document.getElementById('ver_lat').value === '' ? null : Number(document.getElementById('ver_lat').value),
                longitude: document.getElementById('ver_lon').value === '' ? null : Number(document.getElementById('ver_lon').value),
                verification_notes: document.getElementById('ver_notes').value
            };
            const res = await fetch(`/dashboard/disasters/${ev.event_id}/verify`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                closeAndResetModal();
                notify(`Event #${ev.event_id} updated: ${data.verification_status} (${data.event_classification})`, 'success');
                syncAfterMutation('disasters');
            } else {
                notify(data.error || 'Verification failed', 'error');
            }
        };
        modal.style.display = 'block';
    }

    // -------------------------------------------------------------------------
    // RELIEF OPERATIONS & WORKSPACE
    // -------------------------------------------------------------------------
    function openCreateOperationModal(eventId) {
        const ev = window.__cachedDisasterEvents?.get(String(eventId));
        if (!ev) return;
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-form-container');
        const saveBtn = document.getElementById('modal-save');

        title.textContent = `Create Relief Operation from Verified Event #${ev.event_id}`;
        body.innerHTML = `
            <form id="create-op-form">
                <div class="form-group">
                    <label for="op_name">Operation Name</label>
                    <input type="text" class="form-control" id="op_name" value="${esc(ev.title.slice(0, 120))} — Relief Response" required>
                </div>
                <div class="form-group">
                    <label for="op_districts">Affected Districts</label>
                    <input type="text" class="form-control" id="op_districts" value="${esc(ev.district || ev.state_region || '')}" placeholder="e.g., Bengaluru Urban, Wayanad" required>
                </div>
                <div class="form-group">
                    <label for="op_locations">Affected Locations / Wards</label>
                    <input type="text" class="form-control" id="op_locations" value="${esc(ev.location_text || '')}">
                </div>
                <div class="form-group">
                    <label for="op_severity">Severity</label>
                    <select class="form-control" id="op_severity">
                        <option value="LOW">LOW</option>
                        <option value="MEDIUM">MEDIUM</option>
                        <option value="HIGH" selected>HIGH</option>
                        <option value="CRITICAL">CRITICAL</option>
                    </select>
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                    <div class="form-group">
                        <label for="op_lat">Operation Latitude</label>
                        <input type="number" step="0.000001" class="form-control" id="op_lat" value="${ev.latitude !== null ? ev.latitude : ''}">
                    </div>
                    <div class="form-group">
                        <label for="op_lon">Operation Longitude</label>
                        <input type="number" step="0.000001" class="form-control" id="op_lon" value="${ev.longitude !== null ? ev.longitude : ''}">
                    </div>
                </div>
                <div class="form-group">
                    <label for="op_pop">Estimated Affected Population (Leave blank unless source/admin verified)</label>
                    <input type="number" min="0" class="form-control" id="op_pop">
                </div>
                <div class="form-group">
                    <label for="op_pop_source">Population Source / Assessment Note (Required if population entered)</label>
                    <input type="text" class="form-control" id="op_pop_source" placeholder="e.g., District Collector SitRep #2">
                </div>
            </form>
        `;
        saveBtn.style.display = 'block';
        saveBtn.textContent = 'Create Operation';
        saveBtn.onclick = async () => {
            const payload = {
                event_id: ev.event_id,
                operation_name: document.getElementById('op_name').value,
                affected_districts: document.getElementById('op_districts').value,
                affected_locations: document.getElementById('op_locations').value,
                severity: document.getElementById('op_severity').value,
                latitude: document.getElementById('op_lat').value === '' ? null : Number(document.getElementById('op_lat').value),
                longitude: document.getElementById('op_lon').value === '' ? null : Number(document.getElementById('op_lon').value),
                estimated_affected_population: document.getElementById('op_pop').value === '' ? null : Number(document.getElementById('op_pop').value),
                population_source_note: document.getElementById('op_pop_source').value
            };
            const res = await fetch('/dashboard/operations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                closeAndResetModal();
                notify(`Relief Operation #${data.operation_id} created!`, 'success');
                syncAfterMutation('operations');
                openOperationWorkspace(data.operation_id);
            } else {
                notify(data.error || 'Failed to create operation', 'error');
            }
        };
        modal.style.display = 'block';
    }

    async function loadReliefOperations() {
        const tbody = document.getElementById('operations-tbody');
        if (!tbody) return;
        const status = document.getElementById('filter-op-status')?.value || '';
        const url = status ? `/dashboard/operations?status=${encodeURIComponent(status)}` : '/dashboard/operations';

        try {
            const res = await apiFetch(url);
            const ops = res.ok ? await res.json() : [];
            window.__cachedOperations = new Map(ops.map(o => [String(o.operation_id), o]));
            if (ops.length === 0) {
                tbody.innerHTML = '<tr><td colspan="7" class="text-center">No relief operations created yet. Verify an imported disaster event above to create one.</td></tr>';
                return;
            }
            tbody.innerHTML = ops.map(op => `
                <tr>
                    <td>#${op.operation_id}</td>
                    <td>
                        <strong>${esc(op.operation_name)}</strong><br>
                        <small style="color:var(--gray);">From Event #${op.event_id}: ${esc(op.source_name)}</small>
                    </td>
                    <td>${esc(op.affected_districts)}</td>
                    <td><span class="status-badge" style="background:${op.severity === 'CRITICAL' ? '#ffcdd2; color:#c62828;' : '#fff9c4; color:#8d6e00;'}">${esc(op.severity)}</span></td>
                    <td>
                        <small>Reqs: ${op.completed_requests}/${op.total_requests} · Alloc: ${op.delivered_allocations}/${op.total_allocations} · Vols: ${op.assigned_volunteers} · Disp: ${op.total_dispatches}</small>
                    </td>
                    <td><span class="status-badge" style="background:${op.status === 'Active' ? '#c8e6c9; color:#1b5e20;' : '#e2e8f0; color:#475569;'}">${esc(op.status)}</span></td>
                    <td class="actions">
                        <button class="btn btn-primary" style="padding:4px 8px; font-size:0.78rem;" onclick="window.DisasterOps.openOperationWorkspace(${op.operation_id})">Manage</button>
                        <button class="btn btn-secondary" style="padding:4px 8px; font-size:0.78rem;" onclick="window.DisasterOps.openEditOperationModal(${op.operation_id})">Edit</button>
                    </td>
                </tr>
            `).join('');
        } catch (err) {
            tbody.innerHTML = '<tr><td colspan="7" class="text-center">Error loading relief operations.</td></tr>';
        }
    }

    function openEditOperationModal(operationId) {
        const op = window.__cachedOperations?.get(String(operationId));
        if (!op) return;
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-form-container');
        const saveBtn = document.getElementById('modal-save');

        title.textContent = `Edit Relief Operation #${op.operation_id}`;
        body.innerHTML = `
            <form id="edit-op-form">
                <div class="form-group">
                    <label for="edit_op_name">Operation Name</label>
                    <input type="text" class="form-control" id="edit_op_name" value="${esc(op.operation_name)}" required>
                </div>
                <div class="form-group">
                    <label for="edit_op_districts">Affected Districts</label>
                    <input type="text" class="form-control" id="edit_op_districts" value="${esc(op.affected_districts)}" required>
                </div>
                <div class="form-group">
                    <label for="edit_op_locations">Affected Locations</label>
                    <input type="text" class="form-control" id="edit_op_locations" value="${esc(op.affected_locations || '')}">
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                    <div class="form-group">
                        <label for="edit_op_severity">Severity</label>
                        <select class="form-control" id="edit_op_severity">
                            <option value="LOW" ${op.severity === 'LOW' ? 'selected' : ''}>LOW</option>
                            <option value="MEDIUM" ${op.severity === 'MEDIUM' ? 'selected' : ''}>MEDIUM</option>
                            <option value="HIGH" ${op.severity === 'HIGH' ? 'selected' : ''}>HIGH</option>
                            <option value="CRITICAL" ${op.severity === 'CRITICAL' ? 'selected' : ''}>CRITICAL</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label for="edit_op_status">Status</label>
                        <select class="form-control" id="edit_op_status">
                            <option value="Active" ${op.status === 'Active' ? 'selected' : ''}>Active</option>
                            <option value="Monitoring" ${op.status === 'Monitoring' ? 'selected' : ''}>Monitoring</option>
                            <option value="Closed" ${op.status === 'Closed' ? 'selected' : ''}>Closed</option>
                        </select>
                    </div>
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                    <div class="form-group">
                        <label for="edit_op_lat">Latitude</label>
                        <input type="number" step="0.000001" class="form-control" id="edit_op_lat" value="${op.latitude !== null ? op.latitude : ''}">
                    </div>
                    <div class="form-group">
                        <label for="edit_op_lon">Longitude</label>
                        <input type="number" step="0.000001" class="form-control" id="edit_op_lon" value="${op.longitude !== null ? op.longitude : ''}">
                    </div>
                </div>
            </form>
        `;
        saveBtn.style.display = 'block';
        saveBtn.textContent = 'Save Operation';
        saveBtn.onclick = async () => {
            const payload = {
                operation_name: document.getElementById('edit_op_name').value,
                affected_districts: document.getElementById('edit_op_districts').value,
                affected_locations: document.getElementById('edit_op_locations').value,
                severity: document.getElementById('edit_op_severity').value,
                status: document.getElementById('edit_op_status').value,
                latitude: document.getElementById('edit_op_lat').value === '' ? null : Number(document.getElementById('edit_op_lat').value),
                longitude: document.getElementById('edit_op_lon').value === '' ? null : Number(document.getElementById('edit_op_lon').value)
            };
            const res = await apiFetch(`/dashboard/operations/${op.operation_id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                closeAndResetModal();
                notify(data.message || 'Operation updated', 'success');
                syncAfterMutation('operations');
                if (selectedOperationId === op.operation_id) openOperationWorkspace(op.operation_id);
            } else {
                notify(data.error || 'Failed to update operation', 'error');
            }
        };
        modal.style.display = 'block';
    }

    async function openOperationWorkspace(operationId) {
        selectedOperationId = operationId;
        const panel = document.getElementById('operation-workspace-panel');
        if (!panel) return;
        panel.style.display = 'block';
        panel.innerHTML = '<p>Loading operation workspace...</p>';

        try {
            const [detailRes, allReqsRes, allInvRes, allVolsRes, allHospRes, allShelRes, allCentRes] = await Promise.all([
                apiFetch(`/dashboard/operations/${operationId}`),
                apiFetch('/dashboard/requests'),
                apiFetch('/dashboard/resources'),
                apiFetch('/dashboard/volunteers'),
                apiFetch('/dashboard/hospitals'),
                apiFetch('/dashboard/shelters'),
                apiFetch('/dashboard/reliefcenters')
            ]);
            const detail = await detailRes.json();
            if (!detailRes.ok) {
                panel.innerHTML = `<p style="color:var(--danger);">${esc(detail.error || 'Could not load operation')}</p>`;
                return;
            }
            const op = detail.operation;
            const allReqs = allReqsRes.ok ? await allReqsRes.json() : [];
            const allInv = allInvRes.ok ? await allInvRes.json() : [];
            const allVols = allVolsRes.ok ? await allVolsRes.json() : [];
            const hospitals = allHospRes.ok ? await allHospRes.json() : [];
            const shelters = allShelRes.ok ? await allShelRes.json() : [];
            const centers = allCentRes.ok ? await allCentRes.json() : [];

            const isClosed = op.status === 'Closed';
            const linkedReqIds = new Set((detail.requests || []).map(r => r.request_id));
            const unlinkedReqs = allReqs.filter(r => !linkedReqIds.has(r.request_id));
            const assignedVolIds = new Set((detail.volunteers || []).map(v => v.volunteer_id));
            const availVols = allVols.filter(v => !assignedVolIds.has(v.volunteer_id));

            const nearbyHtml = detail.nearby_facilities && detail.nearby_facilities.facilities.length > 0
                ? `<p style="font-size:0.8rem; color:var(--gray); margin-bottom:6px;">${esc(detail.nearby_facilities.distance_note)}</p>` +
                  detail.nearby_facilities.facilities.slice(0, 6).map(f =>
                      `<div style="padding:6px; border-bottom:1px solid #eee; font-size:0.86rem;">
                          <strong>${esc(f.name)}</strong> (${esc(f.facility_type)}) — <strong>${f.distance_km} km</strong> straight-line · ${esc(f.source)}
                          ${f.capacity !== null ? ` · Cap: ${f.current_occupancy}/${f.capacity}` : ' · <em>OSM record (capacity unverified)</em>'}
                       </div>`
                  ).join('')
                : '<p style="font-size:0.85rem; color:var(--gray);">No geocoded facilities within 50 km (set operation coordinates &amp; verify facilities in Facility Discovery tab).</p>';

            panel.innerHTML = `
                <div class="table-header">
                    <div>
                        <h2>Operation #${op.operation_id}: ${esc(op.operation_name)}</h2>
                        <small style="color:var(--gray);">
                            Source Event: ${esc(op.event_title)} (${esc(op.source_name)}, retrieved ${fmtTs(op.retrieved_at)}) ·
                            Districts: ${esc(op.affected_districts)} · Severity: <strong>${esc(op.severity)}</strong> · Status: <strong>${esc(op.status)}</strong>
                            ${op.estimated_affected_population !== null ? ` · Est. Affected: ${op.estimated_affected_population.toLocaleString()} (${esc(op.population_source_note)})` : ''}
                        </small>
                    </div>
                    <div class="table-actions">
                        ${!isClosed ? `<button class="btn btn-danger" id="btn-close-op">Close Operation</button>` : ''}
                        <button class="btn btn-secondary" onclick="document.getElementById('operation-workspace-panel').style.display='none'">Hide</button>
                    </div>
                </div>

                <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(340px, 1fr)); gap:16px; margin-top:14px;">
                    <!-- Linked Requests -->
                    <div style="border:1px solid #e2e8f0; border-radius:6px; padding:12px;">
                        <h3 style="margin-bottom:8px;">1. Linked Emergency Requests (${detail.requests.length})</h3>
                        ${!isClosed ? `
                        <div style="display:flex; gap:6px; margin-bottom:10px;">
                            <select id="op-link-req-select" class="form-control" style="padding:6px;">
                                <option value="">Select existing request to link...</option>
                                ${unlinkedReqs.map(r => `<option value="${r.request_id}">#${r.request_id} ${esc(r.victim_name)} — ${r.quantity} ${esc(r.resource_name)} [${r.status}]</option>`).join('')}
                            </select>
                            <button class="btn btn-primary" id="btn-op-link-req">Link</button>
                        </div>` : ''}
                        ${detail.requests.length === 0 ? '<p style="font-size:0.85rem; color:var(--gray);">No requests linked yet.</p>' : detail.requests.map(r => `
                            <div style="padding:6px; border-bottom:1px solid #eee; font-size:0.86rem;">
                                <strong>Req #${r.request_id}</strong> (${esc(r.victim_name)}): ${r.quantity} × ${esc(r.resource_name)} — <span class="status-badge status-${r.status.toLowerCase()}">${esc(r.status)}</span>
                            </div>
                        `).join('')}
                    </div>

                    <!-- ACID Stock Allocations -->
                    <div style="border:1px solid #e2e8f0; border-radius:6px; padding:12px;">
                        <h3 style="margin-bottom:8px;">2. ACID Inventory Allocations (${detail.allocations.length})</h3>
                        ${!isClosed ? `
                        <div style="display:grid; grid-template-columns:1fr 90px; gap:6px; margin-bottom:6px;">
                            <select id="op-alloc-res" class="form-control" style="padding:6px;">
                                <option value="">Select ReliefX Inventory Batch...</option>
                                ${allInv.map(i => `<option value="${i.id}">Batch #${i.id}: ${esc(i.resource_name)} (${i.quantity} ${esc(i.unit)} @ ${esc(i.location)})</option>`).join('')}
                            </select>
                            <input type="number" min="1" id="op-alloc-qty" class="form-control" style="padding:6px;" placeholder="Qty">
                        </div>
                        <div style="display:grid; grid-template-columns:130px 1fr; gap:6px; margin-bottom:6px;">
                            <select id="op-alloc-dest-type" class="form-control" style="padding:6px;">
                                <option value="Hospital">Hospital</option>
                                <option value="Shelter">Shelter</option>
                                <option value="Relief Centre">Relief Centre</option>
                                <option value="Affected Area">Affected Area</option>
                            </select>
                            <input type="text" id="op-alloc-dest-label" class="form-control" style="padding:6px;" placeholder="Destination facility or area name">
                        </div>
                        <div style="display:flex; gap:6px; margin-bottom:10px;">
                            <select id="op-alloc-req-id" class="form-control" style="padding:6px;">
                                <option value="">Optional: Link to Request...</option>
                                ${detail.requests.map(r => `<option value="${r.request_id}">Req #${r.request_id} (${esc(r.victim_name)})</option>`).join('')}
                            </select>
                            <button class="btn" style="background:var(--secondary); color:#fff;" id="btn-op-allocate">Allocate (ACID)</button>
                        </div>` : ''}
                        ${detail.allocations.length === 0 ? '<p style="font-size:0.85rem; color:var(--gray);">No inventory allocated yet.</p>' : detail.allocations.map(a => `
                            <div style="padding:6px; border-bottom:1px solid #eee; font-size:0.85rem; display:flex; justify-content:space-between; align-items:center; gap:6px;">
                                <span><strong>${a.quantity_allocated} ${esc(a.unit)} ${esc(a.resource_name)}</strong> → ${esc(a.destination_label)} (<em>${esc(a.delivery_status)}</em>)</span>
                                ${!isClosed && a.delivery_status !== 'Delivered' && a.delivery_status !== 'Cancelled' ? `
                                    <span style="display:flex; gap:4px;">
                                        <button class="btn" style="padding:3px 7px; font-size:0.74rem; background:var(--secondary); color:#fff;" onclick="window.DisasterOps.confirmAllocationDelivery(${a.allocation_id})">Confirm Delivery</button>
                                        <button class="btn btn-danger" style="padding:3px 7px; font-size:0.74rem;" onclick="window.DisasterOps.cancelAllocation(${a.allocation_id})">Cancel</button>
                                    </span>
                                ` : ''}
                            </div>
                        `).join('')}
                    </div>

                    <!-- Operation Volunteers -->
                    <div style="border:1px solid #e2e8f0; border-radius:6px; padding:12px;">
                        <h3 style="margin-bottom:8px;">3. Assigned Volunteers (${detail.volunteers.length})</h3>
                        ${!isClosed ? `
                        <div style="display:flex; gap:6px; margin-bottom:10px;">
                            <select id="op-vol-select" class="form-control" style="padding:6px;">
                                <option value="">Select registered volunteer...</option>
                                ${availVols.map(v => `<option value="${v.volunteer_id}">${esc(v.user_name)} (${esc(v.availability)})</option>`).join('')}
                            </select>
                            <button class="btn btn-primary" id="btn-op-assign-vol">Assign</button>
                        </div>` : ''}
                        ${detail.volunteers.length === 0 ? '<p style="font-size:0.85rem; color:var(--gray);">No volunteers assigned to this operation yet.</p>' : detail.volunteers.map(v => `
                            <div style="padding:6px; border-bottom:1px solid #eee; font-size:0.86rem; display:flex; justify-content:space-between; align-items:center;">
                                <span><strong>${esc(v.volunteer_name)}</strong> (${esc(v.availability)}) — ${esc(v.skills || 'General')}</span>
                                ${!isClosed ? `<button class="btn btn-danger" style="padding:2px 6px; font-size:0.72rem;" onclick="window.DisasterOps.removeOperationVolunteer(${op.operation_id}, ${v.volunteer_id})">Remove</button>` : ''}
                            </div>
                        `).join('')}
                    </div>

                    <!-- Nearby Verified Facilities & Dispatches -->
                    <div style="border:1px solid #e2e8f0; border-radius:6px; padding:12px;">
                        <h3 style="margin-bottom:8px;">4. Nearby Verified Facilities &amp; Dispatches (${detail.dispatches.length})</h3>
                        ${nearbyHtml}
                        <div style="margin-top:10px; padding-top:8px; border-top:1px solid #eee;">
                            <strong>Operation Vehicle Dispatches:</strong>
                            ${detail.dispatches.length === 0 ? '<p style="font-size:0.84rem; color:var(--gray);">Dispatch vehicles from Emergency Requests tab (auto-linked via operation_id).</p>' : detail.dispatches.map(d => `
                                <div style="font-size:0.84rem; padding:4px 0;">Dispatch #${d.dispatch_id}: ${esc(d.vehicle_type)} (${esc(d.registration_number)}) — <strong>${esc(d.dispatch_status)}</strong></div>
                            `).join('')}
                        </div>
                    </div>
                </div>
            `;

            // Bind workspace buttons
            const linkBtn = document.getElementById('btn-op-link-req');
            if (linkBtn) {
                linkBtn.onclick = async () => {
                    const rid = document.getElementById('op-link-req-select').value;
                    if (!rid) return notify('Select a request first', 'error');
                    const r = await fetch(`/dashboard/operations/${operationId}/requests/${rid}`, { method: 'PUT' });
                    const d = await r.json().catch(() => ({}));
                    if (r.ok) { notify(d.message, 'success'); syncAfterMutation('operations'); openOperationWorkspace(operationId); }
                    else notify(d.error || 'Link failed', 'error');
                };
            }

            const allocBtn = document.getElementById('btn-op-allocate');
            if (allocBtn) {
                allocBtn.onclick = async () => {
                    const resource_item_id = Number(document.getElementById('op-alloc-res').value);
                    const quantity = Number(document.getElementById('op-alloc-qty').value);
                    const destination_type = document.getElementById('op-alloc-dest-type').value;
                    const destination_label = document.getElementById('op-alloc-dest-label').value.trim();
                    const request_id = document.getElementById('op-alloc-req-id').value ? Number(document.getElementById('op-alloc-req-id').value) : null;
                    if (!resource_item_id || !quantity || !destination_label) {
                        return notify('Select inventory batch, quantity, and destination', 'error');
                    }
                    const r = await fetch(`/dashboard/operations/${operationId}/allocations`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ resource_item_id, quantity, destination_type, destination_label, request_id })
                    });
                    const d = await r.json().catch(() => ({}));
                    if (r.ok) {
                        notify(`Allocated! Remaining stock: ${d.remaining_stock}`, 'success');
                        syncAfterMutation('operations');
                        openOperationWorkspace(operationId);
                    } else {
                        notify(`Rollback: ${d.error || 'Allocation failed'}`, 'error');
                    }
                };
            }

            const volBtn = document.getElementById('btn-op-assign-vol');
            if (volBtn) {
                volBtn.onclick = async () => {
                    const vid = Number(document.getElementById('op-vol-select').value);
                    if (!vid) return notify('Select a volunteer first', 'error');
                    const r = await fetch(`/dashboard/operations/${operationId}/volunteers`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ volunteer_id: vid })
                    });
                    const d = await r.json().catch(() => ({}));
                    if (r.ok) { notify(d.message, 'success'); syncAfterMutation('operations'); openOperationWorkspace(operationId); }
                    else notify(d.error || 'Volunteer assignment failed', 'error');
                };
            }

            const closeBtn = document.getElementById('btn-close-op');
            if (closeBtn) {
                closeBtn.onclick = async () => {
                    const notes = prompt('Enter operation closure notes (e.g., All linked requests and deliveries confirmed):');
                    if (notes === null) return;
                    const r = await fetch(`/dashboard/operations/${operationId}/close`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ closure_notes: notes })
                    });
                    const d = await r.json().catch(() => ({}));
                    if (r.ok) { notify(d.message, 'success'); syncAfterMutation('operations'); openOperationWorkspace(operationId); }
                    else notify(d.error || 'Failed to close operation', 'error');
                };
            }

            // Keep references to facilities lists for quick destination autofill
            const destTypeEl = document.getElementById('op-alloc-dest-type');
            const destLabelEl = document.getElementById('op-alloc-dest-label');
            if (destTypeEl && destLabelEl) {
                destTypeEl.onchange = () => {
                    if (destTypeEl.value === 'Hospital' && hospitals[0]) destLabelEl.value = hospitals[0].name;
                    else if (destTypeEl.value === 'Shelter' && shelters[0]) destLabelEl.value = shelters[0].name;
                    else if (destTypeEl.value === 'Relief Centre' && centers[0]) destLabelEl.value = centers[0].center_name;
                };
            }
        } catch (err) {
            panel.innerHTML = '<p style="color:var(--danger);">Error loading operation workspace.</p>';
        }
    }

    async function confirmAllocationDelivery(allocationId) {
        const res = await apiFetch(`/dashboard/operations/allocations/${allocationId}/status`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ delivery_status: 'Delivered' })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
            notify(data.message || 'Delivery confirmed', 'success');
            syncAfterMutation('operations');
            if (selectedOperationId) openOperationWorkspace(selectedOperationId);
        } else {
            notify(data.error || 'Failed to confirm delivery', 'error');
        }
    }

    async function cancelAllocation(allocationId) {
        if (!confirm('Cancel this allocation and restore stock to inventory?')) return;
        const res = await apiFetch(`/dashboard/operations/allocations/${allocationId}/status`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ delivery_status: 'Cancelled' })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
            notify('Allocation cancelled and inventory stock restored', 'success');
            syncAfterMutation('operations');
            if (selectedOperationId) openOperationWorkspace(selectedOperationId);
        } else {
            notify(data.error || 'Failed to cancel allocation', 'error');
        }
    }

    async function removeOperationVolunteer(operationId, volunteerId) {
        const res = await apiFetch(`/dashboard/operations/${operationId}/volunteers/${volunteerId}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
            notify(data.message || 'Volunteer removed from operation', 'success');
            syncAfterMutation('operations');
            if (selectedOperationId) openOperationWorkspace(selectedOperationId);
        } else {
            notify(data.error || 'Failed to remove volunteer', 'error');
        }
    }

    // -------------------------------------------------------------------------
    // FACILITY DISCOVERY & INTERACTIVE LEAFLET MAP (PHASE D)
    // -------------------------------------------------------------------------
    async function loadExternalFacilities() {
        const tbody = document.getElementById('ext-facilities-tbody');
        if (!tbody) return;
        const ver = document.getElementById('filter-extfac-verif')?.value || '';
        const type = document.getElementById('filter-extfac-type')?.value || '';
        const search = document.getElementById('search-extfac')?.value.trim() || '';

        let url = '/dashboard/facilities/external?';
        if (ver) url += `verification_status=${encodeURIComponent(ver)}&`;
        if (type) url += `facility_type=${encodeURIComponent(type)}&`;
        if (search) url += `search=${encodeURIComponent(search)}&`;

        try {
            const res = await fetch(url);
            const list = res.ok ? await res.json() : [];
            window.__cachedExtFacilities = new Map(list.map(f => [String(f.ext_facility_id), f]));
            if (list.length === 0) {
                tbody.innerHTML = '<tr><td colspan="7" class="text-center">No external facilities imported yet. Run Overpass API discovery or Manual OSM JSON/CSV import above.</td></tr>';
                return;
            }
            tbody.innerHTML = list.map(f => `
                <tr>
                    <td>#${f.ext_facility_id}</td>
                    <td><strong>${esc(f.facility_name)}</strong><br><small style="color:var(--gray);">${esc(f.address || f.locality || 'No street address in OSM')}</small></td>
                    <td style="text-transform:capitalize;">${esc(f.facility_type)}</td>
                    <td>${f.latitude}, ${f.longitude}</td>
                    <td>
                        ${f.source_url ? `<a href="${esc(f.source_url)}" target="_blank" rel="noopener noreferrer">${esc(f.osm_type)}/${esc(f.osm_id)}</a>` : `${esc(f.osm_type)}/${esc(f.osm_id)}`}<br>
                        <small style="color:var(--gray);">${esc(f.source_name)} · ${fmtTs(f.imported_at)}</small>
                    </td>
                    <td>${verifBadge(f.verification_status)}${f.promoted_hospital_id ? '<br><small>Hospital #' + f.promoted_hospital_id + '</small>' : ''}${f.promoted_shelter_id ? '<br><small>Shelter #' + f.promoted_shelter_id + '</small>' : ''}</td>
                    <td>
                        <button class="btn btn-primary" style="padding:4px 8px; font-size:0.78rem;" onclick="window.DisasterOps.openVerifyFacilityModal(${f.ext_facility_id})">Verify / Promote</button>
                    </td>
                </tr>
            `).join('');
        } catch (err) {
            tbody.innerHTML = '<tr><td colspan="7" class="text-center">Error loading external facilities.</td></tr>';
        }
    }

    function setOsmStatusBanner(message, type = 'info') {
        const banner = document.getElementById('osm-discovery-status');
        if (!banner) return;
        const styles = {
            info: 'background:#eff6ff; color:#1e40af; border:1px solid #bfdbfe;',
            success: 'background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0;',
            warning: 'background:#fffbeb; color:#92400e; border:1px solid #fde68a;',
            error: 'background:#fef2f2; color:#991b1b; border:1px solid #fecaca;'
        };
        banner.style.cssText = `display:block; padding:10px 14px; border-radius:6px; margin-bottom:12px; font-size:0.88rem; ${styles[type] || styles.info}`;
        banner.textContent = message;
    }

    async function runOsmFacilityDiscovery() {
        const latVal = document.getElementById('osm-lat')?.value;
        const lonVal = document.getElementById('osm-lon')?.value;
        const radius_km = Number(document.getElementById('osm-radius')?.value || 5);
        const locality = document.getElementById('osm-locality')?.value.trim() || '';
        const btn = document.getElementById('btn-discover-osm');

        const lat = Number(latVal);
        const lon = Number(lonVal);
        if (latVal === '' || lonVal === '' || !Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
            setOsmStatusBanner('Enter valid latitude (-90 to 90) and longitude (-180 to 180) coordinates.', 'error');
            return notify('Enter valid latitude and longitude', 'error');
        }
        if (!Number.isFinite(radius_km) || radius_km <= 0 || radius_km > 25) {
            setOsmStatusBanner('Search radius must be between 0.5 km and 25 km.', 'error');
            return notify('Radius must be between 0.5 and 25 km', 'error');
        }

        if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Querying Overpass...'; }
        setOsmStatusBanner(`Querying OpenStreetMap Overpass API around (${lat}, ${lon}) within ${radius_km} km...`, 'info');
        try {
            const res = await apiFetch('/dashboard/facilities/discover', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ latitude: lat, longitude: lon, radius_km, locality })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                const mirrorNote = data.overpass_endpoint ? ` via ${data.overpass_endpoint}` : '';
                const cacheNote = data.from_cache ? ' (cached)' : '';
                if (data.records_fetched === 0) {
                    setOsmStatusBanner(`Overpass search succeeded${mirrorNote}${cacheNote}, but no named hospitals/clinics/shelters were mapped within ${radius_km} km of (${lat}, ${lon}).`, 'warning');
                    notify('No mapped OSM facilities found in that radius.', 'success');
                } else {
                    const summary = `OSM Discovery succeeded${mirrorNote}${cacheNote}: ${data.records_fetched} found, ${data.records_inserted} newly imported, ${data.records_duplicate} already staged. (${data.attribution || '© OpenStreetMap contributors'})`;
                    setOsmStatusBanner(summary, 'success');
                    notify(`OSM Discovery: ${data.records_inserted} imported, ${data.records_duplicate} duplicates`, 'success');
                }
                syncAfterMutation('facilities');
                if (adminMap) {
                    adminMap.setView([lat, lon], 13);
                }
            } else {
                const errText = data.error || 'Overpass discovery failed (use Manual OSM Import as fallback)';
                setOsmStatusBanner(errText, 'error');
                notify(errText, 'error');
            }
        } catch (err) {
            setOsmStatusBanner('Network error reaching facility discovery endpoint. Please retry or use Manual OSM Import.', 'error');
            notify('Error reaching facility discovery endpoint', 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-satellite-dish"></i> Discover via Overpass API'; }
        }
    }

    function openManualFacilityImportModal() {
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-form-container');
        const saveBtn = document.getElementById('modal-save');

        title.textContent = 'Manual OSM Facility Import (JSON / GeoJSON / CSV)';
        body.innerHTML = `
            <p style="font-size:0.84rem; color:var(--gray); margin-bottom:10px;">
                Paste an OpenStreetMap Overpass JSON, GeoJSON FeatureCollection, or CSV export.
                Note: OSM records do NOT provide bed availability; operational capacity is verified manually by an admin.
            </p>
            <form id="manual-fac-form">
                <div class="form-group">
                    <label for="fac_imp_fmt">Format</label>
                    <select class="form-control" id="fac_imp_fmt">
                        <option value="json">JSON / Overpass JSON / GeoJSON</option>
                        <option value="csv">CSV</option>
                    </select>
                </div>
                <div class="form-group">
                    <label for="fac_imp_content">Facility Data</label>
                    <textarea class="form-control" id="fac_imp_content" rows="6" required placeholder='[{"osm_id":"1001","osm_type":"node","facility_name":"Victoria Hospital","facility_type":"hospital","latitude":12.9634,"longitude":77.5738,"locality":"Bengaluru"}]'></textarea>
                </div>
            </form>
        `;
        saveBtn.style.display = 'block';
        saveBtn.textContent = 'Import Facilities';
        saveBtn.onclick = async () => {
            const res = await fetch('/dashboard/facilities/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    format: document.getElementById('fac_imp_fmt').value,
                    content: document.getElementById('fac_imp_content').value
                })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                closeAndResetModal();
                notify(`Imported ${data.records_inserted} facilities (${data.records_duplicate} duplicates)`, 'success');
                syncAfterMutation('facilities');
            } else {
                notify(data.error || 'Facility import failed', 'error');
            }
        };
        modal.style.display = 'block';
    }

    function openVerifyFacilityModal(extId) {
        const fac = window.__cachedExtFacilities?.get(String(extId));
        if (!fac) return;
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-form-container');
        const saveBtn = document.getElementById('modal-save');

        title.textContent = `Verify External Facility — ${fac.facility_name}`;
        body.innerHTML = `
            <div style="background:#fffbeb; border:1px solid #fcd34d; padding:10px; border-radius:6px; font-size:0.84rem; margin-bottom:12px;">
                <strong>Data Integrity Notice:</strong> OpenStreetMap (${esc(fac.osm_type)}/${esc(fac.osm_id)}) does NOT establish current bed capacity or operating status.
                Enter capacity and occupancy ONLY from verified administrator assessment (leave 0 if unassessed).
            </div>
            <form id="verify-fac-form">
                <div class="form-group">
                    <label for="vf_status">Verification Decision</label>
                    <select class="form-control" id="vf_status">
                        <option value="Verified" selected>Verified</option>
                        <option value="Rejected">Rejected</option>
                        <option value="Unverified">Keep Unverified</option>
                    </select>
                </div>
                <div class="form-group">
                    <label for="vf_promote">Promote into ReliefX Operational Module (Optional)</label>
                    <select class="form-control" id="vf_promote">
                        <option value="">Stage as Verified Only (Do not promote yet)</option>
                        <option value="hospital" ${fac.facility_type === 'hospital' || fac.facility_type === 'clinic' ? 'selected' : ''}>Add to ReliefX Hospitals</option>
                        <option value="shelter" ${fac.facility_type === 'shelter' ? 'selected' : ''}>Add to ReliefX Shelters</option>
                    </select>
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                    <div class="form-group">
                        <label for="vf_cap">Admin-Verified Capacity (0 if unknown)</label>
                        <input type="number" min="0" class="form-control" id="vf_cap" value="0">
                    </div>
                    <div class="form-group">
                        <label for="vf_occ">Admin-Verified Occupancy</label>
                        <input type="number" min="0" class="form-control" id="vf_occ" value="0">
                    </div>
                </div>
                <div class="form-group">
                    <label for="vf_phone">Verified Contact Phone</label>
                    <input type="text" class="form-control" id="vf_phone" placeholder="Enter verified phone or leave blank">
                </div>
                <div class="form-group">
                    <label for="vf_notes">Verification Notes</label>
                    <input type="text" class="form-control" id="vf_notes" value="${esc(fac.notes || '')}">
                </div>
            </form>
        `;
        saveBtn.style.display = 'block';
        saveBtn.textContent = 'Save Verification';
        saveBtn.onclick = async () => {
            const payload = {
                verification_status: document.getElementById('vf_status').value,
                promote_to: document.getElementById('vf_promote').value || null,
                capacity: Number(document.getElementById('vf_cap').value || 0),
                current_occupancy: Number(document.getElementById('vf_occ').value || 0),
                phone: document.getElementById('vf_phone').value,
                notes: document.getElementById('vf_notes').value
            };
            const res = await fetch(`/dashboard/facilities/external/${fac.ext_facility_id}/verify`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                closeAndResetModal();
                notify('Facility verification saved!', 'success');
                syncAfterMutation('facilities');
            } else {
                notify(data.error || 'Verification failed', 'error');
            }
        };
        modal.style.display = 'block';
    }

    async function runNearbySearch() {
        const latVal = document.getElementById('nearby-lat')?.value;
        const lonVal = document.getElementById('nearby-lon')?.value;
        const radVal = document.getElementById('nearby-radius')?.value || 50;
        const box = document.getElementById('nearby-results-box');
        const btn = document.getElementById('btn-run-nearby');
        const lat = Number(latVal), lon = Number(lonVal), rad = Number(radVal);
        if (latVal === '' || lonVal === '' || !Number.isFinite(lat) || !Number.isFinite(lon) || !box) {
            return notify('Enter valid latitude and longitude', 'error');
        }

        if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Searching...'; }
        box.innerHTML = '<p style="font-size:0.86rem; color:var(--gray);">Calculating straight-line distances to verified facilities...</p>';

        try {
            const res = await apiFetch(`/dashboard/facilities/nearby?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&radius_km=${encodeURIComponent(rad)}`);
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                box.innerHTML = `<p style="color:var(--danger);">${esc(data.error || 'Nearby search failed')}</p>`;
                return notify(data.error || 'Nearby search failed', 'error');
            }

            if (adminMap && nearbyOverlayGroup) {
                nearbyOverlayGroup.clearLayers();
                L.circle([lat, lon], {
                    radius: Math.min(rad, 200) * 1000,
                    color: '#2563eb',
                    weight: 1.5,
                    fillColor: '#3b82f6',
                    fillOpacity: 0.06,
                    dashArray: '5, 5'
                }).bindPopup(`<strong>Search Origin</strong><br>${lat}, ${lon} (${rad} km straight-line radius)`).addTo(nearbyOverlayGroup);
            }

            if (!data.facilities || data.facilities.length === 0) {
                box.innerHTML = `<p style="color:var(--gray);">No verified geocoded facilities found within ${data.radius_km} km of (${lat}, ${lon}).</p>`;
                return;
            }
            box.innerHTML = `
                <p style="font-size:0.8rem; color:var(--gray); margin-bottom:8px;">${esc(data.distance_note)} | ${esc(data.attribution)}</p>
                <table class="data-table">
                    <thead><tr><th>Facility</th><th>Type</th><th>Distance (Straight-Line)</th><th>Capacity / Occupancy</th><th>Source</th></tr></thead>
                    <tbody>
                        ${data.facilities.map(f => `
                            <tr>
                                <td><strong>${esc(f.name)}</strong><br><small>${esc(f.address || '')}</small></td>
                                <td style="text-transform:capitalize;">${esc(f.facility_type)}</td>
                                <td><strong>${f.distance_km} km</strong></td>
                                <td>${f.capacity !== null ? `${f.current_occupancy} / ${f.capacity}` : '<em>Unverified (OSM)</em>'}</td>
                                <td><small>${esc(f.source)}</small></td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            `;
        } catch (err) {
            box.innerHTML = '<p style="color:var(--danger);">Network error running nearby search.</p>';
            notify('Error running nearby search', 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-search-location"></i> Find Nearby'; }
        }
    }

    function ensureAdminTileLayer(tileUrl) {
        if (!adminMap) return;
        const nextUrl = tileUrl || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
        if (adminTileLayer && adminTileUrl === nextUrl) return;
        if (adminTileLayer) adminMap.removeLayer(adminTileLayer);
        adminTileUrl = nextUrl;
        adminTileLayer = L.tileLayer(nextUrl, {
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors (ODbL)'
        });
        adminTileLayer.addTo(adminMap);
    }

    async function refreshAdminMap() {
        const mapEl = document.getElementById('admin-geo-map');
        if (!mapEl || typeof L === 'undefined') return;

        if (!adminMap) {
            adminMap = L.map('admin-geo-map');
            mapLayerGroup = L.layerGroup().addTo(adminMap);
            nearbyOverlayGroup = L.layerGroup().addTo(adminMap);
        }

        try {
            const res = await apiFetch('/dashboard/geo/map-data');
            if (!res.ok) {
                ensureAdminTileLayer();
                if (!adminMap._loaded) adminMap.setView([20.5937, 78.9629], 5);
                return;
            }
            const data = await res.json();
            ensureAdminTileLayer(data.tile_url);
            mapLayerGroup.clearLayers();
            const bounds = [];

            const addMarker = (lat, lon, color, popupHtml) => {
                if (lat === null || lat === undefined || lat === '' || lon === null || lon === undefined || lon === '') return;
                const la = Number(lat), lo = Number(lon);
                if (!Number.isFinite(la) || !Number.isFinite(lo) || la < -90 || la > 90 || lo < -180 || lo > 180) return;
                bounds.push([la, lo]);
                L.circleMarker([la, lo], {
                    radius: 8, fillColor: color, color: '#fff', weight: 2, opacity: 1, fillOpacity: 0.9
                }).bindPopup(popupHtml).addTo(mapLayerGroup);
            };

            (data.disasters || []).forEach(d => addMarker(d.latitude, d.longitude, '#f39c12',
                `<strong>Disaster Event #${d.event_id}</strong><br>${esc(d.title)}<br>Class: ${esc(d.event_classification)}<br>Source: ${esc(d.source_name)}`));
            (data.operations || []).forEach(o => addMarker(o.latitude, o.longitude, '#e74c3c',
                `<strong>Relief Operation #${o.operation_id}</strong><br>${esc(o.operation_name)}<br>Severity: ${esc(o.severity)} · ${esc(o.status)}`));
            (data.hospitals || []).forEach(h => addMarker(h.latitude, h.longitude, '#3498db',
                `<strong>Hospital: ${esc(h.name)}</strong><br>Occupancy: ${h.current_occupancy}/${h.capacity}<br>${esc(h.location)}`));
            (data.shelters || []).forEach(s => addMarker(s.latitude, s.longitude, '#2ecc71',
                `<strong>Shelter: ${esc(s.name)}</strong><br>Occupancy: ${s.current_occupancy}/${s.capacity}<br>${esc(s.address)}`));
            (data.relief_centers || []).forEach(c => addMarker(c.latitude, c.longitude, '#9b59b6',
                `<strong>Relief Centre: ${esc(c.center_name)}</strong><br>${esc(c.location)}`));
            (data.external_facilities || []).forEach(e => addMarker(e.latitude, e.longitude, '#64748b',
                `<strong>OSM Facility (${esc(e.verification_status)})</strong><br>${esc(e.facility_name)} (${esc(e.facility_type)})<br><small>OSM ${esc(e.osm_id)} · ${esc(e.source_name)} (ODbL)</small>`));

            adminMap.invalidateSize();
            if (bounds.length === 1) {
                adminMap.setView(bounds[0], 13);
            } else if (bounds.length > 1) {
                adminMap.fitBounds(bounds, { padding: [30, 30], maxZoom: 13 });
            } else {
                adminMap.setView([20.5937, 78.9629], 5);
            }
            setTimeout(() => adminMap && adminMap.invalidateSize(), 200);
        } catch (err) {
            console.error('Error refreshing admin map:', err);
            ensureAdminTileLayer();
            if (!adminMap._loaded) adminMap.setView([20.5937, 78.9629], 5);
        }
    }

    function init() {
        document.getElementById('btn-run-api-ingest')?.addEventListener('click', triggerApiIngestion);
        document.getElementById('btn-manual-disaster-import')?.addEventListener('click', openManualDisasterImportModal);
        document.getElementById('btn-view-import-runs')?.addEventListener('click', openImportRunsModal);
        document.getElementById('filter-disaster-class')?.addEventListener('change', loadDisasterEvents);
        document.getElementById('filter-disaster-verif')?.addEventListener('change', loadDisasterEvents);
        document.getElementById('search-disasters')?.addEventListener('input', loadDisasterEvents);
        document.getElementById('filter-op-status')?.addEventListener('change', loadReliefOperations);

        document.getElementById('btn-discover-osm')?.addEventListener('click', runOsmFacilityDiscovery);
        document.getElementById('btn-manual-fac-import')?.addEventListener('click', openManualFacilityImportModal);
        document.getElementById('filter-extfac-verif')?.addEventListener('change', loadExternalFacilities);
        document.getElementById('filter-extfac-type')?.addEventListener('change', loadExternalFacilities);
        document.getElementById('search-extfac')?.addEventListener('input', loadExternalFacilities);
        document.getElementById('btn-run-nearby')?.addEventListener('click', runNearbySearch);
        document.getElementById('btn-refresh-map')?.addEventListener('click', refreshAdminMap);
    }

    document.addEventListener('DOMContentLoaded', init);

    window.DisasterOps = {
        loadDisasterEvents,
        deleteDisasterEvent,
        loadReliefOperations,
        openVerifyEventModal,
        openCreateOperationModal,
        openEditOperationModal,
        openOperationWorkspace,
        refreshOpenWorkspace: () => {
            const panel = document.getElementById('operation-workspace-panel');
            if (selectedOperationId && panel && panel.style.display !== 'none') {
                openOperationWorkspace(selectedOperationId);
            }
        },
        confirmAllocationDelivery,
        cancelAllocation,
        removeOperationVolunteer,
        loadExternalFacilities,
        refreshAdminMap
    };
})();
