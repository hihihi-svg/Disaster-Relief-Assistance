/**
 * =============================================================================
 * RELIEFX — EXTERNAL DISASTER DATA INGESTION & PROVENANCE SERVICE
 * Supported Sources:
 *   1. Humanitarian Data Exchange (HDX) CKAN Public API (live, no key required)
 *   2. ReliefWeb API v2 (requires pre-approved RELIEFWEB_APPNAME in .env)
 *   3. data.gov.in Open Government Data Platform (requires DATA_GOV_IN_API_KEY in .env)
 *   4. Documented Manual CSV / JSON Import (for ISRO/NRSC NDEM/Bhuvan, ReliefWeb, data.gov.in, HDX exports)
 *
 * Strict Integrity Guarantees:
 *   - Never invents coordinates, affected populations, stock levels, or casualties
 *   - Never scrapes restricted portals (e.g. NDEM) or bypasses auth
 *   - Never overwrites administrator-verified fields during re-sync
 *   - Historical events are explicitly classified and never auto-activated
 * =============================================================================
 */

const crypto = require('crypto');

const GENERIC_BLOCKED_APPNAMES = new Set(['test', 'app', 'script', 'website', 'reliefx', 'demo', 'dev', 'local']);
const apiResponseCache = new Map(); // key -> { ts, data }
const lastSourceCallAt = new Map(); // source -> timestamp
const CACHE_TTL_MS = 5 * 60 * 1000;
const MIN_COOLDOWN_MS = 5 * 1000;

function sanitizeText(value, maxLen = 255) {
    if (value === null || value === undefined) return null;
    const str = String(value).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    if (!str) return null;
    return str.length > maxLen ? str.slice(0, maxLen) : str;
}

function parseCoordinate(value, min, max) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num) || num < min || num > max) return null;
    return Number(num.toFixed(6));
}

function parseIsoDate(raw) {
    if (!raw) return null;
    const str = String(raw).trim();
    // Handle HDX date ranges like "[2024-07-01T00:00:00 TO 2024-08-15T23:59:59]"
    const rangeMatch = str.match(/(\d{4}-\d{2}-\d{2})/);
    if (rangeMatch) {
        const d = new Date(rangeMatch[1] + 'T00:00:00Z');
        if (!isNaN(d.getTime())) return rangeMatch[1];
    }
    const d = new Date(str);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
}

function inferDisasterType(title, summary, explicitType) {
    if (explicitType && sanitizeText(explicitType, 80)) {
        return sanitizeText(explicitType, 80);
    }
    const text = `${title || ''} ${summary || ''}`.toLowerCase();
    if (text.includes('cyclone') || text.includes('typhoon') || text.includes('hurricane')) return 'Cyclone';
    if (text.includes('flood') || text.includes('inundation') || text.includes('monsoon')) return 'Flood';
    if (text.includes('earthquake') || text.includes('seismic')) return 'Earthquake';
    if (text.includes('landslide') || text.includes('mudslide')) return 'Landslide';
    if (text.includes('drought')) return 'Drought';
    if (text.includes('heatwave') || text.includes('heat wave')) return 'Heatwave';
    if (text.includes('wildfire') || text.includes('forest fire') || text.includes('fire')) return 'Fire';
    if (text.includes('storm') || text.includes('thunderstorm')) return 'Storm';
    return 'General Disaster';
}

function classifyEvent(eventDateIso, isHistoricalFlag) {
    if (isHistoricalFlag === true || String(isHistoricalFlag).toLowerCase() === 'true') {
        return {
            event_classification: 'Historical',
            verification_status: 'Marked Historical'
        };
    }
    if (eventDateIso) {
        const eventMs = Date.parse(eventDateIso + 'T00:00:00Z');
        const ageDays = (Date.now() - eventMs) / (1000 * 60 * 60 * 24);
        if (!isNaN(ageDays) && ageDays > 90) {
            return {
                event_classification: 'Historical',
                verification_status: 'Marked Historical'
            };
        }
        if (!isNaN(ageDays) && ageDays >= -7) {
            return {
                event_classification: 'Current Reported',
                verification_status: 'Pending Review'
            };
        }
    }
    return {
        event_classification: 'Unverified External',
        verification_status: 'Pending Review'
    };
}

