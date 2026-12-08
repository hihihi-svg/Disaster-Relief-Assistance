/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 4A: REAL-WORLD HAZARD DATA ACQUISITION & INGESTION
 *
 * Primary Verified Source:
 *   GDACS (Global Disaster Alert and Coordination System) REST API v1
 *   - Search endpoint: GET /api/Events/geteventlist/search
 *   - Geometry endpoint: GET /api/Polygons/getgeometry
 *   - Swagger spec: https://www.gdacs.org/gdacsapi/swagger/v1/swagger.json
 *
 * Secondary Source Investigation (ISRO / NRSC Bhuvan & NDEM):
 *   - Investigated https://www.nrsc.gov.in/nrscnew/Apps_DMS.php,
 *     https://bhuvan-app1.nrsc.gov.in/nfvas/, and https://ndem.nrsc.gov.in/.
 *   - Operational flood inundation and cyclone vector boundaries require
 *     institutional authorization / login; no unauthenticated public GeoJSON
 *     vector download API is available. ReliefX does NOT scrape map tiles or
 *     bypass access controls.
 *
 * Data Integrity & Verification Safeguards:
 *   - All imported records default to `verificationStatus: "Unverified"` and
 *     `status: "Draft"` (never automatically activated).
 *   - Strictly distinguishes `observed_extent`, `forecast_extent`,
 *     `hazard_risk_zone`, and `point_observation` (points are never converted
 *     into fabricated polygons; forecast cones are never labeled observed).
 *   - Preserves verbatim upstream alert level, event start/end timestamps,
 *     retrieval timestamp, attribution, URLs, and audit properties.
 *   - Never overwrites an existing Verified hazard zone with an Unverified record.
 * =============================================================================
 */

const hazardZoneService = require('./hazardZoneService');

const DEFAULT_GDACS_API_BASE_URL = 'https://www.gdacs.org/gdacsapi/api';
const DEFAULT_TIMEOUT_MS = 18000;
const DEFAULT_COUNTRY_FILTER = 'India';
const DEFAULT_EVENT_TYPES = 'FL;TC;EQ';
const DEFAULT_ALERT_LEVELS = 'Green;Orange;Red';
const DEFAULT_LOOKBACK_DAYS = 365;
const DEFAULT_PAGE_SIZE = 30;
const DEFAULT_MAX_PAGES = 2;
const DEFAULT_REQUEST_DELAY_MS = 700;

const GDACS_ATTRIBUTION = 'Global Disaster Alert and Coordination System (GDACS) — UN OCHA & European Commission JRC';
const GDACS_LICENSE = 'GDACS Public Data (attribution required; non-operational rapid alert products)';

const GDACS_EVENT_TYPE_MAP = Object.freeze({
    FL: 'flood',
    TC: 'cyclone',
    EQ: 'earthquake',
    VO: 'volcano',
    DR: 'drought',
    WF: 'wildfire'
});

const GDACS_ALERT_TO_SEVERITY = Object.freeze({
    green: 'LOW',
    orange: 'HIGH',
    red: 'CRITICAL'
});

/**
 * Documented result of ISRO / NRSC Bhuvan & NDEM source investigation.
 */
const BHUVAN_SOURCE_ASSESSMENT = Object.freeze({
    provider: 'ISRO / NRSC Bhuvan & NDEM',
    references: [
        'https://www.nrsc.gov.in/nrscnew/Apps_DMS.php',
        'https://bhuvan-app1.nrsc.gov.in/nfvas/',
        'https://ndem.nrsc.gov.in/'
    ],
    integrated: false,
    reason: 'Bhuvan NFVAS requires authenticated user login and NDEM operational vector layers are restricted to authorized government agencies (MHA/NDRF/SDRF). No unauthenticated public GeoJSON/WFS disaster polygon download API is available; ReliefX does not scrape rendered map tiles or bypass authorization.'
});

