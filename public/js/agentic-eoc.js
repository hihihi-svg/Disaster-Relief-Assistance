/**
 * =============================================================================
 * RELIEFX PHASE 3 — EMERGENCY OPERATIONS CENTRE (EOC) AGENTIC FRONTEND
 *
 * Connects the clean white Admin Command Centre to the Local Offline Agentic AI
 * & Dispatch Management APIs (`/dashboard/agent/*`).
 * =============================================================================
 */
(function () {
    let selectedReportId = null;
    let hazardMap = null;
    let hazardLayerGroup = null;
    let incidentGeoMap = null;
    let incidentGeoLayerGroup = null;

    const OSM_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
    const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors (ODbL)';

    function esc(v) {
        if (v === null || v === undefined) return '';
        return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function fmtTs(v) {
        if (!v) return 'N/A';
        const d = new Date(v);
        return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
    }

    function apiFetch(url, options = {}) {
        return fetch(url, { cache: 'no-store', ...options });
    }

    function notify(msg, type = 'success') {
        if (typeof window.showNotification === 'function') window.showNotification(msg, type);
        else console.log(`[${type}] ${msg}`);
    }

    function debounce(fn, delay = 260) {
        let t;
        return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), delay); };
    }

    function priorityBadge(p) {
        const val = String(p || 'Medium');
        const cls = val === 'Critical' || val === 'CRITICAL' ? 'badge-critical'
            : (val === 'High' || val === 'HIGH' ? 'badge-high'
                : (val === 'Low' || val === 'LOW' ? 'badge-verified' : 'badge-medium'));
        return `<span class="status-badge ${cls}">${esc(val)}</span>`;
    }

    function planStatusBadge(st) {
        const s = String(st || 'Awaiting_Approval');
        const map = {
            'Proposed': ['badge-unknown', 'Proposed'],
            'Awaiting_Approval': ['badge-medium', 'Awaiting Approval'],
            'Approved': ['badge-explicit', 'Approved'],
            'Partially_Approved': ['badge-explicit', 'Partially Approved'],
            'Executing': ['badge-inferred', 'Executing'],
            'Completed': ['badge-verified', 'Completed'],
            'Rejected': ['status-rejected', 'Rejected'],
            'Cancelled': ['status-rejected', 'Cancelled'],
            'Assigned': ['badge-explicit', 'Assigned'],
            'Acknowledged': ['badge-verified', 'Acknowledged'],
            'En_Route': ['badge-inferred', 'En Route'],
            'Arrived': ['badge-verified', 'Arrived'],
            'Failed': ['badge-critical', 'Failed']
        };
        const [cls, label] = map[s] || ['badge-unknown', s.replace(/_/g, ' ')];
        return `<span class="status-badge ${cls}">${esc(label)}</span>`;
    }

    function renderBarList(items, colorFn) {
        if (!items || items.length === 0) return '<div class="empty-state">No records recorded yet.</div>';
        const maxVal = Math.max(1, ...items.map(i => Number(i.value || 0)));
        return `<div class="bar-list">${items.map(i => {
            const pct = Math.max(4, Math.round((Number(i.value || 0) / maxVal) * 100));
            const color = typeof colorFn === 'function' ? colorFn(i) : 'var(--cc-accent)';
            return `
                <div class="bar-row">
                    <div class="bar-row-meta"><span>${esc(i.label)}</span><strong class="mono">${esc(i.value)}</strong></div>
                    <div class="bar-track"><div class="bar-fill" style="width:${pct}%; background:${color};"></div></div>
                </div>
            `;
        }).join('')}</div>`;
    }

    // =========================================================================
    // 1. OVERVIEW TELEMETRY & CONNECTIVITY
    // =========================================================================
    async function loadOverview() {
        try {
            const res = await apiFetch('/dashboard/agent/overview');
            if (!res.ok) return;
            const data = await res.json();

            const conn = data.connectivity || {};
            const intel = data.intelligence || {};
            const geo = data.geospatial || {};

            const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
            setText('status-mysql-text', conn.mysql?.connected ? 'Online' : 'Offline');
            setText('status-mongo-text', conn.mongodb?.connected ? 'Atlas Online' : `Offline Cache (${conn.mongodb?.cachedZones || 0}z)`);
            setText('status-ai-text', conn.ollama?.reachable ? `Ollama (${conn.ollama.configuredModel})` : 'Ollama Offline');

            const mongoPill = document.getElementById('pill-mongo');
            if (mongoPill) mongoPill.className = `conn-pill ${conn.mongodb?.connected ? 'ok' : 'warn'}`;
            const aiPill = document.getElementById('pill-ai');
            if (aiPill) aiPill.className = `conn-pill ${conn.ollama?.reachable ? 'ok' : 'warn'}`;

            setText('kpi-ai-reports', intel.totalReports || 0);
            setText('kpi-ai-critical', intel.criticalCount || 0);
            setText('kpi-ai-high', intel.highCount || 0);
            setText('kpi-pending-reviews', intel.awaitingApprovalPlans || 0);
            setText('kpi-pending-recs', intel.activeDeployments || 0);
            setText('kpi-pending-dups', intel.queuedNotifications || 0);
            setText('kpi-needs-review', intel.completedDeployments || 0);
            setText('kpi-unverified-osm', geo.geoFacilities?.unverifiedExternal ?? 0);

            setText('nav-badge-ai-reports', intel.totalReports || 0);
            setText('nav-badge-hazards', geo.hazardZones?.total || 0);
            const recBadge = document.getElementById('nav-badge-recs');
            if (recBadge) {
                const activeCnt = (intel.awaitingApprovalPlans || 0) + (intel.activePlans || 0);
                recBadge.textContent = activeCnt;
                recBadge.classList.toggle('badge-alert', (intel.awaitingApprovalPlans || 0) > 0);
            }

            // Notifications dropdown (real DB signals only)
            const notifs = data.notifications || [];
            const notifCnt = document.getElementById('notif-badge-count');
            const notifList = document.getElementById('notif-list');
            if (notifCnt) {
                notifCnt.textContent = notifs.length;
                notifCnt.classList.toggle('has-items', notifs.length > 0);
            }
            if (notifList) {
                if (notifs.length === 0) {
                    notifList.innerHTML = '<div class="notif-item" style="cursor:default;">No pending operational alerts.</div>';
                } else {
                    notifList.innerHTML = notifs.map(n => `
                        <div class="notif-item" data-notif-tab="${esc(n.tab)}">
                            <i class="fas fa-circle" style="font-size:0.5rem; margin-top:5px; color:${n.level === 'critical' ? 'var(--cc-critical)' : 'var(--cc-high)'};"></i>
                            <span>${esc(n.message)}</span>
                        </div>
                    `).join('');
                    notifList.querySelectorAll('[data-notif-tab]').forEach(el => {
                        el.addEventListener('click', () => {
                            document.getElementById('notif-dropdown')?.classList.remove('open');
                            if (typeof window.navigateCommandTab === 'function') window.navigateCommandTab(el.getAttribute('data-notif-tab'));
                        });
                    });
                }
            }

            // Overview charts
            const priEl = document.getElementById('viz-priority-distribution');
            if (priEl) {
                const combined = [
                    ...(intel.priorityDistribution || []).map(p => ({ label: `Plan: ${p.priority}`, value: p.count, key: p.priority.toLowerCase() })),
                    ...(data.operations?.requestPriorityDistribution || []).map(p => ({ label: `Ops Req: ${p.priority}`, value: p.count, key: p.priority.toLowerCase() }))
                ];
                priEl.innerHTML = renderBarList(combined, i => i.key.includes('critical') ? 'var(--cc-critical)' : (i.key.includes('high') ? 'var(--cc-high)' : (i.key.includes('medium') ? 'var(--cc-medium)' : 'var(--cc-success)')));
            }

            const catEl = document.getElementById('viz-category-distribution');
            if (catEl) {
                const cats = (intel.categoryDistribution || []).map(c => ({ label: c.category, value: c.count }));
                catEl.innerHTML = renderBarList(cats, () => 'var(--cc-accent)');
            }

            const tlEl = document.getElementById('viz-incident-timeline');
            if (tlEl) {
                const series = intel.timeline14d || [];
                if (series.length === 0) {
                    tlEl.innerHTML = '<div class="empty-state">No emergency reports recorded in the last 14 days.</div>';
                } else {
                    const maxC = Math.max(1, ...series.map(s => s.count));
                    const barW = Math.max(16, Math.floor(240 / series.length) - 4);
                    const svgW = Math.max(240, series.length * (barW + 6) + 12);
                    tlEl.innerHTML = `<svg width="100%" viewBox="0 0 ${svgW} 120">${series.map((s, idx) => {
                        const h = Math.max(8, Math.round((s.count / maxC) * 78));
                        const x = 8 + idx * (barW + 6);
                        const y = 92 - h;
                        return `<g><rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="3" fill="#0284C7" opacity="0.9"></rect><text x="${x + barW / 2}" y="${y - 4}" text-anchor="middle" fill="#0F172A" font-size="9" font-family="JetBrains Mono, monospace">${s.count}</text><text x="${x + barW / 2}" y="108" text-anchor="middle" fill="#64748B" font-size="8" font-family="JetBrains Mono, monospace">${esc(String(s.day).slice(5))}</text></g>`;
                    }).join('')}</svg>`;
                }
            }

            const geoEl = document.getElementById('viz-geospatial-summary');
            if (geoEl) {
                geoEl.innerHTML = renderBarList([
                    { label: 'Verified Operational Facilities', value: geo.geoFacilities?.verifiedOperational || 0, c: 'var(--cc-success)' },
                    { label: 'Unverified External OSM Candidates', value: geo.geoFacilities?.unverifiedExternal || 0, c: 'var(--cc-medium)' },
                    { label: 'Hazard Zones (Atlas / Local Cache)', value: geo.hazardZones?.total || 0, c: 'var(--cc-high)' },
                    { label: 'Local Offline Cached Facilities', value: geo.cachedFacilities || 0, c: 'var(--cc-accent)' }
                ], i => i.c);
            }

            const resEl = document.getElementById('viz-resource-health');
            if (resEl) {
                const list = (data.operations?.resourceInventoryByType || []).map(r => ({
                    label: `${r.resourceName} (${r.batches} batch${r.batches === 1 ? '' : 'es'})`,
                    value: r.totalQuantity,
                    low: r.lowStockBatches > 0
                }));
                resEl.innerHTML = renderBarList(list, i => i.low ? 'var(--cc-high)' : 'var(--cc-success)');
            }

            // System Status tab
            const sysGrid = document.getElementById('system-status-grid');
            if (sysGrid) {
                sysGrid.innerHTML = `
                    <div class="cc-panel">
                        <div class="panel-header"><h3><i class="fas fa-database" style="color:var(--cc-success);"></i> Local MySQL Store</h3></div>
                        <div class="field-grid">
                            <div class="field-box"><div class="field-box-head">Status</div><div class="field-box-val"><span class="status-badge badge-verified">Online (Local)</span></div></div>
                            <div class="field-box"><div class="field-box-head">Drivers Available</div><div class="field-box-val mono">${intel.availableDrivers || 0} / ${intel.totalDrivers || 0}</div></div>
                        </div>
                    </div>
                    <div class="cc-panel">
                        <div class="panel-header"><h3><i class="fas fa-robot" style="color:var(--cc-accent);"></i> Local Ollama Agent Runtime</h3></div>
                        <div class="field-grid">
                            <div class="field-box"><div class="field-box-head">Runtime</div><div class="field-box-val">${conn.ollama?.reachable ? '<span class="status-badge badge-verified">Online Offline-First</span>' : '<span class="status-badge badge-medium">Unavailable (Degraded Mode)</span>'}</div></div>
                            <div class="field-box"><div class="field-box-head">Configured Model</div><div class="field-box-val mono">${esc(conn.ollama?.configuredModel || 'gemma3:1b')}</div></div>
                        </div>
                    </div>
                    <div class="cc-panel">
                        <div class="panel-header"><h3><i class="fas fa-globe" style="color:var(--cc-high);"></i> Geospatial Engine (Dual Mode)</h3></div>
                        <div class="field-grid">
                            <div class="field-box"><div class="field-box-head">Atlas Status</div><div class="field-box-val">${conn.mongodb?.connected ? '<span class="status-badge badge-verified">Connected</span>' : '<span class="status-badge badge-medium">Offline — Using Local MySQL Cache</span>'}</div></div>
                            <div class="field-box"><div class="field-box-head">Local Offline Cache</div><div class="field-box-val mono">${conn.mongodb?.cachedZones || 0} zones · ${conn.mongodb?.cachedFacilities || 0} facilities</div></div>
                        </div>
                    </div>
                `;
            }
        } catch (err) {
            console.error('Overview load failed:', err);
        }
    }

    // =========================================================================
    // 2. EMERGENCY INTELLIGENCE: TEXT + LOCAL AUDIO INTAKE & CONCISE REPORT UI
    // =========================================================================
    async function loadReports(autoSelectId = null) {
        const listEl = document.getElementById('ai-reports-list');
        if (!listEl) return;

        const search = document.getElementById('ai-search-reports')?.value.trim() || '';
        const priority = document.getElementById('ai-filter-priority')?.value || '';
        const status = document.getElementById('ai-filter-status')?.value || '';
        let url = '/dashboard/agent/reports?';
        if (search) url += `search=${encodeURIComponent(search)}&`;
        if (priority) url += `priority=${encodeURIComponent(priority)}&`;
        if (status) url += `status=${encodeURIComponent(status)}&`;

        try {
            const res = await apiFetch(url);
            const rows = res.ok ? await res.json() : [];
            const cntEl = document.getElementById('ai-queue-count-label');
            if (cntEl) cntEl.textContent = `${rows.length} emergency report${rows.length === 1 ? '' : 's'}`;

            if (rows.length === 0) {
                listEl.innerHTML = '<div class="empty-state">No emergency reports yet. Submit text or audio below.</div>';
                return;
            }

            listEl.innerHTML = rows.map(r => {
                const pri = r.latest_priority || 'Medium';
                const priCls = pri === 'Critical' ? 'priority-critical' : (pri === 'High' ? 'priority-high' : (pri === 'Medium' ? 'priority-medium' : ''));
                const isSel = String(r.report_id) === String(selectedReportId);
                return `
                    <div class="report-queue-item ${priCls} ${isSel ? 'selected' : ''}" data-report-id="${r.report_id}" tabindex="0" role="button">
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; margin-bottom:5px;">
                            <span class="mono" style="font-size:0.78rem; font-weight:700; color:var(--cc-accent);">Report #${r.report_id}${r.latest_disaster_type && r.latest_disaster_type !== 'unknown' ? ` · ${esc(r.latest_disaster_type)}` : ''}</span>
                            ${priorityBadge(pri)}
                        </div>
                        <div style="font-size:0.83rem; color:var(--cc-text); margin-bottom:6px;">
                            ${esc(String(r.latest_summary || r.raw_message || '').slice(0, 105))}
                        </div>
                        <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.73rem; color:var(--cc-text-muted); gap:4px; flex-wrap:wrap;">
                            <span><i class="fas fa-map-marker-alt"></i> ${esc(r.reported_location_text || 'Location unverified')}</span>
                            ${r.latest_plan_status ? planStatusBadge(r.latest_plan_status) : '<span class="status-badge badge-unknown">Unprocessed</span>'}
                        </div>
                    </div>
                `;
            }).join('');

            listEl.querySelectorAll('.report-queue-item').forEach(el => {
                const open = () => selectReport(el.getAttribute('data-report-id'));
                el.addEventListener('click', open);
                el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
            });

            if (autoSelectId) selectReport(autoSelectId);
            else if (!selectedReportId && rows.length > 0) selectReport(rows[0].report_id);
        } catch (err) {
            listEl.innerHTML = `<div class="callout-banner callout-critical">Failed to load reports: ${esc(err.message)}</div>`;
        }
    }

    function readFileAsBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(new Error('Failed to read audio file'));
            reader.readAsDataURL(file);
        });
    }

    async function handleIntakeSubmit({ runAgent = true } = {}) {
        const textVal = document.getElementById('ai-raw-message')?.value.trim() || '';
        const audioInput = document.getElementById('ai-audio-file');
        const audioFile = audioInput?.files?.[0] || null;
        const statusEl = document.getElementById('ai-submit-status');
        const btnRun = document.getElementById('btn-submit-and-process');
        const btnRaw = document.getElementById('btn-submit-only');

        if (!textVal && !audioFile) {
            notify('Enter an emergency description or select an audio recording', 'error');
            return;
        }

        const latRaw = document.getElementById('ai-latitude')?.value.trim();
        const lonRaw = document.getElementById('ai-longitude')?.value.trim();
        if ((latRaw && !lonRaw) || (!latRaw && lonRaw)) {
            notify('Provide both latitude and longitude together, or leave both blank', 'error');
            return;
        }

        const setStatus = (html, cls = 'callout-info') => {
            if (!statusEl) return;
            statusEl.className = `callout-banner ${cls}`;
            statusEl.innerHTML = html;
        };

        if (btnRun) btnRun.disabled = true;
        if (btnRaw) btnRaw.disabled = true;
        setStatus(`<i class="fas fa-spinner fa-spin"></i> ${audioFile ? 'Transcribing local audio & running' : 'Running'} Local Agentic AI + MySQL/Geospatial tools...`);

        try {
            const payload = {
                rawMessage: textVal,
                channel: audioFile ? 'voice' : (document.getElementById('ai-channel')?.value || 'web'),
                reporterName: document.getElementById('ai-reporter-name')?.value.trim() || null,
                reporterContact: document.getElementById('ai-reporter-contact')?.value.trim() || null,
                location: document.getElementById('ai-location-text')?.value.trim() || null,
                latitude: latRaw === '' ? null : Number(latRaw),
                longitude: lonRaw === '' ? null : Number(lonRaw),
                reportedAt: document.getElementById('ai-reported-at')?.value || null,
                runAgent
            };

            if (audioFile) {
                payload.audioBase64 = await readFileAsBase64(audioFile);
                payload.audioFilename = audioFile.name;
                payload.audioMimeType = audioFile.type || 'audio/wav';
            }

            const res = await apiFetch('/dashboard/agent/reports/intake', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Intake failed');

            const modeNote = data.agentMode === 'offline_degraded'
                ? ' (Local Ollama offline — degraded tool-assisted plan generated)'
                : (data.agentMode ? ` (Local Ollama ${esc(data.modelName)})` : '');
            setStatus(`<i class="fas fa-check-circle" style="color:var(--cc-success);"></i> Report #${data.reportId} ready${modeNote}.`, data.agentMode === 'offline_degraded' ? 'callout-warning' : 'callout-info');
            notify(`Emergency Report #${data.reportId} processed`, 'success');

            document.getElementById('ai-report-submit-form')?.reset();
            selectedReportId = data.reportId;
            await loadReports(data.reportId);
            loadOverview();
        } catch (err) {
            setStatus(`<i class="fas fa-exclamation-triangle"></i> ${esc(err.message)}`, 'callout-critical');
            notify(err.message, 'error');
        } finally {
            if (btnRun) btnRun.disabled = false;
            if (btnRaw) btnRaw.disabled = false;
        }
    }

    async function selectReport(reportId) {
        selectedReportId = Number(reportId);
        document.querySelectorAll('#ai-reports-list .report-queue-item').forEach(el => {
            el.classList.toggle('selected', String(el.getAttribute('data-report-id')) === String(selectedReportId));
        });

        document.getElementById('ai-empty-inspector')?.classList.add('hidden');
        document.getElementById('ai-inspector-content')?.classList.remove('hidden');

        const headerEl = document.getElementById('ai-report-header-card');
        if (headerEl) headerEl.innerHTML = '<div class="text-muted"><i class="fas fa-spinner fa-spin"></i> Loading Report #' + esc(reportId) + '...</div>';

        try {
            const res = await apiFetch(`/dashboard/agent/reports/${reportId}`);
            const dossier = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(dossier.error || 'Failed to load dossier');

            renderConciseHeader(dossier);
            renderConciseOverview(dossier);
            renderRequirementsCards(dossier);
            renderLocationAndGeoSummary(dossier);
            renderResponsePlanPanel(dossier);
            renderLocalityVolunteerMatching(dossier);
            renderPlanApprovalAndExecutionPanel(dossier);
            renderTechnicalAuditDrawer(dossier);
        } catch (err) {
            if (headerEl) headerEl.innerHTML = `<div class="callout-banner callout-critical" style="margin-bottom:0;">${esc(err.message)}</div>`;
        }
    }

    function renderConciseHeader(d) {
        const el = document.getElementById('ai-report-header-card');
        if (!el) return;
        const r = d.report;
        const p = d.plan;
        const dis = p?.disasterType && p.disasterType !== 'unknown'
            ? p.disasterType.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
            : 'Emergency Report';
        const loc = p?.locationText || r.reported_location_text || 'Location Pending Verification';

        el.innerHTML = `
            <div>
                <div class="erd-header-title-row">
                    <span class="erd-report-id">Report #${r.report_id}</span>
                    <h2 class="erd-disaster-title">${esc(dis)}</h2>
                </div>
                <div class="erd-header-meta">
                    <span><i class="fas fa-map-marker-alt" style="color:var(--cc-accent);"></i> ${esc(loc)}</span>
                    <span><i class="far fa-clock"></i> ${fmtTs(r.reported_at)}</span>
                    ${d.audioFiles?.length ? `<span><i class="fas fa-microphone"></i> Audio attached (${esc(d.audioFiles[0].transcription_status)})</span>` : ''}
                </div>
            </div>
            <div class="erd-header-badges">
                ${p ? priorityBadge(p.priority) : ''}
                ${p ? planStatusBadge(p.planStatus) : '<button type="button" class="btn btn-primary btn-sm" id="btn-run-agent-now"><i class="fas fa-robot"></i> Generate Response Plan</button>'}
                ${p ? '<a href="#erd-admin-actions-section" class="btn btn-primary btn-sm"><i class="fas fa-clipboard-check"></i> View Response Plan</a>' : ''}
            </div>
        `;

        document.getElementById('btn-run-agent-now')?.addEventListener('click', () => runAgentAnalysis(r.report_id));
    }

    function renderConciseOverview(d) {
        const el = document.getElementById('erd-overview-section');
        if (!el) return;
        const p = d.plan;
        const needs = p?.reportedNeeds || {};
        const reqs = needs.requirements || {};
        const popVal = needs.affectedPopulation?.value;
        const popText = popVal !== null && popVal !== undefined
            ? `${needs.affectedPopulation.approximate ? '~' : ''}${popVal} people`
            : 'Unknown';
        const medText = reqs.medical?.quantity
            ? `${reqs.medical.quantity} medical case(s)`
            : (reqs.medical?.needed ? 'Medical help needed' : 'None reported');
        const rescueText = reqs.rescue?.needed ? 'Required' : (reqs.rescue?.provenance === 'inferred' ? 'Standby (inferred)' : 'Not reported');

        el.innerHTML = `
            <div class="erd-section-title">
                <span class="erd-section-title-left"><i class="fas fa-info-circle" style="color:var(--cc-accent);"></i> Emergency Summary</span>
            </div>
            <p class="erd-summary-text">${esc(p?.emergencySummary || 'Run the Local AI Agent to generate a concise emergency summary and operational response plan.')}</p>
            <div class="erd-metrics-row">
                <div class="erd-metric-tile"><div class="erd-metric-label">Affected Population</div><div class="erd-metric-val">${esc(popText)}</div></div>
                <div class="erd-metric-tile"><div class="erd-metric-label">Medical Cases</div><div class="erd-metric-val">${esc(medText)}</div></div>
                <div class="erd-metric-tile"><div class="erd-metric-label">Rescue Status</div><div class="erd-metric-val">${esc(rescueText)}</div></div>
            </div>
            <details class="erd-collapsible-subtle">
                <summary class="erd-summary">
                    <span><i class="far fa-file-alt"></i> Original Report (${esc(String(d.report.channel || 'web').toUpperCase())})</span>
                    <i class="fas fa-chevron-down erd-chevron"></i>
                </summary>
                <div style="margin-top:8px; padding-top:8px; border-top:1px solid var(--cc-border); font-size:0.85rem; white-space:pre-wrap;">${esc(d.report.raw_message)}</div>
            </details>
        `;
    }

    function renderRequirementsCards(d) {
        const el = document.getElementById('erd-assistance-section');
        if (!el) return;
        const reqs = d.plan?.reportedNeeds?.requirements;
        if (!reqs) {
            el.innerHTML = '<div class="erd-section-title"><span class="erd-section-title-left"><i class="fas fa-hands-helping" style="color:var(--cc-accent);"></i> Reported Requirements</span></div><div class="text-muted" style="font-size:0.84rem;">Generate a response plan to inspect structured requirements.</div>';
            return;
        }
        const fmt = (obj, unit) => {
            if (!obj || !obj.needed) return 'Not reported';
            if (obj.quantity !== null && obj.quantity !== undefined) return `${obj.quantity} ${obj.unit || unit}`;
            return obj.provenance === 'inferred' ? 'Likely needed (qty unknown)' : 'Requested (qty unknown)';
        };
        const cards = [
            { label: 'Volunteers', icon: 'fa-user-shield', needed: reqs.volunteers?.needed, urgent: false, val: fmt(reqs.volunteers, 'volunteers') },
            { label: 'Medical / First Aid', icon: 'fa-first-aid', needed: reqs.medical?.needed, urgent: reqs.medical?.needed, val: fmt(reqs.medical, 'cases') },
            { label: 'Food', icon: 'fa-utensils', needed: reqs.food?.needed, urgent: false, val: fmt(reqs.food, 'packets') },
            { label: 'Water', icon: 'fa-tint', needed: reqs.water?.needed, urgent: false, val: fmt(reqs.water, 'bottles') },
            { label: 'Shelter', icon: 'fa-house-user', needed: reqs.shelter?.needed, urgent: false, val: fmt(reqs.shelter, 'spaces') },
            { label: 'Other Needs', icon: 'fa-box-open', needed: (reqs.other || []).length > 0, urgent: false, val: (reqs.other || []).length ? reqs.other.join(', ') : 'None reported' }
        ];
        el.innerHTML = `
            <div class="erd-section-title">
                <span class="erd-section-title-left"><i class="fas fa-hands-helping" style="color:var(--cc-accent);"></i> Reported Requirements</span>
                <span style="font-size:0.74rem; color:var(--cc-text-muted);">Explicit quantities only — never fabricated</span>
            </div>
            <div class="erd-assistance-grid">
                ${cards.map(c => `
                    <div class="erd-assist-card ${c.urgent ? 'urgent' : (c.needed ? 'needed' : '')}">
                        <div class="erd-assist-head">
                            <span><i class="fas ${c.icon}" style="margin-right:5px;"></i>${esc(c.label)}</span>
                            <span class="status-badge ${c.urgent ? 'badge-critical' : (c.needed ? 'badge-explicit' : 'badge-unknown')}" style="font-size:0.68rem;">${c.needed ? 'Needed' : 'None'}</span>
                        </div>
                        <div class="erd-assist-status">${esc(c.val)}</div>
                    </div>
                `).join('')}
            </div>
        `;
    }

    function renderLocationAndGeoSummary(d) {
        const el = document.getElementById('erd-location-section');
        if (!el) return;
        const r = d.report;
        const geo = d.plan?.geospatialFindings;
        const locRes = geo?.locationResolution || d.session?.structuredReport?.location || {};
        const coords = geo?.resolvedCoordinates || (r.reported_latitude !== null && r.reported_longitude !== null ? { latitude: Number(r.reported_latitude), longitude: Number(r.reported_longitude) } : null);
        const locLabel = d.plan?.locationText || r.reported_location_text || 'Not specified';

        if (!coords) {
            const invalidWarn = locRes.invalidCoordinatesWarning || null;
            const geoFailReason = locRes.geocoding?.reason || null;
            el.innerHTML = `
                <div class="erd-section-title">
                    <span class="erd-section-title-left"><i class="fas fa-map-marker-alt" style="color:var(--cc-accent);"></i> Location &amp; Geospatial Summary</span>
                    <span class="status-badge ${invalidWarn ? 'badge-critical' : 'badge-medium'}">${invalidWarn ? 'Invalid Coordinates Flagged' : 'Admin Confirmation Needed'}</span>
                </div>
                <div style="font-size:0.85rem; margin-bottom:10px;"><strong>Reported Location:</strong> ${esc(locLabel)}</div>
                <div class="callout-banner ${invalidWarn ? 'callout-critical' : 'callout-warning'}" style="margin-bottom:10px;">
                    ${invalidWarn
                        ? esc(invalidWarn)
                        : (geoFailReason
                            ? `${esc(geoFailReason)}. Enter verified coordinates below to run hazard-zone and nearby facility analysis.`
                            : 'Location coordinates could not be reliably resolved. Enter verified coordinates below to run hazard-zone and nearby facility analysis (works online via Atlas or offline via local MySQL cache).')}
                </div>
                <form id="inline-coords-form" class="form-row-2">
                    <div class="form-group" style="grid-column:1 / -1; margin-bottom:6px;"><label for="inline-coord-loc">Location / Place Name (auto-geocodes if Lat/Lon left blank)</label><input type="text" class="form-control" id="inline-coord-loc" value="${esc(locLabel === 'Not specified' ? '' : locLabel)}" placeholder="e.g., Karwar, Uttara Kannada or Kolar, Karnataka"></div>
                    <div class="form-group" style="margin-bottom:0;"><label for="inline-coord-lat">Verified Latitude (optional)</label><input type="number" step="0.000001" class="form-control" id="inline-coord-lat" placeholder="e.g., 14.8136"></div>
                    <div class="form-group" style="margin-bottom:0;"><label for="inline-coord-lon">Verified Longitude (optional)</label><input type="number" step="0.000001" class="form-control" id="inline-coord-lon" placeholder="e.g., 74.1297"></div>
                    <div style="grid-column:1 / -1; margin-top:8px;"><button type="submit" class="btn btn-primary btn-sm" id="btn-save-inline-coords"><i class="fas fa-map-pin"></i> Resolve Location &amp; Refresh Plan</button></div>
                </form>
            `;
            document.getElementById('inline-coords-form')?.addEventListener('submit', async (e) => {
                e.preventDefault();
                const locTxt = document.getElementById('inline-coord-loc')?.value.trim() || '';
                const la = document.getElementById('inline-coord-lat')?.value.trim() || '';
                const lo = document.getElementById('inline-coord-lon')?.value.trim() || '';
                const payload = {};
                if (locTxt) payload.locationText = locTxt;
                if (la !== '' && lo !== '') {
                    payload.latitude = Number(la);
                    payload.longitude = Number(lo);
                    payload.followUpMessage = `Verified coordinates provided: ${la}, ${lo}${locTxt ? ` (${locTxt})` : ''}`;
                } else if (locTxt) {
                    payload.clearCoordinates = true;
                    payload.followUpMessage = `Resolve location and regenerate geospatial/response plan for ${locTxt}`;
                } else {
                    notify('Enter a location name or valid latitude & longitude.', 'error');
                    return;
                }
                await runAgentAnalysis(r.report_id, payload);
            });
            return;
        }

        const verOps = geo?.verifiedOperationalNearby || [];
        const unvExt = geo?.unverifiedExternalAdvisory || [];
        const zones = geo?.intersectingHazardZones || [];
        const srcBadge = geo?.geospatialSource === 'mongodb_atlas'
            ? '<span class="status-badge badge-verified">Atlas Online</span>'
            : '<span class="status-badge badge-explicit">Local Offline Geo Cache</span>';

        const coordSource = locRes.coordinateSource || (r.reported_latitude !== null ? 'form_or_admin_verified' : 'unknown');
        let coordBadge = '<span class="status-badge badge-verified">Coordinates Verified</span>';
        let coordNote = '';
        if (coordSource === 'extracted_from_text') {
            coordBadge = '<span class="status-badge badge-explicit">Extracted from Report Text</span>';
            if (locRes.rawCoordinateMatch) {
                coordNote = `<div class="callout-banner callout-info" style="margin-bottom:10px; font-size:0.8rem;">Coordinates extracted directly from description (<code>${esc(locRes.rawCoordinateMatch)}</code>) and range-validated before MongoDB geospatial analysis.</div>`;
            }
        } else if (coordSource === 'geocoded_named_location' && locRes.requiresAdminConfirmation !== false) {
            coordBadge = '<span class="status-badge badge-medium">Geocoded — Confirm Required</span>';
            coordNote = `
                <div class="callout-banner callout-warning" style="margin-bottom:10px; font-size:0.8rem; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
                    <span>Resolved via OpenStreetMap Nominatim (${esc(locRes.geocoding?.displayName || locLabel)}). Confirm exact incident GPS coordinates before dispatch.</span>
                    <button type="button" class="btn btn-primary btn-sm" id="btn-confirm-geocoded-coords"><i class="fas fa-check"></i> Confirm These Coordinates</button>
                </div>
            `;
        }

        el.innerHTML = `
            <div class="erd-section-title">
                <span class="erd-section-title-left"><i class="fas fa-map-marker-alt" style="color:var(--cc-accent);"></i> Location &amp; Geospatial Summary</span>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">${srcBadge}${coordBadge}</div>
            </div>
            <div style="font-size:0.84rem; margin-bottom:10px; display:flex; justify-content:space-between; flex-wrap:wrap; gap:6px;">
                <span><strong>${esc(locLabel)}</strong></span>
                <span class="mono text-muted">${coords.latitude}, ${coords.longitude}</span>
            </div>
            ${coordNote}
            ${zones.length > 0 ? `<div class="callout-banner callout-warning" style="margin-bottom:10px;">Intersects <strong>${zones.length}</strong> hazard boundary (${esc(zones[0].name)} · ${esc(zones[0].status)}/${esc(zones[0].verificationStatus)}). Overlap does not confirm physical damage.</div>` : ''}
            <div id="ai-incident-geo-map" class="map-frame" style="height:220px; margin-bottom:12px;"></div>
            <div style="font-size:0.82rem; display:grid; grid-template-columns:1fr 1fr; gap:12px;">
                <div>
                    <strong style="color:var(--cc-success);">Verified Operational Nearby (${verOps.length})</strong>
                    ${verOps.length ? verOps.slice(0, 4).map(f => `<div class="erd-facility-row"><span>${esc(f.facilityName)}</span><span class="mono">${(f.distanceMeters / 1000).toFixed(1)} km</span></div>`).join('') : '<div class="text-muted">None within radius.</div>'}
                </div>
                <div>
                    <strong style="color:#B45309;">Unverified OSM Advisory (${unvExt.length})</strong>
                    ${unvExt.length ? unvExt.slice(0, 4).map(f => `<div class="erd-facility-row"><span>${esc(f.facilityName)}</span><span class="mono">${(f.distanceMeters / 1000).toFixed(1)} km</span></div>`).join('') : '<div class="text-muted">None within radius.</div>'}
                </div>
            </div>
            <details style="margin-top:12px; border:1px solid #E2E8F0; border-radius:8px; padding:8px 10px; background:#F8FAFC;">
                <summary style="cursor:pointer; font-size:0.8rem; font-weight:600; color:#334155;">
                    <i class="fas fa-edit" style="color:var(--cc-accent);"></i> Update / Correct Location or Coordinates &amp; Regenerate Plan
                </summary>
                <form id="inline-edit-loc-form" style="margin-top:10px; display:grid; grid-template-columns:1fr 1fr; gap:8px; font-size:0.8rem;">
                    <div style="grid-column:1 / -1;">
                        <label for="edit-loc-text" style="display:block; margin-bottom:2px;">Actual Place / Locality / District (leave Lat/Lon blank to auto-geocode)</label>
                        <input type="text" class="form-control" id="edit-loc-text" value="${esc(locLabel === 'Not specified' ? '' : locLabel)}" placeholder="e.g., Karwar, Uttara Kannada">
                    </div>
                    <div>
                        <label for="edit-loc-lat" style="display:block; margin-bottom:2px;">Latitude (optional)</label>
                        <input type="number" step="0.000001" class="form-control" id="edit-loc-lat" placeholder="Leave blank to geocode">
                    </div>
                    <div>
                        <label for="edit-loc-lon" style="display:block; margin-bottom:2px;">Longitude (optional)</label>
                        <input type="number" step="0.000001" class="form-control" id="edit-loc-lon" placeholder="Leave blank to geocode">
                    </div>
                    <div style="grid-column:1 / -1;">
                        <button type="submit" class="btn btn-primary btn-sm" id="btn-update-loc-refresh"><i class="fas fa-sync-alt"></i> Update Location, Geospatial &amp; Response Plan</button>
                    </div>
                </form>
            </details>
        `;

        document.getElementById('btn-confirm-geocoded-coords')?.addEventListener('click', async () => {
            await runAgentAnalysis(r.report_id, {
                latitude: coords.latitude,
                longitude: coords.longitude,
                followUpMessage: `Administrator confirmed geocoded coordinates: ${coords.latitude}, ${coords.longitude}`
            });
        });

        document.getElementById('inline-edit-loc-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const newLoc = document.getElementById('edit-loc-text')?.value.trim() || '';
            const latVal = document.getElementById('edit-loc-lat')?.value.trim() || '';
            const lonVal = document.getElementById('edit-loc-lon')?.value.trim() || '';
            const payload = {};
            if (newLoc) payload.locationText = newLoc;
            if (latVal !== '' && lonVal !== '') {
                payload.latitude = Number(latVal);
                payload.longitude = Number(lonVal);
                payload.followUpMessage = `Administrator updated incident location to ${newLoc || 'verified coordinates'} (${latVal}, ${lonVal}).`;
            } else if (newLoc) {
                payload.clearCoordinates = true;
                payload.followUpMessage = `Administrator updated incident location to ${newLoc}. Geocode this place and regenerate geospatial and response plan.`;
            } else {
                notify('Enter a corrected place name or valid coordinates.', 'error');
                return;
            }
            await runAgentAnalysis(r.report_id, payload);
        });

        if (typeof L !== 'undefined') {
            if (incidentGeoMap) { incidentGeoMap.remove(); incidentGeoMap = null; }
            incidentGeoMap = L.map('ai-incident-geo-map');
            L.tileLayer(OSM_TILE_URL, { maxZoom: 19, attribution: OSM_ATTRIBUTION }).addTo(incidentGeoMap);
            incidentGeoLayerGroup = L.layerGroup().addTo(incidentGeoMap);
            const bounds = [[coords.latitude, coords.longitude]];
            L.circleMarker([coords.latitude, coords.longitude], { radius: 9, fillColor: '#DC2626', color: '#fff', weight: 2, fillOpacity: 0.95 }).bindPopup('Incident Point').addTo(incidentGeoLayerGroup);
            verOps.slice(0, 8).forEach(f => {
                if (Array.isArray(f.coordinates)) {
                    bounds.push([f.coordinates[1], f.coordinates[0]]);
                    L.circleMarker([f.coordinates[1], f.coordinates[0]], { radius: 6, fillColor: '#16A34A', color: '#fff', weight: 1.5, fillOpacity: 0.9 }).bindPopup(`${esc(f.facilityName)} (Verified)`).addTo(incidentGeoLayerGroup);
                }
            });
            unvExt.slice(0, 10).forEach(f => {
                if (Array.isArray(f.coordinates)) {
                    bounds.push([f.coordinates[1], f.coordinates[0]]);
                    L.circleMarker([f.coordinates[1], f.coordinates[0]], { radius: 6, fillColor: '#EA580C', color: '#fff', weight: 1.5, fillOpacity: 0.9 }).bindPopup(`${esc(f.facilityName)} (Unverified OSM)`).addTo(incidentGeoLayerGroup);
                }
            });
            if (bounds.length > 1) incidentGeoMap.fitBounds(bounds, { padding: [20, 20], maxZoom: 13 });
            else incidentGeoMap.setView([coords.latitude, coords.longitude], 12);
            setTimeout(() => incidentGeoMap && incidentGeoMap.invalidateSize(), 150);
        }
    }

    function renderLocalityVolunteerMatching(d, customMatch = null) {
        const el = document.getElementById('erd-locality-volunteers-section');
        if (!el) return;
        const m = customMatch || d.localityVolunteerMatch;
        const planId = d.plan?.planId || null;

        if (!m) {
            el.innerHTML = `
                <div class="erd-section-title">
                    <span class="erd-section-title-left"><i class="fas fa-user-shield" style="color:var(--cc-accent);"></i> Locality-Aware Volunteer Matching</span>
                </div>
                <div class="text-muted" style="font-size:0.84rem;">No locality volunteer matching data loaded.</div>
            `;
            return;
        }

        const crit = m.matchingCriteria || {};
        const counts = m.counts || {};
        const ex = m.ineligibleSummary || {};
        const buckets = m.buckets || {};
        const resolvedLabel = [crit.resolvedLocality, crit.resolvedTaluk ? `${crit.resolvedTaluk} Taluk` : null, crit.resolvedDistrict].filter(Boolean).join(', ') || crit.locationText || 'Location Unspecified';

        const renderBucketTable = (title, badgeCls, list, openByDefault = true) => {
            const rowsHtml = (list || []).map(v => {
                const locStr = [v.locality, v.district].filter(Boolean).join(', ') || v.area || 'N/A';
                const distStr = v.distanceKm !== null && v.distanceKm !== undefined ? `${v.distanceKm} km` : '—';
                const demoBadge = v.isDemo
                    ? '<span class="status-badge badge-medium" style="font-size:0.64rem; margin-left:4px;">DEMO</span>'
                    : '<span class="status-badge badge-verified" style="font-size:0.64rem; margin-left:4px;">REAL</span>';
                const certCls = v.certificationStatus === 'Verified' ? 'badge-verified' : (v.certificationStatus === 'Pending' ? 'badge-medium' : 'badge-unknown');
                const verifCls = v.verificationStatus === 'Verified' ? 'badge-verified' : 'badge-medium';
                return `
                    <tr>
                        <td style="width:28px;"><input type="checkbox" class="loc-vol-select-cb" value="${v.volunteerId}" ${!planId ? 'disabled' : ''}></td>
                        <td><strong>${esc(v.fullName)}</strong> ${demoBadge}<div class="text-muted" style="font-size:0.7rem;">${esc(v.organization)}</div></td>
                        <td><div>${esc(locStr)}</div><div class="text-muted" style="font-size:0.7rem;">${v.taluk ? `Taluk: ${esc(v.taluk)}` : ''}</div></td>
                        <td class="mono">${esc(distStr)}</td>
                        <td style="font-size:0.74rem;">${esc((v.skills || []).slice(0, 3).join(', ') || 'General')}</td>
                        <td><span class="status-badge ${certCls}" style="font-size:0.66rem;">${esc(v.certificationStatus || 'None')}</span></td>
                        <td style="font-size:0.74rem;"><span class="status-badge badge-verified" style="font-size:0.66rem;">Available</span><div class="text-muted" style="font-size:0.68rem;">${esc(v.availability)}</div></td>
                        <td><span class="status-badge ${verifCls}" style="font-size:0.66rem;">${esc(v.verificationStatus)}</span></td>
                        <td class="mono" style="font-size:0.74rem;">${v.activeAssignments}/${v.maxConcurrentAssignments}</td>
                    </tr>
                `;
            }).join('');

            return `
                <details ${openByDefault ? 'open' : ''} style="margin-bottom:10px; border:1px solid #E2E8F0; border-radius:8px; background:#FFFFFF;">
                    <summary style="padding:10px 12px; cursor:pointer; display:flex; justify-content:space-between; align-items:center; font-size:0.84rem; font-weight:600;">
                        <span>${esc(title)}</span>
                        <span class="status-badge ${badgeCls}">${(list || []).length} eligible</span>
                    </summary>
                    <div style="padding:0 10px 10px 10px; overflow-x:auto;">
                        ${(list || []).length === 0
                            ? '<div class="text-muted" style="font-size:0.8rem; padding:6px 4px;">No eligible volunteers in this geographic tier.</div>'
                            : `<table class="data-table" style="font-size:0.78rem;">
                                <thead>
                                    <tr>
                                        <th></th><th>Volunteer</th><th>Locality &amp; District</th><th>Distance</th><th>Skills</th><th>Cert</th><th>Availability</th><th>Verification</th><th>Load</th>
                                    </tr>
                                </thead>
                                <tbody>${rowsHtml}</tbody>
                            </table>`}
                    </div>
                </details>
            `;
        };

        el.innerHTML = `
            <div class="erd-section-title" style="flex-wrap:wrap; gap:8px;">
                <span class="erd-section-title-left"><i class="fas fa-user-shield" style="color:var(--cc-accent);"></i> Locality-Aware Volunteer Matching (Closest Eligible First)</span>
                <span class="status-badge badge-explicit">${esc(resolvedLabel)}</span>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:10px; font-size:0.78rem;">
                <label style="margin:0;">Nearby Radius:
                    <select id="loc-match-radius" class="search-box" style="width:auto; padding:3px 6px; font-size:0.78rem;">
                        ${[60, 120, 200, 300].map(km => `<option value="${km}" ${Number(crit.nearbyRadiusKm || 120) === km ? 'selected' : ''}>${km} km</option>`).join('')}
                    </select>
                </label>
                <input type="text" id="loc-match-skill" class="search-box" style="width:170px; padding:4px 8px; font-size:0.78rem;" value="${esc((crit.requiredSkills || []).join(', '))}" placeholder="Filter skills (comma-sep)...">
                <label style="margin:0; display:inline-flex; align-items:center; gap:4px;">
                    <input type="checkbox" id="loc-match-verified" ${crit.verifiedOnly ? 'checked' : ''}> Verified Only
                </label>
                <label style="margin:0; display:inline-flex; align-items:center; gap:4px;">
                    <input type="checkbox" id="loc-match-include-demo" ${crit.includeDemo !== false ? 'checked' : ''}> Include Demo Profiles
                </label>
                <button type="button" class="btn btn-outline-secondary btn-sm" id="btn-refresh-loc-match"><i class="fas fa-filter"></i> Re-Match</button>
                ${planId ? '<button type="button" class="btn btn-primary btn-sm" id="btn-add-selected-vols" style="margin-left:auto;"><i class="fas fa-plus-circle"></i> Add Selected to Response Plan</button>' : ''}
            </div>
            <div style="font-size:0.76rem; color:var(--cc-text-muted); margin-bottom:10px;">
                Eligible: <strong>${counts.totalEligible || 0}</strong> (Locality: ${counts.affectedLocality || 0} · Same District: ${counts.sameDistrict || 0} · Nearby Districts: ${counts.nearbyDistricts || 0} · Wider Region: ${counts.widerRegion || 0})
                · Excluded ineligible: <strong>${ex.totalExcluded || 0}</strong> (${ex.unavailable || 0} unavailable, ${ex.inactive || 0} inactive, ${ex.onMission || 0} on mission, ${ex.overAssigned || 0} over-assigned)
            </div>
            ${renderBucketTable('1. Affected Locality / Village', 'badge-verified', buckets.affectedLocality, true)}
            ${renderBucketTable('2. Same District (Other Taluks / Localities)', 'badge-explicit', buckets.sameDistrict, true)}
            ${renderBucketTable(`3. Nearby Districts (≤ ${crit.nearbyRadiusKm || 120} km)`, 'badge-medium', buckets.nearbyDistricts, (buckets.affectedLocality || []).length === 0)}
            ${renderBucketTable('4. Outside Immediate Region (Wider Availability)', 'badge-unknown', buckets.widerRegion, false)}
        `;

        document.getElementById('btn-refresh-loc-match')?.addEventListener('click', async () => {
            const radiusKm = Number(document.getElementById('loc-match-radius')?.value || 120);
            const skillVal = (document.getElementById('loc-match-skill')?.value || '').split(',').map(s => s.trim()).filter(Boolean);
            const verifiedOnly = Boolean(document.getElementById('loc-match-verified')?.checked);
            const includeDemo = Boolean(document.getElementById('loc-match-include-demo')?.checked);
            const r = await apiFetch('/dashboard/agent/volunteers/match', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    reportId: d.report.report_id,
                    nearbyRadiusKm: radiusKm,
                    requiredSkills: skillVal,
                    verifiedOnly,
                    includeDemo
                })
            });
            if (r.ok) {
                const updated = await r.json();
                renderLocalityVolunteerMatching(d, updated);
            }
        });

        document.getElementById('btn-add-selected-vols')?.addEventListener('click', async () => {
            const selectedIds = Array.from(el.querySelectorAll('.loc-vol-select-cb:checked')).map(cb => Number(cb.value));
            if (selectedIds.length === 0) {
                notify('Select at least one eligible volunteer first.', 'error');
                return;
            }
            const r = await apiFetch(`/dashboard/agent/plans/${planId}/actions/volunteers`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ volunteerIds: selectedIds })
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) {
                notify(data.error || 'Could not add selected volunteers', 'error');
                return;
            }
            notify(data.message || `Added ${data.added?.length || 0} volunteer(s) awaiting approval.`);
            await selectReport(d.report.report_id);
        });
    }

    function renderResponsePlanPanel(d) {
        const el = document.getElementById('erd-response-plan-section');
        if (!el) return;
        const p = d.plan;
        if (!p) {
            el.innerHTML = '<div class="erd-section-title"><span class="erd-section-title-left"><i class="fas fa-cubes" style="color:var(--cc-accent);"></i> Resource Availability &amp; Shortage Gaps</span></div><div class="text-muted">No response plan generated yet.</div>';
            return;
        }
        const ra = p.resourceAnalysis || {};
        const inv = ra.inventoryComparison || [];
        const gaps = p.gaps || [];

        el.innerHTML = `
            <div class="erd-section-title">
                <span class="erd-section-title-left"><i class="fas fa-cubes" style="color:var(--cc-accent);"></i> Resource Availability &amp; Identified Gaps</span>
            </div>
            <div style="font-size:0.83rem; margin-bottom:12px;">
                <strong>Personnel Matched:</strong> ${(ra.volunteersMatched || []).length} skill-matched (${ra.totalActiveRegisteredVolunteers || 0} active registered) ·
                <strong>Ready Vehicles:</strong> ${(ra.vehiclesEvaluated || []).filter(v => v.dispatchEligible).length} / ${(ra.vehiclesEvaluated || []).length} ·
                <strong>Available Drivers:</strong> ${(ra.availableDrivers || []).length}
            </div>
            ${inv.length > 0 ? `
                <div class="table-scroll" style="margin-bottom:12px;">
                    <table class="data-table">
                        <thead><tr><th>Supply</th><th>Requested</th><th>Available</th><th>Proposed</th><th>Shortfall</th></tr></thead>
                        <tbody>
                            ${inv.map(i => `
                                <tr>
                                    <td><strong>${esc(i.label)}</strong><br><small class="text-muted">${esc(i.warehouse || 'No active warehouse')}</small></td>
                                    <td class="mono">${i.requestedQty !== null ? `${i.requestedQty} ${esc(i.unit)}` : 'Unspecified'}</td>
                                    <td class="mono">${i.availableQty} ${esc(i.unit)}</td>
                                    <td class="mono"><strong>${i.proposedQty} ${esc(i.unit)}</strong></td>
                                    <td class="mono" style="color:${i.shortfallQty > 0 ? 'var(--cc-critical)' : 'var(--cc-success)'};">${i.shortfallQty !== null ? i.shortfallQty : '—'}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            ` : ''}
            ${gaps.length > 0 ? `
                <div style="font-size:0.82rem;">
                    <strong style="color:var(--cc-critical); display:block; margin-bottom:6px;"><i class="fas fa-exclamation-triangle"></i> Identified Shortages &amp; Gaps (${gaps.length})</strong>
                    <ul class="erd-plan-list">
                        ${gaps.map(g => `<li class="erd-plan-item" style="padding:8px 10px;"><span class="status-badge ${g.severity === 'critical' ? 'badge-critical' : 'badge-high'}">${esc(g.category)}</span><span>${esc(g.message)}</span></li>`).join('')}
                    </ul>
                </div>
            ` : '<div class="callout-banner callout-info" style="margin-bottom:0;">No critical resource or personnel shortages detected.</div>'}
        `;
    }

    function renderPlanApprovalAndExecutionPanel(d) {
        const el = document.getElementById('erd-admin-actions-section');
        if (!el) return;
        const p = d.plan;
        const r = d.report;
        if (!p) {
            el.innerHTML = `
                <div class="erd-section-title"><span class="erd-section-title-left"><i class="fas fa-clipboard-check" style="color:var(--cc-accent);"></i> Proposed Response Plan</span></div>
                <p class="text-muted" style="font-size:0.84rem; margin-bottom:12px;">Run the Local Agentic AI to match real volunteers, vehicles, drivers, and inventory.</p>
                <button type="button" class="btn btn-primary" id="btn-gen-plan-side" style="width:100%;"><i class="fas fa-robot"></i> Generate Response Plan</button>
            `;
            document.getElementById('btn-gen-plan-side')?.addEventListener('click', () => runAgentAnalysis(r.report_id));
            return;
        }

        const actions = p.actions || [];
        const notifs = d.notifications || [];
        const approvedCount = actions.filter(a => a.action_status === 'Approved').length;
        const pendingCount = actions.filter(a => ['Proposed', 'Awaiting_Approval'].includes(a.action_status)).length;
        const hasApprovedToExecute = approvedCount > 0;
        const hasPendingApproval = pendingCount > 0;
        const clarifications = d.session?.clarificationQuestions || [];

        el.innerHTML = `
            <div class="erd-section-title">
                <span class="erd-section-title-left"><i class="fas fa-clipboard-check" style="color:var(--cc-accent);"></i> Response Plan #${p.planId}</span>
                ${planStatusBadge(p.planStatus)}
            </div>

            ${(hasPendingApproval || hasApprovedToExecute) ? `
                <div style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; padding:10px; border:1px solid #E2E8F0; border-radius:8px; background:#F8FAFC;">
                    ${hasPendingApproval ? `
                        <button type="button" class="btn btn-success btn-sm" id="btn-approve-all-top" style="flex:1; min-width:130px;">
                            <i class="fas fa-check-double"></i> Approve All (${pendingCount})
                        </button>
                        <button type="button" class="btn btn-danger btn-sm" id="btn-reject-all-top">
                            <i class="fas fa-times"></i> Reject All
                        </button>
                    ` : ''}
                    ${hasApprovedToExecute ? `
                        <button type="button" class="btn btn-primary btn-sm" id="btn-execute-approved-top" style="width:100%;">
                            <i class="fas fa-play-circle"></i> Execute Approved (${approvedCount})
                        </button>
                    ` : ''}
                </div>
            ` : ''}

            ${clarifications.length > 0 ? `
                <div class="callout-banner callout-warning" style="margin-bottom:12px;">
                    <strong>Agent Clarification Requested:</strong>
                    <div style="margin-top:4px;">${clarifications.map(q => `<div>• ${esc(q)}</div>`).join('')}</div>
                    <form id="agent-followup-form" style="margin-top:8px; display:flex; gap:6px;">
                        <input type="text" class="form-control" id="agent-followup-input" placeholder="Reply with clarification..." required>
                        <button type="submit" class="btn btn-primary btn-sm">Send</button>
                    </form>
                </div>
            ` : ''}

            ${actions.length === 0 ? '<div class="empty-state" style="margin-bottom:12px;">No executable database-matched actions available (see Shortage Gaps).</div>' : `
                <div style="display:flex; flex-direction:column; gap:8px; margin-bottom:12px;">
                    ${actions.map(a => {
                        const isPending = ['Proposed', 'Awaiting_Approval', 'Failed'].includes(a.action_status);
                        const isActiveExec = ['Assigned', 'Acknowledged', 'En_Route', 'Arrived'].includes(a.action_status);
                        return `
                            <div class="field-box">
                                <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:6px; margin-bottom:4px;">
                                    <strong style="font-size:0.82rem;">${esc(a.title)}</strong>
                                    ${planStatusBadge(a.action_status)}
                                </div>
                                ${a.requested_qty !== null || a.available_qty !== null ? `
                                    <div class="mono" style="font-size:0.73rem; color:var(--cc-text-muted); margin-bottom:6px;">
                                        Req: ${a.requested_qty ?? '—'} · Avail: ${a.available_qty ?? '—'} · Prop: ${a.proposed_qty ?? '—'}${a.approved_qty !== null ? ` · Appr: ${a.approved_qty}` : ''}${a.dispatched_qty !== null ? ` · Disp: ${a.dispatched_qty}` : ''}
                                    </div>
                                ` : ''}
                                ${a.status_notes ? `<div style="font-size:0.75rem; color:var(--cc-text-secondary); margin-bottom:6px;">${esc(a.status_notes)}</div>` : ''}
                                ${isPending ? `
                                    <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                                        ${a.action_type === 'resource_allocation' ? `<input type="number" min="1" max="${a.available_qty || 9999}" value="${a.approved_qty || a.proposed_qty || 1}" class="form-control action-qty-input" data-action-id="${a.action_id}" style="width:76px; padding:4px 6px; font-size:0.76rem;">` : ''}
                                        <button type="button" class="btn btn-success btn-sm act-review-btn" data-action-id="${a.action_id}" data-decision="Approved">Approve</button>
                                        <button type="button" class="btn btn-danger btn-sm act-review-btn" data-action-id="${a.action_id}" data-decision="Rejected">Reject</button>
                                    </div>
                                ` : ''}
                                ${isActiveExec ? `
                                    <div style="display:flex; gap:4px; flex-wrap:wrap;">
                                        <button type="button" class="btn btn-secondary btn-sm act-life-btn" data-action-id="${a.action_id}" data-next="Acknowledged">Ack</button>
                                        <button type="button" class="btn btn-secondary btn-sm act-life-btn" data-action-id="${a.action_id}" data-next="En_Route">En Route</button>
                                        <button type="button" class="btn btn-secondary btn-sm act-life-btn" data-action-id="${a.action_id}" data-next="Arrived">Arrived</button>
                                        <button type="button" class="btn btn-success btn-sm act-life-btn" data-action-id="${a.action_id}" data-next="Completed">Complete</button>
                                        <button type="button" class="btn btn-danger btn-sm act-life-btn" data-action-id="${a.action_id}" data-next="Cancelled">Cancel</button>
                                    </div>
                                ` : ''}
                            </div>
                        `;
                    }).join('')}
                </div>
            `}

            ${hasPendingApproval ? `
                <div class="erd-decision-row" style="margin-bottom:8px;">
                    <button type="button" class="btn btn-success btn-sm" id="btn-approve-full-plan"><i class="fas fa-check-double"></i> Approve All (${pendingCount})</button>
                    <button type="button" class="btn btn-danger btn-sm" id="btn-reject-full-plan"><i class="fas fa-times"></i> Reject All</button>
                </div>
            ` : ''}

            ${hasApprovedToExecute ? `
                <button type="button" class="btn btn-primary" id="btn-execute-approved-plan" style="width:100%; margin-bottom:10px;">
                    <i class="fas fa-play-circle"></i> Execute Approved Assignments &amp; Dispatches
                </button>
            ` : ''}

            ${notifs.length > 0 ? `
                <div style="border-top:1px solid var(--cc-border); padding-top:10px; margin-top:8px;">
                    <div style="font-size:0.78rem; font-weight:700; margin-bottom:6px;">Dispatch Notifications (${notifs.length})</div>
                    ${notifs.map(n => `
                        <div style="padding:7px 0; border-bottom:1px solid var(--cc-border); font-size:0.78rem;">
                            <div style="display:flex; justify-content:space-between; gap:6px;">
                                <strong>${esc(n.recipient_name)} (${esc(n.recipient_type)})</strong>
                                <span class="status-badge ${n.delivery_status === 'Acknowledged' ? 'badge-verified' : 'badge-medium'}" style="font-size:0.68rem;">${esc(n.delivery_status.replace(/_/g, ' '))}</span>
                            </div>
                            <div class="text-muted" style="margin:3px 0;">${esc(n.message_text)}</div>
                            ${['Queued_Offline', 'Sent'].includes(n.delivery_status) ? `
                                <div style="display:flex; gap:6px; margin-top:4px;">
                                    <button type="button" class="btn btn-success btn-sm notif-ack-btn" data-notif-id="${n.notification_id}" data-status="Acknowledged">Record Acknowledgement</button>
                                    <button type="button" class="btn btn-danger btn-sm notif-ack-btn" data-notif-id="${n.notification_id}" data-status="Declined">Declined</button>
                                </div>
                            ` : ''}
                        </div>
                    `).join('')}
                </div>
            ` : ''}
        `;

        document.getElementById('agent-followup-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const txt = document.getElementById('agent-followup-input')?.value.trim();
            if (!txt) return;
            await runAgentAnalysis(r.report_id, { followUpMessage: txt });
        });

        el.querySelectorAll('.act-review-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                const actionId = btn.getAttribute('data-action-id');
                const decision = btn.getAttribute('data-decision');
                const qtyEl = el.querySelector(`.action-qty-input[data-action-id="${actionId}"]`);
                const body = { decision };
                if (qtyEl && qtyEl.value) body.approvedQty = Number(qtyEl.value);
                const res = await apiFetch(`/dashboard/agent/actions/${actionId}/review`, {
                    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
                });
                const data = await res.json().catch(() => ({}));
                if (res.ok) { notify(data.message, 'success'); selectReport(r.report_id); loadReports(); loadOverview(); }
                else notify(data.error || 'Action update failed', 'error');
            });
        });

        const approveAllHandler = async () => {
            const res = await apiFetch(`/dashboard/agent/plans/${p.planId}/decision`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'Approved', notes: 'Bulk approved by administrator' })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) { notify(data.message || `Approved all ${pendingCount} action(s) in Plan #${p.planId}`, 'success'); selectReport(r.report_id); loadReports(); loadOverview(); }
            else notify(data.error || 'Approval failed', 'error');
        };
        document.getElementById('btn-approve-all-top')?.addEventListener('click', approveAllHandler);
        document.getElementById('btn-approve-full-plan')?.addEventListener('click', approveAllHandler);

        const rejectAllHandler = async () => {
            const notes = prompt(`Reason for rejecting all actions in Response Plan #${p.planId}:`);
            if (notes === null) return;
            const res = await apiFetch(`/dashboard/agent/plans/${p.planId}/decision`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'Rejected', notes })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) { notify(data.message, 'success'); selectReport(r.report_id); loadReports(); loadOverview(); }
            else notify(data.error || 'Rejection failed', 'error');
        };
        document.getElementById('btn-reject-all-top')?.addEventListener('click', rejectAllHandler);
        document.getElementById('btn-reject-full-plan')?.addEventListener('click', rejectAllHandler);

        const executeApprovedHandler = async (triggerBtn) => {
            if (!confirm(`Execute all ${approvedCount} Approved assignment(s), ACID stock allocation(s), and vehicle dispatch(es) in Plan #${p.planId}?`)) return;
            if (triggerBtn) { triggerBtn.disabled = true; triggerBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Executing ACID Transactions...'; }
            const res = await apiFetch(`/dashboard/agent/plans/${p.planId}/execute`, { method: 'POST' });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                notify(data.message, data.failed?.length ? 'error' : 'success');
                selectReport(r.report_id);
                if (window.ReliefXSync) window.ReliefXSync.refresh('all');
            } else {
                notify(data.error || 'Execution failed', 'error');
                if (triggerBtn) { triggerBtn.disabled = false; triggerBtn.innerHTML = `<i class="fas fa-play-circle"></i> Execute Approved (${approvedCount})`; }
            }
        };
        document.getElementById('btn-execute-approved-top')?.addEventListener('click', (e) => executeApprovedHandler(e.currentTarget));
        document.getElementById('btn-execute-approved-plan')?.addEventListener('click', (e) => executeApprovedHandler(e.currentTarget));

        el.querySelectorAll('.act-life-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                const actionId = btn.getAttribute('data-action-id');
                const status = btn.getAttribute('data-next');
                const res = await apiFetch(`/dashboard/agent/actions/${actionId}/status`, {
                    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status })
                });
                const data = await res.json().catch(() => ({}));
                if (res.ok) { notify(data.message, 'success'); selectReport(r.report_id); if (window.ReliefXSync) window.ReliefXSync.refresh('all'); }
                else notify(data.error || 'Status update failed', 'error');
            });
        });

        el.querySelectorAll('.notif-ack-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                const nid = btn.getAttribute('data-notif-id');
                const deliveryStatus = btn.getAttribute('data-status');
                const res = await apiFetch(`/dashboard/agent/notifications/${nid}/status`, {
                    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deliveryStatus })
                });
                const data = await res.json().catch(() => ({}));
                if (res.ok) { notify(data.message, 'success'); selectReport(r.report_id); loadOverview(); }
                else notify(data.error || 'Notification update failed', 'error');
            });
        });
    }

    function renderTechnicalAuditDrawer(d) {
        const el = document.getElementById('erd-technical-audit-section');
        if (!el) return;
        const s = d.session;
        const tLogs = d.toolLogs || [];
        const aLogs = d.auditLogs || [];
        el.innerHTML = `
            <details class="cc-panel erd-collapsible">
                <summary class="erd-summary">
                    <span><i class="fas fa-sliders-h"></i> Technical Details, Tool Execution &amp; Audit History (${tLogs.length} tool calls · ${aLogs.length} audit events)</span>
                    <i class="fas fa-chevron-down erd-chevron"></i>
                </summary>
                <div style="margin-top:14px; padding-top:14px; border-top:1px solid var(--cc-border);">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                        <span class="mono" style="font-size:0.8rem;">Mode: <strong>${esc(s?.agentMode || 'N/A')}</strong> · Model: <strong>${esc(s?.modelName || 'N/A')}</strong></span>
                        <button type="button" class="btn btn-secondary btn-sm" id="btn-rerun-agent-tech"><i class="fas fa-sync-alt"></i> Re-run Agent Planning</button>
                    </div>
                    ${tLogs.length > 0 ? `
                        <strong style="font-size:0.82rem; display:block; margin-bottom:6px;">Registered Tool Calls</strong>
                        <div class="table-scroll" style="margin-bottom:14px;">
                            <table class="data-table">
                                <thead><tr><th>Tool</th><th>Status</th><th>Latency</th><th>Result Summary</th></tr></thead>
                                <tbody>
                                    ${tLogs.slice(0, 15).map(t => `<tr><td class="mono">${esc(t.tool_name)}</td><td>${esc(t.execution_status)}</td><td class="mono">${t.latency_ms} ms</td><td style="font-size:0.76rem;">${esc(JSON.stringify(t.resultSummary))}</td></tr>`).join('')}
                                </tbody>
                            </table>
                        </div>
                    ` : ''}
                    <strong style="font-size:0.82rem; display:block; margin-bottom:6px;">Audit Trail</strong>
                    ${aLogs.map(a => `<div class="timeline-item"><div style="display:flex; justify-content:space-between;"><strong class="mono">${esc(a.action)}</strong><small class="mono text-muted">${fmtTs(a.created_at)}</small></div><div style="font-size:0.76rem; color:var(--cc-text-muted);">By ${esc(a.actor_name)} · ${esc(JSON.stringify(a.details))}</div></div>`).join('')}
                </div>
            </details>
        `;
        document.getElementById('btn-rerun-agent-tech')?.addEventListener('click', () => runAgentAnalysis(d.report.report_id));
    }

    async function runAgentAnalysis(reportId, extraBody = {}) {
        notify(`Running Local AI Agent on Report #${reportId}...`, 'success');
        const res = await apiFetch(`/dashboard/agent/reports/${reportId}/analyze`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(extraBody)
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
            notify(`Response Plan #${data.planId} updated (${data.agentMode})`, 'success');
            await selectReport(reportId);
            loadReports();
            loadOverview();
        } else {
            notify(data.error || 'Agent analysis failed', 'error');
        }
    }

    // =========================================================================
    // 3. LIVE RESPONSE OPERATIONS, DRIVERS & VOLUNTEER VERIFICATION REGISTRIES
    // =========================================================================
    async function loadLivePlans() {
        const tbody = document.getElementById('live-plans-tbody');
        if (!tbody) return;
        const st = document.getElementById('filter-live-plan-status')?.value || '';
        const url = st ? `/dashboard/agent/plans?status=${encodeURIComponent(st)}` : '/dashboard/agent/plans';
        const res = await apiFetch(url);
        const plans = res.ok ? await res.json() : [];
        if (plans.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center">No AI response plans created yet.</td></tr>';
            return;
        }
        tbody.innerHTML = plans.map(p => `
            <tr>
                <td><strong>Plan #${p.plan_id} — ${esc(p.emergency_title)}</strong><br><small class="text-muted">Report #${p.report_id} · ${fmtTs(p.reported_at)}</small></td>
                <td>${priorityBadge(p.priority)}</td>
                <td>${planStatusBadge(p.plan_status)}</td>
                <td class="mono" style="font-size:0.78rem;">Total: ${p.total_actions} · Appr: ${p.approved_actions} · Active: ${p.active_actions} · Done: ${p.completed_actions}</td>
                <td>${p.linked_request_id ? `<span class="status-badge badge-explicit">Req #${p.linked_request_id}</span>` : '<span class="text-muted">Not linked</span>'}</td>
                <td><button type="button" class="btn btn-primary btn-sm open-plan-report" data-rid="${p.report_id}">Open Plan</button></td>
            </tr>
        `).join('');
        tbody.querySelectorAll('.open-plan-report').forEach(btn => {
            btn.addEventListener('click', () => {
                if (typeof window.navigateCommandTab === 'function') window.navigateCommandTab('ai-intelligence');
                setTimeout(() => selectReport(btn.getAttribute('data-rid')), 100);
            });
        });
    }

    async function loadDrivers() {
        const tbody = document.getElementById('drivers-tbody');
        if (!tbody) return;
        const res = await apiFetch('/dashboard/agent/drivers');
        const list = res.ok ? await res.json() : [];
        if (list.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" class="text-center">No drivers registered yet. Click "Register Driver" above.</td></tr>';
            return;
        }
        tbody.innerHTML = list.map(d => `
            <tr>
                <td class="mono">#${d.driver_id}</td>
                <td><strong>${esc(d.full_name)}</strong><br><small class="text-muted">${esc(d.phone)}</small></td>
                <td class="mono" style="font-size:0.8rem;">${esc(d.license_number)}<br><small class="text-muted">${esc(d.license_type)}</small></td>
                <td>${esc(d.current_location || 'Unassigned')}</td>
                <td><span class="status-badge ${d.availability_status === 'Available' ? 'badge-verified' : 'badge-medium'}">${esc(d.availability_status)}</span></td>
                <td><span class="status-badge ${d.verification_status === 'Verified' ? 'badge-verified' : 'badge-unknown'}">${esc(d.verification_status)}</span></td>
                <td class="actions">
                    <button type="button" class="btn btn-success btn-sm drv-verify-btn" data-id="${d.driver_id}">Verify</button>
                    <button type="button" class="btn btn-danger btn-sm drv-del-btn" data-id="${d.driver_id}">Remove</button>
                </td>
            </tr>
        `).join('');

        tbody.querySelectorAll('.drv-verify-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                const res2 = await apiFetch(`/dashboard/agent/drivers/${btn.getAttribute('data-id')}`, {
                    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ verification_status: 'Verified', availability_status: 'Available' })
                });
                if (res2.ok) { notify('Driver verified & available', 'success'); loadDrivers(); }
            });
        });
        tbody.querySelectorAll('.drv-del-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                if (!confirm('Remove this driver?')) return;
                const res2 = await apiFetch(`/dashboard/agent/drivers/${btn.getAttribute('data-id')}`, { method: 'DELETE' });
                const d2 = await res2.json().catch(() => ({}));
                if (res2.ok) { notify('Driver removed', 'success'); loadDrivers(); }
                else notify(d2.error || 'Could not remove driver', 'error');
            });
        });
    }

    function openAddDriverModal() {
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-form-container');
        const saveBtn = document.getElementById('modal-save');
        title.textContent = 'Register Emergency Driver';
        body.innerHTML = `
            <form id="reg-driver-form">
                <div class="form-group"><label>Full Name *</label><input type="text" class="form-control" id="drv_name" required></div>
                <div class="form-row-2">
                    <div class="form-group"><label>Phone *</label><input type="text" class="form-control" id="drv_phone" required></div>
                    <div class="form-group"><label>License Number *</label><input type="text" class="form-control" id="drv_lic" required></div>
                </div>
                <div class="form-row-2">
                    <div class="form-group"><label>License Type</label><input type="text" class="form-control" id="drv_lic_type" value="Commercial / Emergency"></div>
                    <div class="form-group"><label>Current Location</label><input type="text" class="form-control" id="drv_loc" placeholder="Depot / City"></div>
                </div>
                <div class="form-group"><label>Verification Status</label><select class="form-control" id="drv_verif"><option value="Verified">Verified</option><option value="Unverified">Unverified</option></select></div>
            </form>
        `;
        saveBtn.style.display = 'block';
        saveBtn.textContent = 'Register Driver';
        saveBtn.onclick = async () => {
            const res = await apiFetch('/dashboard/agent/drivers', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    full_name: document.getElementById('drv_name').value,
                    phone: document.getElementById('drv_phone').value,
                    license_number: document.getElementById('drv_lic').value,
                    license_type: document.getElementById('drv_lic_type').value,
                    current_location: document.getElementById('drv_loc').value,
                    verification_status: document.getElementById('drv_verif').value
                })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) { window.closeAdminModal(); notify('Driver registered', 'success'); loadDrivers(); loadOverview(); }
            else notify(data.error || 'Failed to register driver', 'error');
        };
        modal.style.display = 'block';
    }

    async function loadVolunteerRegistry() {
        const tbody = document.getElementById('vol-registry-tbody');
        if (!tbody) return;
        const res = await apiFetch('/dashboard/agent/volunteers-registry');
        const list = res.ok ? await res.json() : [];
        if (list.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" class="text-center">No registered volunteers found.</td></tr>';
            return;
        }
        tbody.innerHTML = list.map(v => `
            <tr>
                <td class="mono">#${v.volunteer_id}</td>
                <td><strong>${esc(v.full_name)}</strong><br><small class="text-muted">${esc(v.phone || v.email || '')}</small></td>
                <td>${esc(v.skills || 'None')}<br><small class="text-muted">${esc(v.specialization || 'General')}</small></td>
                <td>${esc(v.certifications || 'Not recorded')}</td>
                <td>${esc(v.availability)} · ${esc(v.vol_area || 'Unspecified')}<br><small class="text-muted">Status: ${esc(v.status)}</small></td>
                <td><span class="status-badge ${v.verification_status === 'Verified' ? 'badge-verified' : 'badge-medium'}">${esc(v.verification_status || 'Unverified')}</span></td>
                <td><button type="button" class="btn btn-primary btn-sm vol-verify-btn" data-vid="${v.volunteer_id}">Verify / Certify</button></td>
            </tr>
        `).join('');

        tbody.querySelectorAll('.vol-verify-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const vid = btn.getAttribute('data-vid');
                const v = list.find(x => String(x.volunteer_id) === String(vid));
                if (!v) return;
                const modal = document.getElementById('modal');
                document.getElementById('modal-title').textContent = `Verify Volunteer #${v.volunteer_id} — ${v.full_name}`;
                document.getElementById('modal-form-container').innerHTML = `
                    <div class="form-group"><label>Verification Status</label><select class="form-control" id="vr_verif"><option value="Verified" ${v.verification_status === 'Verified' ? 'selected' : ''}>Verified</option><option value="Unverified" ${v.verification_status === 'Unverified' ? 'selected' : ''}>Unverified</option><option value="Suspended" ${v.verification_status === 'Suspended' ? 'selected' : ''}>Suspended</option></select></div>
                    <div class="form-group"><label>Specialization</label><input type="text" class="form-control" id="vr_spec" value="${esc(v.specialization || '')}" placeholder="e.g., Medical Assistance, Water Rescue"></div>
                    <div class="form-group"><label>Certifications</label><input type="text" class="form-control" id="vr_cert" value="${esc(v.certifications || '')}" placeholder="e.g., Red Cross CPR, NDRF Flood Rescue"></div>
                    <div class="form-group"><label>Skills (Comma-separated)</label><input type="text" class="form-control" id="vr_skills" value="${esc(v.skills || '')}"></div>
                    <div class="form-group"><label>Phone</label><input type="text" class="form-control" id="vr_phone" value="${esc(v.phone || '')}"></div>
                `;
                const saveBtn = document.getElementById('modal-save');
                saveBtn.style.display = 'block';
                saveBtn.textContent = 'Save Verification';
                saveBtn.onclick = async () => {
                    const r2 = await apiFetch(`/dashboard/agent/volunteers-registry/${v.volunteer_id}`, {
                        method: 'PUT', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            verification_status: document.getElementById('vr_verif').value,
                            specialization: document.getElementById('vr_spec').value,
                            certifications: document.getElementById('vr_cert').value,
                            skills: document.getElementById('vr_skills').value,
                            phone: document.getElementById('vr_phone').value
                        })
                    });
                    if (r2.ok) { window.closeAdminModal(); notify('Volunteer profile updated', 'success'); loadVolunteerRegistry(); }
                    else notify('Update failed', 'error');
                };
                modal.style.display = 'block';
            });
        });
    }

    function openBulkImportVolunteersModal() {
        const modal = document.getElementById('modal');
        document.getElementById('modal-title').textContent = 'Bulk Import Volunteers (JSON)';
        document.getElementById('modal-form-container').innerHTML = `
            <p class="text-muted" style="font-size:0.82rem; margin-bottom:10px;">Paste a JSON array of real volunteer registrations (required: full_name, email, emg_name, emg_number).</p>
            <textarea class="form-control mono" id="bulk_vol_json" rows="7" placeholder='[{"full_name":"Jane Doe","email":"jane@example.org","phone":"9999900001","skills":["Water Rescue","First Aid & CPR"],"certifications":"NDRF Certified","availability":"Full-time","area":"Hojai, Assam","emg_name":"John Doe","emg_number":"9999900002","verification_status":"Verified"}]'></textarea>
        `;
        const saveBtn = document.getElementById('modal-save');
        saveBtn.style.display = 'block';
        saveBtn.textContent = 'Import Volunteers';
        saveBtn.onclick = async () => {
            try {
                const parsed = JSON.parse(document.getElementById('bulk_vol_json').value);
                const r = await apiFetch('/dashboard/agent/volunteers-registry/bulk-import', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ volunteers: parsed })
                });
                const d = await r.json().catch(() => ({}));
                if (r.ok) { window.closeAdminModal(); notify(d.message, 'success'); loadVolunteerRegistry(); }
                else notify(d.error || 'Import failed', 'error');
            } catch (e) {
                notify('Invalid JSON format', 'error');
            }
        };
        modal.style.display = 'block';
    }

    // =========================================================================
    // 4. HAZARD ZONES, GEO FACILITIES, IMPACT ANALYSIS & AUDIT LOGS
    // =========================================================================
    async function loadHazardZones() {
        const tbody = document.getElementById('hazard-zones-tbody');
        const sub = document.getElementById('hz-map-subtitle');
        if (!tbody) return;
        const ht = document.getElementById('filter-hz-type')?.value || '';
        const vs = document.getElementById('filter-hz-verif')?.value || '';
        let url = '/dashboard/agent/hazard-zones?';
        if (ht) url += `hazardType=${encodeURIComponent(ht)}&`;
        if (vs) url += `verificationStatus=${encodeURIComponent(vs)}&`;
        const res = await apiFetch(url);
        const data = await res.json();
        const zones = data.zones || [];
        if (sub) sub.textContent = `${zones.length} hazard polygon(s) loaded (${data.geospatialSource === 'mongodb_atlas' ? 'MongoDB Atlas Online' : 'Local MySQL Offline Cache'})`;
        tbody.innerHTML = zones.length === 0 ? '<tr><td colspan="6" class="text-center">No hazard zones found.</td></tr>' : zones.map(z => `
            <tr>
                <td><strong class="mono">${esc(z.zoneId)}</strong><br><small class="text-muted">${esc(z.name)}</small></td>
                <td style="text-transform:capitalize;">${esc(z.hazardType)}</td>
                <td>${priorityBadge(z.severity)}</td>
                <td><code class="mono">${esc(z.geometryClassification || z.geometry?.type || 'Polygon')}</code></td>
                <td><span class="status-badge badge-unknown">${esc(z.status)}</span> <span class="status-badge ${z.verificationStatus === 'Verified' ? 'badge-verified' : 'badge-medium'}">${esc(z.verificationStatus)}</span></td>
                <td>${esc(z.source?.provider || 'External')}</td>
            </tr>
        `).join('');

        const mapEl = document.getElementById('hazard-zones-map');
        if (mapEl && typeof L !== 'undefined') {
            if (!hazardMap) {
                hazardMap = L.map('hazard-zones-map');
                L.tileLayer(OSM_TILE_URL, { maxZoom: 19, attribution: OSM_ATTRIBUTION }).addTo(hazardMap);
                hazardLayerGroup = L.layerGroup().addTo(hazardMap);
            }
            hazardLayerGroup.clearLayers();
            const layers = [];
            zones.forEach(z => {
                if (!z.geometry) return;
                try {
                    const l = L.geoJSON(z.geometry, { style: { color: '#EA580C', weight: 1.5, fillOpacity: 0.14 } }).bindPopup(`<strong>${esc(z.name)}</strong> (${esc(z.status)}/${esc(z.verificationStatus)})`).addTo(hazardLayerGroup);
                    layers.push(l);
                } catch (_) {}
            });
            hazardMap.invalidateSize();
            if (layers.length) hazardMap.fitBounds(L.featureGroup(layers).getBounds(), { padding: [20, 20], maxZoom: 9 });
            else hazardMap.setView([22.5, 82], 5);
        }
    }

    async function loadGeoFacilities() {
        const tbody = document.getElementById('geofac-tbody');
        const bar = document.getElementById('geofac-summary-bar');
        if (!tbody) return;
        const s = document.getElementById('search-geofac')?.value.trim() || '';
        const v = document.getElementById('filter-geofac-verif')?.value || '';
        let url = '/dashboard/agent/geo-facilities?';
        if (s) url += `search=${encodeURIComponent(s)}&`;
        if (v) url += `verificationStatus=${encodeURIComponent(v)}&`;
        const res = await apiFetch(url);
        const data = await res.json();
        const sum = data.summary || {};
        if (bar) bar.textContent = `Source: ${data.geospatialSource} · Total: ${sum.total || 0} · Verified Operational: ${sum.verifiedOperational || 0} · Unverified OSM: ${sum.unverifiedExternal || 0}`;
        const list = data.facilities || [];
        tbody.innerHTML = list.length === 0 ? '<tr><td colspan="5" class="text-center">No facilities found.</td></tr>' : list.map(f => {
            const c = f.geometry?.coordinates;
            return `<tr><td><strong>${esc(f.name)}</strong></td><td>${esc(f.sourceType)}</td><td class="mono">${Array.isArray(c) ? `[${c[0]}, ${c[1]}]` : 'N/A'}</td><td><span class="status-badge ${f.isOperational ? 'badge-verified' : 'badge-medium'}">${f.isOperational ? 'Verified Operational' : esc(f.verificationStatus)}</span></td><td>${esc(f.source?.sourceName || f.source?.provider || f.sourceTable)}</td></tr>`;
        }).join('');
    }

    async function loadImpactAnalysis() {
        const cards = document.getElementById('impact-summary-cards');
        const box = document.getElementById('impact-results-container');
        if (!box) return;
        const mode = document.getElementById('impact-mode-select')?.value || 'provisional';
        const ht = document.getElementById('impact-hazard-type')?.value || '';
        box.innerHTML = '<div class="empty-state"><i class="fas fa-spinner fa-spin"></i> Running spatial impact analysis...</div>';
        const res = await apiFetch(`/dashboard/agent/impact-analysis?assessmentMode=${encodeURIComponent(mode)}${ht ? `&hazardType=${encodeURIComponent(ht)}` : ''}`);
        const data = await res.json();
        if (!data.mongoAvailable) {
            if (cards) cards.innerHTML = '';
            box.innerHTML = '<div class="callout-banner callout-warning">MongoDB Atlas is offline; batch impact analysis resumes when Atlas connectivity returns.</div>';
            return;
        }
        const s = data.summary || {};
        const e = s.deduplicatedFacilityExposure || {};
        if (cards) {
            cards.innerHTML = `
                <div class="stat-card accent-sky"><div class="stat-header"><h3>Zones Analyzed</h3></div><div class="stat-value">${s.zonesAnalyzed ?? 0}</div><div class="stat-label">${esc(mode)} mode</div></div>
                <div class="stat-card accent-success"><div class="stat-header"><h3>Verified Operational Exposed</h3></div><div class="stat-value">${e.verifiedOperational ?? 0}</div></div>
                <div class="stat-card accent-high"><div class="stat-header"><h3>Unverified OSM Exposed</h3></div><div class="stat-value">${e.unverifiedExternal ?? 0}</div></div>
                <div class="stat-card accent-medium"><div class="stat-header"><h3>Total Unique Exposed</h3></div><div class="stat-value">${e.totalUniqueGeographicallyExposed ?? 0}</div></div>
            `;
        }
        const reps = data.zoneReports || [];
        box.innerHTML = reps.length === 0 ? '<div class="empty-state">No eligible zones in this mode.</div>' : `
            <div class="table-scroll"><table class="data-table"><thead><tr><th>Hazard Zone</th><th>Exposure</th><th>Verified Op</th><th>Unverified OSM</th></tr></thead><tbody>
                ${reps.map(r => `<tr><td><strong>${esc(r.hazardZone?.name)}</strong><br><small class="mono text-muted">${esc(r.hazardZone?.zoneId)}</small></td><td>${esc(r.exposureClassification)}</td><td class="mono">${r.exposedFacilities?.counts?.verifiedOperational ?? 0}</td><td class="mono">${r.exposedFacilities?.counts?.unverifiedExternal ?? 0}</td></tr>`).join('')}
            </tbody></table></div>
        `;
    }

    async function loadAuditLogs() {
        const tbody = document.getElementById('audit-logs-tbody');
        if (!tbody) return;
        const src = document.getElementById('filter-audit-source')?.value || 'all';
        const q = document.getElementById('search-audit-logs')?.value.trim() || '';
        const res = await apiFetch(`/dashboard/agent/audit-logs?source=${encodeURIComponent(src)}${q ? `&search=${encodeURIComponent(q)}` : ''}`);
        const rows = res.ok ? await res.json() : [];
        tbody.innerHTML = rows.length === 0 ? '<tr><td colspan="7" class="text-center">No audit entries found.</td></tr>' : rows.map(r => `
            <tr><td class="mono">${esc(r.id)}</td><td><span class="status-badge badge-explicit">${esc(r.source)}</span></td><td class="mono">${esc(r.entityRef)}</td><td class="mono">${esc(r.action)}</td><td>${esc(r.actorName)}</td><td style="font-size:0.79rem;">${esc(r.summary)}</td><td class="mono" style="font-size:0.75rem;">${fmtTs(r.createdAt)}</td></tr>
        `).join('');
    }

    function init() {
        const notifBtn = document.getElementById('notif-toggle-btn');
        const notifDrop = document.getElementById('notif-dropdown');
        if (notifBtn && notifDrop) {
            notifBtn.addEventListener('click', e => { e.stopPropagation(); notifDrop.classList.toggle('open'); });
            document.addEventListener('click', e => { if (!notifDrop.contains(e.target) && !notifBtn.contains(e.target)) notifDrop.classList.remove('open'); });
        }

        document.getElementById('ai-report-submit-form')?.addEventListener('submit', e => { e.preventDefault(); handleIntakeSubmit({ runAgent: true }); });
        document.getElementById('btn-submit-only')?.addEventListener('click', () => handleIntakeSubmit({ runAgent: false }));
        document.getElementById('btn-refresh-ai-reports')?.addEventListener('click', () => loadReports());
        document.getElementById('ai-search-reports')?.addEventListener('input', debounce(() => loadReports()));
        document.getElementById('ai-filter-priority')?.addEventListener('change', () => loadReports());
        document.getElementById('ai-filter-status')?.addEventListener('change', () => loadReports());

        document.getElementById('filter-live-plan-status')?.addEventListener('change', loadLivePlans);
        document.getElementById('btn-refresh-live-plans')?.addEventListener('click', loadLivePlans);
        document.getElementById('btn-add-driver')?.addEventListener('click', openAddDriverModal);
        document.getElementById('btn-refresh-drivers')?.addEventListener('click', loadDrivers);
        document.getElementById('btn-refresh-vol-registry')?.addEventListener('click', loadVolunteerRegistry);
        document.getElementById('btn-bulk-import-vols')?.addEventListener('click', openBulkImportVolunteersModal);

        document.getElementById('btn-sync-offline-geo')?.addEventListener('click', async () => {
            notify('Syncing MongoDB Atlas to local MySQL offline geospatial cache...', 'success');
            const r = await apiFetch('/dashboard/agent/geospatial/sync-cache', { method: 'POST' });
            const d = await r.json().catch(() => ({}));
            if (r.ok) { notify(`Synced ${d.zonesSynced} zones & ${d.facilitiesSynced} facilities`, 'success'); loadGeoFacilities(); loadOverview(); }
            else notify(d.error || 'Sync failed', 'error');
        });

        document.getElementById('filter-hz-type')?.addEventListener('change', loadHazardZones);
        document.getElementById('filter-hz-verif')?.addEventListener('change', loadHazardZones);
        document.getElementById('btn-refresh-hz')?.addEventListener('click', loadHazardZones);
        document.getElementById('search-geofac')?.addEventListener('input', debounce(loadGeoFacilities));
        document.getElementById('filter-geofac-verif')?.addEventListener('change', loadGeoFacilities);
        document.getElementById('btn-refresh-geofac')?.addEventListener('click', loadGeoFacilities);
        document.getElementById('btn-run-impact-analysis')?.addEventListener('click', loadImpactAnalysis);
        document.getElementById('impact-mode-select')?.addEventListener('change', loadImpactAnalysis);
        document.getElementById('impact-hazard-type')?.addEventListener('change', loadImpactAnalysis);
        document.getElementById('search-audit-logs')?.addEventListener('input', debounce(loadAuditLogs));
        document.getElementById('filter-audit-source')?.addEventListener('change', loadAuditLogs);
        document.getElementById('btn-refresh-audit-logs')?.addEventListener('click', loadAuditLogs);
        document.getElementById('btn-refresh-system-status')?.addEventListener('click', loadOverview);

        loadOverview();
    }

    document.addEventListener('DOMContentLoaded', init);

    window.ReliefXAgentEOC = {
        loadOverview,
        loadReports,
        selectReport,
        loadLivePlans,
        loadDrivers,
        loadVolunteerRegistry,
        loadHazardZones,
        loadGeoFacilities,
        loadImpactAnalysis,
        loadAuditLogs
    };
})();