function computeDedupKey(sourceName, externalId, title, eventDateIso) {
    const base = externalId
        ? `${String(sourceName).toLowerCase().trim()}|ext|${String(externalId).toLowerCase().trim()}`
        : `${String(sourceName).toLowerCase().trim()}|title|${String(title || '').toLowerCase().trim()}|${eventDateIso || ''}`;
    return crypto.createHash('sha256').update(base).digest('hex');
}

function normalizeDisasterRecord(raw, defaults = {}) {
    const title = sanitizeText(raw.title || raw.name || raw.event_name || raw.disaster_name, 255);
    if (!title) {
        throw new Error('Disaster record is missing a required title/name');
    }

    const source_name = sanitizeText(raw.source_name || defaults.source_name || 'Manual Import', 120);
    const source_url = sanitizeText(raw.source_url || raw.url || defaults.source_url, 500);
    const source_license = sanitizeText(raw.source_license || raw.license || defaults.source_license, 160);
    const external_id = sanitizeText(raw.external_id || raw.id || raw.glide, 160);
    const event_date = parseIsoDate(raw.event_date || raw.date || raw.dataset_date || raw.created);
    const summary = sanitizeText(raw.summary || raw.notes || raw.description, 2000);
    const disaster_type = inferDisasterType(title, summary, raw.disaster_type || raw.type);
    const country = sanitizeText(raw.country || defaults.country || 'India', 80);
    const state_region = sanitizeText(raw.state_region || raw.state || raw.region, 120);
    const district = sanitizeText(raw.district, 120);
    const location_text = sanitizeText(
        raw.location_text || raw.location || [district, state_region, country].filter(Boolean).join(', '),
        255
    );
    const latitude = parseCoordinate(raw.latitude ?? raw.lat, -90, 90);
    const longitude = parseCoordinate(raw.longitude ?? raw.lon ?? raw.lng, -180, 180);

    const { event_classification, verification_status } = classifyEvent(event_date, raw.is_historical);
    const dedup_key = computeDedupKey(source_name, external_id, title, event_date);

    return {
        source_name,
        source_url,
        source_license,
        external_id,
        dedup_key,
        title,
        disaster_type,
        country,
        state_region,
        district,
        location_text,
        latitude,
        longitude,
        event_date,
        event_classification,
        verification_status,
        summary
    };
}

/**
 * RFC-4180 compatible CSV parser (handles quoted commas & escaped quotes).
 */
function parseCsvText(csvText) {
    if (!csvText || typeof csvText !== 'string') return [];
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < csvText.length; i++) {
        const ch = csvText[i];
        const next = csvText[i + 1];
        if (inQuotes) {
            if (ch === '"' && next === '"') {
                field += '"';
                i++;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                field += ch;
            }
        } else {
            if (ch === '"') {
                inQuotes = true;
            } else if (ch === ',') {
                row.push(field.trim());
                field = '';
            } else if (ch === '\r' && next === '\n') {
                row.push(field.trim());
                if (row.some(v => v !== '')) rows.push(row);
                row = [];
                field = '';
                i++;
            } else if (ch === '\n' || ch === '\r') {
                row.push(field.trim());
                if (row.some(v => v !== '')) rows.push(row);
                row = [];
                field = '';
            } else {
                field += ch;
            }
        }
    }
    if (field.length > 0 || row.length > 0) {
        row.push(field.trim());
        if (row.some(v => v !== '')) rows.push(row);
    }
    if (rows.length < 2) return [];

    const headers = rows[0].map(h => h.toLowerCase().replace(/\s+/g, '_'));
    return rows.slice(1).map(vals => {
        const obj = {};
        headers.forEach((h, idx) => {
            obj[h] = vals[idx] !== undefined ? vals[idx] : '';
        });
        return obj;
    });
}