function getGdacsConfig(overrides = {}) {
    const baseUrl = String(overrides.baseUrl || process.env.GDACS_API_BASE_URL || DEFAULT_GDACS_API_BASE_URL).replace(/\/+$/, '');
    const timeoutMs = Math.min(Math.max(parseInt(overrides.timeoutMs || process.env.GDACS_API_TIMEOUT_MS, 10) || DEFAULT_TIMEOUT_MS, 2000), 60000);
    const country = String(overrides.country !== undefined ? overrides.country : (process.env.GDACS_COUNTRY_FILTER || DEFAULT_COUNTRY_FILTER)).trim();
    const eventTypes = String(overrides.eventTypes || process.env.GDACS_EVENT_TYPES || DEFAULT_EVENT_TYPES).trim();
    const alertLevels = String(overrides.alertLevels || process.env.GDACS_ALERT_LEVELS || DEFAULT_ALERT_LEVELS).trim();
    const lookbackDays = Math.min(Math.max(parseInt(overrides.lookbackDays || process.env.GDACS_LOOKBACK_DAYS, 10) || DEFAULT_LOOKBACK_DAYS, 1), 1825);
    const pageSize = Math.min(Math.max(parseInt(overrides.pageSize || process.env.GDACS_PAGE_SIZE, 10) || DEFAULT_PAGE_SIZE, 1), 100);
    const maxPages = Math.min(Math.max(parseInt(overrides.maxPages || process.env.GDACS_MAX_PAGES, 10) || DEFAULT_MAX_PAGES, 1), 10);

    const now = overrides.now instanceof Date ? overrides.now : new Date();
    const toDate = overrides.toDate || now.toISOString().slice(0, 10);
    const fromDt = new Date(now.getTime() - lookbackDays * 24 * 60 * 60 * 1000);
    const fromDate = overrides.fromDate || fromDt.toISOString().slice(0, 10);

    return {
        baseUrl,
        timeoutMs,
        country,
        eventTypes,
        alertLevels,
        lookbackDays,
        pageSize,
        maxPages,
        fromDate,
        toDate
    };
}

/**
 * Parses GDACS timestamps (which omit trailing 'Z' when UTC) into valid Date objects.
 */
function parseGdacsTimestamp(value) {
    if (!value || typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)
        ? `${trimmed}Z`
        : trimmed;
    const d = new Date(normalized);
    return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Maps official GDACS alertlevel ('Green'|'Orange'|'Red') to ReliefX severity.
 * Returns null if alert level is absent or unrecognized (never arbitrarily inferred).
 */
function mapGdacsAlertToSeverity(alertLevel) {
    if (!alertLevel || typeof alertLevel !== 'string') return null;
    return GDACS_ALERT_TO_SEVERITY[alertLevel.trim().toLowerCase()] || null;
}

/**
 * Determines whether a GDACS event feature is genuinely relevant to India.
 * Guards against GDACS's substring match returning mid-ocean ridge earthquakes
 * (e.g., "Mid-Indian Ridge", "Southeast Indian Ridge", "South Indian Ocean").
 */
function isIndiaRelevantEvent(feature) {
    const props = (feature && feature.properties) || {};
    const iso3 = String(props.iso3 || '').trim().toUpperCase();
    if (iso3 === 'IND') return true;

    if (Array.isArray(props.affectedcountries)) {
        const hit = props.affectedcountries.some(c => {
            if (!c || typeof c !== 'object') return false;
            const cIso = String(c.iso3 || '').trim().toUpperCase();
            const cName = String(c.countryname || '').trim();
            return cIso === 'IND' || /^india$/i.test(cName);
        });
        if (hit) return true;
    }

    const country = String(props.country || '').trim();
    if (!country) return false;
    if (/indian\s+(ocean|ridge|antarctic)/i.test(country)) return false;
    return /\bindia\b/i.test(country);
}

/**
 * Classifies an individual GeoJSON feature returned by GDACS `/api/Polygons/getgeometry`.
 *
 * Explicitly separates:
 *   - `observed_extent`   : Reported/observed flood affected area (`Poly_Affected`)
 *   - `forecast_extent`   : Cyclone uncertainty cone (`Poly_Cones`) & time-stepped forecast slices
 *   - `hazard_risk_zone`  : Wind speed buffers (`60/90/120 km/h`), global basin area, EQ shaking zones
 *   - `point_observation` : Centroids (`Point_Centroid`) & track dot markers (`Point_Polygon_Point_*`)
 *
 * Returns `{ accepted: true, geometryClassification, zoneSuffix, label }` or
 * `{ accepted: false, geometryClassification, reason }`.
 */
function classifyGdacsGeometryFeature(geoFeature, eventTypeCode) {
    if (!geoFeature || !geoFeature.geometry || typeof geoFeature.geometry !== 'object') {
        return { accepted: false, geometryClassification: null, reason: 'Missing geometry object' };
    }

    const geomType = geoFeature.geometry.type;
    const props = geoFeature.properties || {};
    const rawClass = String(props.Class || '').trim();
    const classLower = rawClass.toLowerCase();
    const rawLabel = String(props.polygonlabel || props.poligontype || '').trim();
    const labelLower = rawLabel.toLowerCase();

    if (geomType === 'Point' || geomType === 'MultiPoint' || classLower.startsWith('point_centroid')) {
        return {
            accepted: false,
            geometryClassification: 'point_observation',
            reason: `Point observation (${rawClass || geomType}) cannot be stored as a polygon hazard zone`
        };
    }

    if (geomType !== 'Polygon' && geomType !== 'MultiPolygon') {
        return {
            accepted: false,
            geometryClassification: null,
            reason: `Unsupported geometry type '${geomType}' (${rawClass || 'no class'})`
        };
    }

    // GDACS cyclone track point marker circles are encoded as Polygons with Class `Point_Polygon_Point_*`
    if (classLower.startsWith('point_polygon')) {
        return {
            accepted: false,
            geometryClassification: 'point_observation',
            reason: `Track point marker circle (${rawClass}) is a point observation, not a hazard boundary`
        };
    }

    // Forecast uncertainty cone: strictly `forecast_extent`, NEVER `observed_extent`
    if (classLower.includes('cone') || labelLower.includes('cone') || labelLower.includes('uncertainty')) {
        return {
            accepted: true,
            geometryClassification: 'forecast_extent',
            zoneSuffix: 'forecast-cone',
            label: rawLabel || 'Forecast Uncertainty Cone'
        };
    }

    const et = String(eventTypeCode || props.eventtype || '').trim().toUpperCase();

    if (et === 'FL') {
        if (classLower === 'poly_affected' || labelLower.includes('affected')) {
            return {
                accepted: true,
                geometryClassification: 'observed_extent',
                zoneSuffix: 'affected',
                label: rawLabel || 'Affected Area'
            };
        }
        if (classLower === 'poly_global' || labelLower.includes('global')) {
            return {
                accepted: true,
                geometryClassification: 'hazard_risk_zone',
                zoneSuffix: 'global',
                label: rawLabel || 'Global Area'
            };
        }
        return {
            accepted: true,
            geometryClassification: 'hazard_risk_zone',
            zoneSuffix: (classLower || 'area').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
            label: rawLabel || rawClass || 'Flood Hazard Area'
        };
    }

    if (et === 'TC') {
        // Time-stepped cyclone forecast slices use labels like "03/11 06:00"
        if (/^\d{2}\/\d{2}\s+\d{2}:\d{2}/.test(rawLabel)) {
            return {
                accepted: false,
                geometryClassification: 'forecast_extent',
                reason: `Time-stepped forecast wind slice (${rawClass} ${rawLabel}) omitted in favor of canonical overall wind buffers and forecast cone`
            };
        }
        if (classLower === 'poly_red' || classLower === 'poly_orange' || classLower === 'poly_green') {
            const band = classLower.replace('poly_', '');
            return {
                accepted: true,
                geometryClassification: 'hazard_risk_zone',
                zoneSuffix: `wind-${band}`,
                label: rawLabel ? `Wind Buffer (${rawLabel})` : `Wind Buffer (${band})`
            };
        }
        return {
            accepted: true,
            geometryClassification: 'hazard_risk_zone',
            zoneSuffix: (classLower || 'zone').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
            label: rawLabel || rawClass || 'Cyclone Hazard Zone'
        };
    }

    // Earthquake (EQ) and other event types: impact/shakemap/alert zones are general hazard risk zones
    return {
        accepted: true,
        geometryClassification: 'hazard_risk_zone',
        zoneSuffix: (classLower || 'area').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
        label: rawLabel || rawClass || 'Hazard Risk Zone'
    };
}

/**
 * Performs an HTTP GET returning parsed JSON with timeout, retry on transient 429/5xx,
 * and safe error reporting.
 */
async function fetchJsonWithResilience(url, { timeoutMs = DEFAULT_TIMEOUT_MS, maxRetries = 1, retryDelayMs = 800 } = {}, fetchImpl = global.fetch) {
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const res = await fetchImpl(url, {
                method: 'GET',
                headers: {
                    Accept: 'application/json',
                    'User-Agent': 'ReliefX-Disaster-Management-Academic-Prototype/1.0'
                },
                signal: AbortSignal.timeout(timeoutMs)
            });

            if (res.status === 204) {
                return { ok: true, status: 204, data: { type: 'FeatureCollection', features: [] } };
            }

            if (res.status === 429 || res.status >= 500) {
                lastError = new Error(`HTTP ${res.status} from ${url}`);
                if (attempt < maxRetries) {
                    await new Promise(r => setTimeout(r, retryDelayMs * (attempt + 1)));
                    continue;
                }
                return { ok: false, status: res.status, error: lastError.message };
            }

            if (!res.ok) {
                return { ok: false, status: res.status, error: `HTTP ${res.status}` };
            }

            const text = await res.text();
            const trimmed = text.trim();
            if (!trimmed) {
                return { ok: true, status: res.status, data: { type: 'FeatureCollection', features: [] } };
            }
            if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
                return { ok: false, status: res.status, error: 'Non-JSON response received from upstream API' };
            }

            const data = JSON.parse(trimmed);
            return { ok: true, status: res.status, data };
        } catch (err) {
            lastError = err;
            if (attempt < maxRetries) {
                await new Promise(r => setTimeout(r, retryDelayMs * (attempt + 1)));
                continue;
            }
            return { ok: false, status: null, error: err.message || 'Network or timeout error' };
        }
    }

    return { ok: false, status: null, error: lastError ? lastError.message : 'Request failed' };
}