async function fetchHdxIndiaDisasters(options = {}, fetchImpl = global.fetch) {
    const query = sanitizeText(options.query || 'India flood cyclone disaster', 120);
    const limit = Math.min(Math.max(parseInt(options.limit, 10) || 10, 1), 30);
    const cacheKey = `hdx|${query}|${limit}`;

    if (!options.bypassCache && apiResponseCache.has(cacheKey)) {
        const cached = apiResponseCache.get(cacheKey);
        if (Date.now() - cached.ts < CACHE_TTL_MS) {
            return { records: cached.data, fromCache: true };
        }
    }

    const lastCall = lastSourceCallAt.get('hdx') || 0;
    if (!options.skipCooldown && Date.now() - lastCall < MIN_COOLDOWN_MS && apiResponseCache.has(cacheKey)) {
        return { records: apiResponseCache.get(cacheKey).data, fromCache: true };
    }
    lastSourceCallAt.set('hdx', Date.now());

    const url = `https://data.humdata.org/api/3/action/package_search?q=${encodeURIComponent(query)}&fq=groups:ind&rows=${limit}`;
    const response = await fetchImpl(url, {
        headers: {
            'Accept': 'application/json',
            'User-Agent': 'ReliefX-Disaster-Management-Academic-Prototype/1.0'
        },
        signal: AbortSignal.timeout(12000)
    });

    if (!response.ok) {
        throw new Error(`HDX CKAN API returned HTTP ${response.status}`);
    }

    const payload = await response.json();
    if (!payload || !payload.success || !payload.result || !Array.isArray(payload.result.results)) {
        throw new Error('HDX CKAN API returned an unexpected payload structure');
    }

    const records = payload.result.results.map(pkg => ({
        external_id: pkg.id,
        title: pkg.title,
        summary: pkg.notes,
        event_date: pkg.dataset_date || pkg.metadata_modified || pkg.metadata_created,
        source_name: `HDX (${pkg.organization?.title || 'Humanitarian Data Exchange'})`,
        source_url: `https://data.humdata.org/dataset/${pkg.name}`,
        source_license: pkg.license_title || pkg.license_id || 'See HDX dataset terms',
        country: 'India',
        location_text: 'India (HDX Dataset)'
    }));

    apiResponseCache.set(cacheKey, { ts: Date.now(), data: records });
    return { records, fromCache: false };
}

async function fetchReliefWebDisasters(options = {}, fetchImpl = global.fetch) {
    const appname = (process.env.RELIEFWEB_APPNAME || '').trim();
    if (!appname || GENERIC_BLOCKED_APPNAMES.has(appname.toLowerCase())) {
        throw new Error(
            'ReliefWeb API v2 requires an officially approved RELIEFWEB_APPNAME in .env. ' +
            'Configure RELIEFWEB_APPNAME or use Manual CSV/JSON Import for a legally downloaded ReliefWeb export.'
        );
    }
    const limit = Math.min(Math.max(parseInt(options.limit, 10) || 10, 1), 30);
    const url = `https://api.reliefweb.int/v2/disasters?appname=${encodeURIComponent(appname)}&filter[field]=country.iso3&filter[value]=IND&limit=${limit}&preset=latest&fields[include][]=name&fields[include][]=date&fields[include][]=type&fields[include][]=glide&fields[include][]=url&fields[include][]=status&fields[include][]=description`;

    const response = await fetchImpl(url, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) {
        throw new Error(`ReliefWeb API v2 returned HTTP ${response.status}`);
    }
    const payload = await response.json();
    const items = Array.isArray(payload.data) ? payload.data : [];
    const records = items.map(item => ({
        external_id: item.fields?.glide || String(item.id),
        title: item.fields?.name || `ReliefWeb Event #${item.id}`,
        disaster_type: item.fields?.type?.[0]?.name || null,
        event_date: item.fields?.date?.event || item.fields?.date?.created,
        source_name: 'ReliefWeb API v2 (OCHA)',
        source_url: item.fields?.url || `https://reliefweb.int/node/${item.id}`,
        source_license: 'ReliefWeb / UN OCHA Attribution',
        country: 'India',
        summary: item.fields?.description || null,
        is_historical: item.fields?.status === 'past'
    }));
    return { records, fromCache: false };
}