/**
 * Fetches paginated GDACS event summaries from `/api/Events/geteventlist/search`.
 */
async function fetchGdacsEventList(configOverrides = {}, fetchImpl = global.fetch) {
    const cfg = getGdacsConfig(configOverrides);
    const allFeatures = [];
    const seenEventKeys = new Set();
    const endpointsQueried = [];
    const errors = [];

    for (let page = 1; page <= cfg.maxPages; page++) {
        const params = new URLSearchParams({
            eventlist: cfg.eventTypes,
            alertlevel: cfg.alertLevels,
            fromDate: cfg.fromDate,
            toDate: cfg.toDate,
            pageSize: String(cfg.pageSize),
            pageNumber: String(page)
        });
        if (cfg.country) {
            params.set('country', cfg.country);
        }

        const url = `${cfg.baseUrl}/Events/geteventlist/search?${params.toString()}`;
        endpointsQueried.push(url);

        const res = await fetchJsonWithResilience(
            url,
            { timeoutMs: cfg.timeoutMs, maxRetries: configOverrides.maxRetries ?? 1, retryDelayMs: configOverrides.retryDelayMs ?? 800 },
            fetchImpl
        );

        if (!res.ok) {
            errors.push({ url, error: res.error, status: res.status });
            break;
        }

        const pageFeatures = Array.isArray(res.data?.features) ? res.data.features : [];
        if (pageFeatures.length === 0) break;

        for (const f of pageFeatures) {
            const p = f?.properties || {};
            const key = `${p.eventtype || 'UNK'}:${p.eventid || 'UNK'}`;
            if (!seenEventKeys.has(key)) {
                seenEventKeys.add(key);
                allFeatures.push(f);
            }
        }

        if (pageFeatures.length < cfg.pageSize) break;
    }

    return {
        config: cfg,
        endpointsQueried,
        events: allFeatures,
        errors
    };
}

/**
 * Fetches detailed GeoJSON polygon geometry for a single GDACS event from
 * `/api/Polygons/getgeometry`.
 */
async function fetchGdacsEventGeometry(eventFeature, configOverrides = {}, fetchImpl = global.fetch) {
    const cfg = getGdacsConfig(configOverrides);
    const props = (eventFeature && eventFeature.properties) || {};
    const eventType = String(props.eventtype || '').trim().toUpperCase();
    const eventId = props.eventid;
    const episodeId = props.episodeid;

    if (!eventType || eventId === undefined || eventId === null) {
        return { ok: false, url: null, features: [], error: 'Missing eventtype or eventid' };
    }

    const url = (props.url && typeof props.url.geometry === 'string' && props.url.geometry.trim())
        ? props.url.geometry.trim()
        : `${cfg.baseUrl}/Polygons/getgeometry?eventtype=${encodeURIComponent(eventType)}&eventid=${encodeURIComponent(eventId)}${episodeId !== undefined && episodeId !== null ? `&episodeid=${encodeURIComponent(episodeId)}` : ''}`;

    const res = await fetchJsonWithResilience(
        url,
        { timeoutMs: cfg.timeoutMs, maxRetries: configOverrides.maxRetries ?? 1, retryDelayMs: configOverrides.retryDelayMs ?? 800 },
        fetchImpl
    );

    if (!res.ok) {
        return { ok: false, url, features: [], error: res.error, status: res.status };
    }

    const features = Array.isArray(res.data?.features) ? res.data.features : [];
    return { ok: true, url, features, error: null, status: res.status };
}

/**
 * Normalizes a GDACS event + its `/api/Polygons/getgeometry` features into
 * candidate hazard-zone payloads validated by `services/hazardZoneService.js`.
 */
function extractNormalizedHazardZonesFromGdacs(eventFeature, geometryFeatures, { retrievedAt = new Date(), geometryUrl = null } = {}) {
    const props = (eventFeature && eventFeature.properties) || {};
    const eventTypeCode = String(props.eventtype || '').trim().toUpperCase();
    const eventId = props.eventid !== undefined && props.eventid !== null ? String(props.eventid).trim() : '';
    const episodeId = props.episodeid !== undefined && props.episodeid !== null ? String(props.episodeid).trim() : null;

    const accepted = [];
    const rejected = [];
    const geometryTypesReceived = {};

    const countGeomType = (t) => {
        const key = t || 'missing';
        geometryTypesReceived[key] = (geometryTypesReceived[key] || 0) + 1;
    };

    const hazardType = GDACS_EVENT_TYPE_MAP[eventTypeCode];
    if (!hazardType || !eventId) {
        rejected.push({
            eventKey: `${eventTypeCode || 'UNKNOWN'}/${eventId || 'UNKNOWN'}`,
            name: props.name || null,
            reason: `Unsupported or missing GDACS event type/id (${eventTypeCode}/${eventId})`
        });
        return { accepted, rejected, geometryTypesReceived };
    }

    const severity = mapGdacsAlertToSeverity(props.alertlevel);
    if (!severity) {
        rejected.push({
            eventKey: `${eventTypeCode}/${eventId}`,
            name: props.name || null,
            reason: `Missing or unrecognized GDACS alertlevel ('${props.alertlevel}') — severity is never arbitrarily inferred`
        });
        return { accepted, rejected, geometryTypesReceived };
    }

    const eventStart = parseGdacsTimestamp(props.fromdate);
    const eventEnd = parseGdacsTimestamp(props.todate);
    if (!eventStart) {
        rejected.push({
            eventKey: `${eventTypeCode}/${eventId}`,
            name: props.name || null,
            reason: `Missing or invalid GDACS fromdate ('${props.fromdate}')`
        });
        return { accepted, rejected, geometryTypesReceived };
    }

    // Never artificially extend validity period beyond source timestamps
    const validFrom = eventStart;
    const validUntil = (eventEnd && eventEnd.getTime() > eventStart.getTime()) ? eventEnd : null;

    const features = Array.isArray(geometryFeatures) ? geometryFeatures : [];
    if (features.length === 0) {
        countGeomType(eventFeature?.geometry?.type);
        rejected.push({
            eventKey: `${eventTypeCode}/${eventId}`,
            name: props.name || null,
            reason: 'No geometry features returned by GDACS Polygons endpoint'
        });
        return { accepted, rejected, geometryTypesReceived };
    }

    const seenZoneIds = new Set();
    let foundAnyPolygonCandidate = false;

    for (const gf of features) {
        countGeomType(gf?.geometry?.type);
        const cls = classifyGdacsGeometryFeature(gf, eventTypeCode);
        if (!cls.accepted) {
            rejected.push({
                eventKey: `${eventTypeCode}/${eventId}`,
                name: props.name || null,
                geometryType: gf?.geometry?.type || null,
                polygonClass: gf?.properties?.Class || null,
                geometryClassification: cls.geometryClassification,
                reason: cls.reason
            });
            continue;
        }

        foundAnyPolygonCandidate = true;
        const zoneId = `gdacs-${eventTypeCode.toLowerCase()}-${eventId}-${cls.zoneSuffix}`.slice(0, 100);
        if (seenZoneIds.has(zoneId)) {
            rejected.push({
                eventKey: `${eventTypeCode}/${eventId}`,
                zoneId,
                name: props.name || null,
                polygonClass: gf?.properties?.Class || null,
                reason: `Duplicate polygon class '${cls.zoneSuffix}' within same GDACS event payload`
            });
            continue;
        }
        seenZoneIds.add(zoneId);

        const baseName = String(props.name || props.eventname || `${hazardType} ${eventId}`).trim();
        const zoneName = `${baseName} — ${cls.label}`.slice(0, 200);
        const description = [
            props.description || props.htmldescription || baseName,
            props.severitydata?.severitytext ? `Source severity: ${props.severitydata.severitytext}.` : null,
            `GDACS Alert: ${props.alertlevel}. Geometry classification: ${cls.geometryClassification}.`
        ].filter(Boolean).join(' ').slice(0, 2000);

        const candidatePayload = {
            zoneId,
            name: zoneName,
            hazardType,
            severity,
            // Safeguard: imported external hazard zones ALWAYS start Unverified & Draft
            verificationStatus: 'Unverified',
            status: 'Draft',
            isTestFixture: false,
            geometry: gf.geometry,
            geometryClassification: cls.geometryClassification,
            source: {
                provider: 'GDACS',
                sourceName: `GDACS ${eventTypeCode} Event Bulletin (${props.source || 'GDACS'})`,
                sourceUrl: props.url?.report || geometryUrl || null,
                attribution: GDACS_ATTRIBUTION,
                license: GDACS_LICENSE,
                externalId: `${eventTypeCode}:${eventId}`,
                retrievedAt,
                isTestFixture: false,
                alertLevel: String(props.alertlevel).trim(),
                episodeId,
                country: props.country || null,
                iso3: props.iso3 || null,
                polygonClass: gf?.properties?.Class || null,
                polygonLabel: gf?.properties?.polygonlabel || cls.label,
                eventStart,
                eventEnd,
                auditProperties: {
                    glide: props.glide || null,
                    iscurrent: props.iscurrent ?? null,
                    istemporary: props.istemporary ?? null,
                    datemodified: props.datemodified || null,
                    alertscore: props.alertscore ?? null,
                    severitydata: props.severitydata || null,
                    affectedcountries: Array.isArray(props.affectedcountries) ? props.affectedcountries : [],
                    geometryEndpoint: geometryUrl || props.url?.geometry || null
                }
            },
            description,
            validFrom,
            validUntil
        };

        try {
            const validatedDoc = hazardZoneService.buildValidatedHazardZone(candidatePayload, retrievedAt);
            accepted.push(validatedDoc);
        } catch (validationErr) {
            rejected.push({
                eventKey: `${eventTypeCode}/${eventId}`,
                zoneId,
                name: zoneName,
                geometryType: gf?.geometry?.type || null,
                polygonClass: gf?.properties?.Class || null,
                geometryClassification: cls.geometryClassification,
                reason: `Validation failed: ${validationErr.message}`
            });
        }
    }

    if (!foundAnyPolygonCandidate && accepted.length === 0) {
        // Already recorded individual point/unsupported rejections above
    }

    return { accepted, rejected, geometryTypesReceived };
}