async function fetchDataGovInDisasters(options = {}, fetchImpl = global.fetch) {
    const apiKey = (process.env.DATA_GOV_IN_API_KEY || '').trim();
    const resourceId = sanitizeText(options.resource_id || process.env.DATA_GOV_IN_RESOURCE_ID, 120);
    if (!apiKey || !resourceId) {
        throw new Error(
            'data.gov.in API requires DATA_GOV_IN_API_KEY in .env and a dataset resource_id. ' +
            'Use Manual CSV/JSON Import for legally downloaded GODL-India datasets if no API key is configured.'
        );
    }
    const limit = Math.min(Math.max(parseInt(options.limit, 10) || 15, 1), 50);
    const url = `https://api.data.gov.in/resource/${encodeURIComponent(resourceId)}?api-key=${encodeURIComponent(apiKey)}&format=json&limit=${limit}`;
    const response = await fetchImpl(url, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) {
        throw new Error(`data.gov.in API returned HTTP ${response.status}`);
    }
    const payload = await response.json();
    const rows = Array.isArray(payload.records) ? payload.records : [];
    const records = rows.map((row, idx) => ({
        external_id: row.id || row._id || `${resourceId}-${idx + 1}`,
        title: row.title || row.event_name || row.disaster_type || `data.gov.in Record #${idx + 1}`,
        disaster_type: row.disaster_type || row.hazard || row.type,
        state_region: row.state || row.state_ut || row.state_name,
        district: row.district || row.district_name,
        event_date: row.date || row.event_date || row.year,
        source_name: 'data.gov.in (OGD India)',
        source_url: `https://data.gov.in/resource/${resourceId}`,
        source_license: 'GODL-India (Government Open Data License - India)',
        country: 'India',
        summary: row.description || row.remarks || JSON.stringify(row).slice(0, 400)
    }));
    return { records, fromCache: false };
}

/**
 * Persists normalized disaster records with duplicate skipping (never overwrites admin verification)
 * and records provenance/metrics in data_import_runs.
 */