/**
 * Acquires India-relevant GDACS hazard events, fetches their geometries,
 * validates Polygon/MultiPolygon boundaries, and returns normalized documents
 * alongside a complete acquisition breakdown.
 */
async function acquireGdacsHazardZones(options = {}, fetchImpl = global.fetch) {
    const retrievedAt = options.retrievedAt instanceof Date ? options.retrievedAt : new Date();
    const listResult = await fetchGdacsEventList(options, fetchImpl);

    const totalRetrieved = listResult.events.length;
    const indiaEvents = listResult.events.filter(isIndiaRelevantEvent);
    const nonIndiaEvents = totalRetrieved - indiaEvents.length;

    const maxEventsToFetchGeometry = Math.min(
        Math.max(parseInt(options.maxGeometryEvents, 10) || 10, 1),
        50
    );
    const requestDelayMs = options.requestDelayMs !== undefined ? Math.max(0, Number(options.requestDelayMs)) : DEFAULT_REQUEST_DELAY_MS;
    const selectedIndiaEvents = indiaEvents.slice(0, maxEventsToFetchGeometry);

    const validZones = [];
    const rejectedItems = [];
    const geometryFetchErrors = [];
    const geometryTypesReceived = {};
    const geometryEndpointsUsed = [];

    for (let idx = 0; idx < selectedIndiaEvents.length; idx++) {
        const ev = selectedIndiaEvents[idx];
        if (idx > 0 && requestDelayMs > 0) {
            await new Promise(r => setTimeout(r, requestDelayMs));
        }
        const p = ev.properties || {};
        const eventKey = `${p.eventtype || 'UNK'}/${p.eventid || 'UNK'}`;
        const geoRes = await fetchGdacsEventGeometry(ev, options, fetchImpl);
        if (geoRes.url) geometryEndpointsUsed.push(geoRes.url);

        if (!geoRes.ok) {
            geometryFetchErrors.push({ eventKey, name: p.name || null, url: geoRes.url, error: geoRes.error });
            rejectedItems.push({
                eventKey,
                name: p.name || null,
                reason: `Geometry endpoint failed (${geoRes.error})`
            });
            continue;
        }

        const extracted = extractNormalizedHazardZonesFromGdacs(ev, geoRes.features, {
            retrievedAt,
            geometryUrl: geoRes.url
        });

        validZones.push(...extracted.accepted);
        rejectedItems.push(...extracted.rejected);
        for (const [gType, cnt] of Object.entries(extracted.geometryTypesReceived)) {
            geometryTypesReceived[gType] = (geometryTypesReceived[gType] || 0) + cnt;
        }
    }

    return {
        sourceName: 'GDACS (Global Disaster Alert and Coordination System)',
        attribution: GDACS_ATTRIBUTION,
        license: GDACS_LICENSE,
        retrievedAt: retrievedAt.toISOString(),
        config: listResult.config,
        searchEndpointsUsed: listResult.endpointsQueried,
        geometryEndpointsUsed,
        searchErrors: listResult.errors,
        geometryFetchErrors,
        eventsRetrieved: totalRetrieved,
        eventsRelevantToIndia: indiaEvents.length,
        eventsExcludedNonIndia: nonIndiaEvents,
        eventsProcessedForGeometry: selectedIndiaEvents.length,
        geometryTypesReceived,
        validZones,
        rejectedItems
    };
}