async function persistDisasterImport(db, {
    sourceName,
    importMode,
    rawRecords,
    defaults = {},
    triggeredBy = null,
    externalError = null
}) {
    const [runRes] = await db.query(
        'INSERT INTO data_import_runs (source_name, import_mode, status, records_fetched, triggered_by) VALUES (?, ?, ?, ?, ?)',
        [sanitizeText(sourceName, 120) || 'External Source', importMode, 'Running', Array.isArray(rawRecords) ? rawRecords.length : 0, triggeredBy]
    );
    const runId = runRes.insertId;

    if (externalError) {
        await db.query(
            'UPDATE data_import_runs SET status = ?, error_message = ?, completed_at = NOW() WHERE run_id = ?',
            ['Failed', sanitizeText(externalError, 1000), runId]
        );
        return {
            run_id: runId,
            status: 'Failed',
            records_fetched: 0,
            records_inserted: 0,
            records_duplicate: 0,
            records_failed: 0,
            error: externalError,
            inserted_ids: []
        };
    }

    let inserted = 0;
    let duplicate = 0;
    let failed = 0;
    const errors = [];
    const insertedIds = [];

    for (const raw of rawRecords) {
        try {
            const norm = normalizeDisasterRecord(raw, defaults);
            const [existing] = await db.query(
                'SELECT event_id FROM disaster_events WHERE dedup_key = ?',
                [norm.dedup_key]
            );
            if (existing.length > 0) {
                duplicate++;
                continue;
            }

            const [ins] = await db.query(
                `INSERT INTO disaster_events (
                    import_run_id, source_name, source_url, source_license, external_id, dedup_key,
                    title, disaster_type, country, state_region, district, location_text,
                    latitude, longitude, event_date, event_classification, verification_status, summary
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    runId, norm.source_name, norm.source_url, norm.source_license, norm.external_id, norm.dedup_key,
                    norm.title, norm.disaster_type, norm.country, norm.state_region, norm.district, norm.location_text,
                    norm.latitude, norm.longitude, norm.event_date, norm.event_classification, norm.verification_status, norm.summary
                ]
            );
            inserted++;
            insertedIds.push(ins.insertId);
        } catch (recErr) {
            if (recErr && recErr.code === 'ER_DUP_ENTRY') {
                duplicate++;
            } else {
                failed++;
                errors.push(recErr.message);
            }
        }
    }

    const finalStatus = failed > 0 && inserted === 0 && duplicate === 0
        ? 'Failed'
        : (failed > 0 ? 'Partial' : 'Success');

    await db.query(
        `UPDATE data_import_runs
         SET status = ?, records_fetched = ?, records_inserted = ?, records_duplicate = ?, records_failed = ?,
             error_message = ?, completed_at = NOW()
         WHERE run_id = ?`,
        [finalStatus, rawRecords.length, inserted, duplicate, failed, errors.length > 0 ? errors.slice(0, 5).join('; ') : null, runId]
    );

    return {
        run_id: runId,
        status: finalStatus,
        records_fetched: rawRecords.length,
        records_inserted: inserted,
        records_duplicate: duplicate,
        records_failed: failed,
        inserted_ids: insertedIds,
        errors: errors.slice(0, 5)
    };
}

async function runApiIngestion(db, { source, query, limit, resource_id, bypassCache, triggeredBy }, fetchImpl = global.fetch) {
    const src = String(source || 'hdx').toLowerCase().trim();
    const labelMap = {
        hdx: 'HDX CKAN API (India)',
        reliefweb: 'ReliefWeb API v2 (OCHA)',
        datagovin: 'data.gov.in (OGD India)',
        ndem: 'ISRO/NRSC NDEM'
    };

    if (src === 'ndem') {
        const msg = 'ISRO/NRSC NDEM is an access-controlled government portal and is not scraped. Please use Manual CSV/JSON Import for legally downloaded NRSC/Bhuvan datasets.';
        return persistDisasterImport(db, {
            sourceName: labelMap.ndem,
            importMode: 'API',
            rawRecords: [],
            triggeredBy,
            externalError: msg
        });
    }

    try {
        let fetched;
        if (src === 'hdx') {
            fetched = await fetchHdxIndiaDisasters({ query, limit, bypassCache }, fetchImpl);
        } else if (src === 'reliefweb') {
            fetched = await fetchReliefWebDisasters({ limit }, fetchImpl);
        } else if (src === 'datagovin') {
            fetched = await fetchDataGovInDisasters({ resource_id, limit }, fetchImpl);
        } else {
            throw new Error(`Unsupported API source '${src}'. Supported API sources: hdx, reliefweb, datagovin.`);
        }

        const result = await persistDisasterImport(db, {
            sourceName: labelMap[src] || src,
            importMode: 'API',
            rawRecords: fetched.records,
            triggeredBy
        });
        result.from_cache = Boolean(fetched.fromCache);
        return result;
    } catch (err) {
        return persistDisasterImport(db, {
            sourceName: labelMap[src] || src,
            importMode: 'API',
            rawRecords: [],
            triggeredBy,
            externalError: err.message
        });
    }
}

async function runManualImport(db, { format, content, source_name, source_url, source_license, triggeredBy }) {
    const fmt = String(format || 'json').toLowerCase().trim();
    const importMode = fmt === 'csv' ? 'Manual CSV' : 'Manual JSON';
    const defaults = {
        source_name: sanitizeText(source_name, 120) || 'Manual Dataset Import',
        source_url: sanitizeText(source_url, 500),
        source_license: sanitizeText(source_license, 160) || 'User-provided dataset license'
    };

    let rawRecords = [];
    try {
        if (fmt === 'csv') {
            rawRecords = parseCsvText(typeof content === 'string' ? content : '');
        } else if (fmt === 'json') {
            const parsed = typeof content === 'string' ? JSON.parse(content) : content;
            rawRecords = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.records) ? parsed.records : [parsed]);
        } else {
            throw new Error('Unsupported format. Use csv or json.');
        }

        if (!Array.isArray(rawRecords) || rawRecords.length === 0) {
            throw new Error('No records found in uploaded payload');
        }
    } catch (parseErr) {
        return persistDisasterImport(db, {
            sourceName: defaults.source_name,
            importMode,
            rawRecords: [],
            defaults,
            triggeredBy,
            externalError: `Parse error: ${parseErr.message}`
        });
    }

    return persistDisasterImport(db, {
        sourceName: defaults.source_name,
        importMode,
        rawRecords,
        defaults,
        triggeredBy
    });
}

function clearIngestionCaches() {
    apiResponseCache.clear();
    lastSourceCallAt.clear();
}

module.exports = {
    sanitizeText,
    parseCoordinate,
    parseIsoDate,
    classifyEvent,
    computeDedupKey,
    normalizeDisasterRecord,
    parseCsvText,
    fetchHdxIndiaDisasters,
    fetchReliefWebDisasters,
    fetchDataGovInDisasters,
    persistDisasterImport,
    runApiIngestion,
    runManualImport,
    clearIngestionCaches
};