/**
 * Compares substantive fields of an existing unverified hazard zone against
 * an incoming candidate to determine whether an update is needed or if it is
 * an unchanged duplicate.
 */
function isUnchangedHazardZone(existing, incoming) {
    return (
        existing.name === incoming.name &&
        existing.hazardType === incoming.hazardType &&
        existing.severity === incoming.severity &&
        (existing.geometryClassification || null) === (incoming.geometryClassification || null) &&
        (existing.source?.episodeId || null) === (incoming.source?.episodeId || null) &&
        (existing.source?.alertLevel || null) === (incoming.source?.alertLevel || null) &&
        JSON.stringify(existing.geometry) === JSON.stringify(incoming.geometry) &&
        String(existing.validFrom ? new Date(existing.validFrom).toISOString() : '') ===
            String(incoming.validFrom ? new Date(incoming.validFrom).toISOString() : '') &&
        String(existing.validUntil ? new Date(existing.validUntil).toISOString() : '') ===
            String(incoming.validUntil ? new Date(incoming.validUntil).toISOString() : '')
    );
}

/**
 * Persists validated hazard-zone candidates into MongoDB Atlas `geo_hazard_zones`
 * using `services/hazardZoneService.js`, enforcing:
 *   - Indexes ensured before write.
 *   - Idempotent duplicate handling (unchanged records skipped cleanly).
 *   - Verified record protection (never overwrites an existing Verified record
 *     with an Unverified record).
 *   - Zero automatic activation (imported records stay Draft / Unverified).
 */
async function ingestHazardZonesToMongo(mongoDb, acquisitionResult) {
    await hazardZoneService.ensureHazardZoneIndexes(mongoDb);

    let inserted = 0;
    let updated = 0;
    let skippedDuplicates = 0;
    let skippedVerifiedProtected = 0;
    const persistenceErrors = [];
    const processedZones = [];

    for (const candidate of acquisitionResult.validZones) {
        // Hard safety invariant: acquisition ingestion never activates or auto-verifies
        if (candidate.status === 'Active' || candidate.verificationStatus === 'Verified') {
            persistenceErrors.push({
                zoneId: candidate.zoneId,
                reason: 'Refused to ingest pre-activated or pre-verified external record'
            });
            continue;
        }

        try {
            const existing = await hazardZoneService.getHazardZoneById(mongoDb, candidate.zoneId);

            if (!existing) {
                const created = await hazardZoneService.createHazardZone(mongoDb, candidate);
                inserted++;
                processedZones.push({
                    action: 'inserted',
                    zoneId: created.zoneId,
                    name: created.name,
                    hazardType: created.hazardType,
                    severity: created.severity,
                    geometryType: created.geometry.type,
                    geometryClassification: created.geometryClassification,
                    verificationStatus: created.verificationStatus,
                    status: created.status
                });
                continue;
            }

            // Protection rule: NEVER overwrite an existing Verified record with an Unverified record
            if (existing.verificationStatus === 'Verified' && candidate.verificationStatus !== 'Verified') {
                skippedVerifiedProtected++;
                skippedDuplicates++;
                processedZones.push({
                    action: 'skipped_verified_protected',
                    zoneId: existing.zoneId,
                    name: existing.name,
                    reason: 'Existing Verified record protected from Unverified overwrite'
                });
                continue;
            }

            if (isUnchangedHazardZone(existing, candidate)) {
                skippedDuplicates++;
                processedZones.push({
                    action: 'skipped_duplicate',
                    zoneId: existing.zoneId,
                    name: existing.name
                });
                continue;
            }

            const updatedDoc = await hazardZoneService.updateHazardZone(mongoDb, candidate.zoneId, {
                name: candidate.name,
                hazardType: candidate.hazardType,
                severity: candidate.severity,
                status: 'Draft',
                verificationStatus: 'Unverified',
                geometry: candidate.geometry,
                geometryClassification: candidate.geometryClassification,
                source: candidate.source,
                description: candidate.description,
                validFrom: candidate.validFrom,
                validUntil: candidate.validUntil
            });
            updated++;
            processedZones.push({
                action: 'updated',
                zoneId: updatedDoc.zoneId,
                name: updatedDoc.name,
                hazardType: updatedDoc.hazardType,
                severity: updatedDoc.severity,
                geometryType: updatedDoc.geometry.type,
                geometryClassification: updatedDoc.geometryClassification,
                verificationStatus: updatedDoc.verificationStatus,
                status: updatedDoc.status
            });
        } catch (err) {
            let reason = err.message || 'Persistence error';
            if (reason.includes("Can't extract geo keys")) {
                const loopIdx = reason.lastIndexOf('Loop is not valid');
                const detailIdx = reason.lastIndexOf('Duplicate vertices');
                const edgeIdx = reason.lastIndexOf('Edges ');
                const suffix = detailIdx !== -1
                    ? reason.slice(detailIdx, detailIdx + 120)
                    : (edgeIdx !== -1 ? reason.slice(edgeIdx, edgeIdx + 120) : (loopIdx !== -1 ? 'Loop is not valid (spherical topology error)' : 'Invalid 2dsphere geometry'));
                reason = `MongoDB 2dsphere rejected upstream geometry: ${suffix.trim()}`;
            }
            persistenceErrors.push({
                zoneId: candidate.zoneId,
                reason
            });
        }
    }

    const col = mongoDb.collection(hazardZoneService.HAZARD_ZONES_COLLECTION);
    const finalCollectionCount = await col.countDocuments();
    const unverifiedCount = await col.countDocuments({ verificationStatus: 'Unverified' });
    const verifiedCount = await col.countDocuments({ verificationStatus: 'Verified' });
    const draftCount = await col.countDocuments({ status: 'Draft' });
    const activeCount = await col.countDocuments({ status: 'Active' });

    return {
        sourceName: acquisitionResult.sourceName,
        attributionSummary: `${acquisitionResult.attribution} | ${acquisitionResult.license}`,
        retrievedAt: acquisitionResult.retrievedAt,
        searchEndpointsUsed: acquisitionResult.searchEndpointsUsed,
        geometryEndpointsUsed: acquisitionResult.geometryEndpointsUsed,
        eventsRetrieved: acquisitionResult.eventsRetrieved,
        eventsRelevantToIndia: acquisitionResult.eventsRelevantToIndia,
        eventsExcludedNonIndia: acquisitionResult.eventsExcludedNonIndia,
        eventsProcessedForGeometry: acquisitionResult.eventsProcessedForGeometry,
        geometryTypesReceived: acquisitionResult.geometryTypesReceived,
        validGeometriesCount: acquisitionResult.validZones.length,
        rejectedCount: acquisitionResult.rejectedItems.length + persistenceErrors.length,
        rejectedReasons: [
            ...acquisitionResult.rejectedItems,
            ...persistenceErrors.map(e => ({ zoneId: e.zoneId, reason: e.reason }))
        ],
        insertedCount: inserted,
        updatedCount: updated,
        skippedDuplicatesCount: skippedDuplicates,
        skippedVerifiedProtectedCount: skippedVerifiedProtected,
        requiringManualVerificationCount: unverifiedCount,
        finalCollectionCount,
        verificationStatusDistribution: {
            Unverified: unverifiedCount,
            Verified: verifiedCount,
            Draft: draftCount,
            Active: activeCount
        },
        processedZones,
        searchErrors: acquisitionResult.searchErrors,
        geometryFetchErrors: acquisitionResult.geometryFetchErrors,
        secondarySourceAssessment: BHUVAN_SOURCE_ASSESSMENT
    };
}

module.exports = {
    DEFAULT_GDACS_API_BASE_URL,
    GDACS_ATTRIBUTION,
    GDACS_LICENSE,
    GDACS_EVENT_TYPE_MAP,
    GDACS_ALERT_TO_SEVERITY,
    BHUVAN_SOURCE_ASSESSMENT,
    getGdacsConfig,
    parseGdacsTimestamp,
    mapGdacsAlertToSeverity,
    isIndiaRelevantEvent,
    classifyGdacsGeometryFeature,
    fetchJsonWithResilience,
    fetchGdacsEventList,
    fetchGdacsEventGeometry,
    extractNormalizedHazardZonesFromGdacs,
    acquireGdacsHazardZones,
    ingestHazardZonesToMongo
};
