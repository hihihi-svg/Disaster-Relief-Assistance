/**
 * =============================================================================
 * RELIEFX PHASE 3 — EMERGENCY LOCATION & COORDINATE EXTRACTION SERVICE
 *
 * Responsibilities:
 *   1. Extract explicit geographic coordinates (latitude, longitude) directly
 *      from free-text emergency descriptions in multiple formats:
 *        - Labeled pairs: `lat: 12.4244, lon: 75.7382` / `longitude 75.7382, latitude 12.4244`
 *        - Compass decimal pairs: `12.4244° N, 75.7382° E` / `33.8688 S, 151.2093 E`
 *        - DMS coordinates: `12°25'28"N 75°44'18"E`
 *        - Contextual / parenthesized decimal pairs: `GPS: 12.4244, 75.7382`, `(26.3548, 92.6870)`
 *   2. Strictly validate coordinate ranges via `geoFacilitySyncService.validateCoordinates`
 *      ([-90, 90] lat, [-180, 180] lon, rejecting NaN, Infinity, and Null Island (0, 0)).
 *      Out-of-range coordinates found in text are flagged as invalid for admin confirmation.
 *   3. Cross-verify LLM-proposed coordinates against the original text (anti-hallucination:
 *      NEVER accept invented coordinates that do not appear in the report text).
 *   4. When coordinates are absent, resolve non-ambiguous named locations via
 *      OpenStreetMap Nominatim geocoding (with TTL caching, ambiguity checks,
 *      offline/timeout safety, and explicit admin confirmation flagging).
 *   5. NEVER invent coordinates. Always preserve the original report text and
 *      flag missing, invalid, or ambiguous locations for administrator confirmation.
 * =============================================================================
 */

const geoSyncService = require('../geoFacilitySyncService');
const impactService = require('../disasterImpactAnalysisService');
const localityVolunteerService = require('../localityVolunteerService');

const DEFAULT_NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const GEOCODE_TIMEOUT_MS = 6000;
const GEOCODE_CACHE_TTL_MS = 15 * 60 * 1000;
const geocodeCache = new Map();

const AMBIGUOUS_LOCATION_RE = /^\s*(our street|my street|near here|here|nearby|our area|our village|our house|my home|around here|local area|unknown|n\/a|none)\s*$/i;
const AMBIGUOUS_PHRASE_RE = /\b(our street|my street|near here|right here|our area|our village|our house|my house|behind the school|near the bridge)\b/i;

const BROAD_GEOGRAPHIC_STOP = new Set([
    'arabian sea', 'bay of bengal', 'indian ocean', 'karnataka coastline', 'coastline',
    'multiple villages', 'low-lying areas', 'industrial area', 'affected areas',
    'coastal areas', 'nearby districts', 'other parts', 'emergency response', 'severe drought'
]);

/**
 * Reliably extracts the most specific named locality/district/state literally
 * present in an emergency report description. NEVER invents place names.
 */
function extractLocationNameFromText(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;

    // 1. Check against known Karnataka locality/district catalog first (most specific match wins!)
    const normalizedLower = text.toLowerCase()
        .replace(/\bcoorg\b/g, 'kodagu')
        .replace(/\bmangalore\b/g, 'mangaluru')
        .replace(/\bmysore\b/g, 'mysuru')
        .replace(/\bbangalore\b/g, 'bengaluru urban')
        .replace(/\bbelgaum\b/g, 'belagavi')
        .replace(/\bhubli\b/g, 'hubballi')
        .replace(/\bgulbarga\b/g, 'kalaburagi')
        .replace(/\bbijapur\b/g, 'vijayapura')
        .replace(/\bbellary\b/g, 'ballari')
        .replace(/\bhospet\b/g, 'hosapete');

    for (const entry of localityVolunteerService.KARNATAKA_LOCALITY_CATALOG) {
        const locLower = entry.locality.toLowerCase();
        const locBase = locLower.replace(/\s+(city|town)$/i, '');
        if (locBase.length >= 4 && new RegExp(`\\b${locBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(normalizedLower)) {
            return `${entry.locality}, ${entry.district}, ${entry.state}`;
        }
    }

    // 2. Match explicit "<Place> district, <State>" or "<Place>, <State/District>" patterns
    const distStateMatch = text.match(/\b([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+){0,2})\s+district(?:,\s*([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?))?/);
    if (distStateMatch) {
        const dName = distStateMatch[1].trim();
        const stName = distStateMatch[2] ? distStateMatch[2].trim() : null;
        if (!BROAD_GEOGRAPHIC_STOP.has(dName.toLowerCase())) {
            return stName ? `${dName}, ${stName}` : `${dName} District`;
        }
    }

    // 3. Match "<Preposition> <Proper Place>, <Proper District/State>" (most reliable two-part place name)
    const prepTwoPartRe = /\b(?:including|affected|hit|struck|across|in|at|near|around|from)\s+([A-Z][A-Za-z0-9.\-]+(?:\s+[A-Z][A-Za-z0-9.\-]+){0,2}),\s*([A-Z][A-Za-z.\-]+(?:\s+[A-Z][A-Za-z.\-]+){0,2})/g;
    let m;
    while ((m = prepTwoPartRe.exec(text)) !== null) {
        const full = `${m[1].trim()}, ${m[2].trim()}`;
        if (!BROAD_GEOGRAPHIC_STOP.has(m[1].trim().toLowerCase()) && !BROAD_GEOGRAPHIC_STOP.has(full.toLowerCase())) {
            return full;
        }
    }

    // 4. Match known Karnataka district names if mentioned directly
    const seenDistricts = new Set();
    for (const entry of localityVolunteerService.KARNATAKA_LOCALITY_CATALOG) {
        if (seenDistricts.has(entry.district)) continue;
        seenDistricts.add(entry.district);
        if (new RegExp(`\\b${entry.district.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(normalizedLower)) {
            return `${entry.district}, ${entry.state}`;
        }
    }

    // 5. Fallback: single-part preposition match skipping broad sea/coast/generic phrases
    const prepSingleRe = /\b(?:including|affected|hit|struck|in|at|near)\s+([A-Z][A-Za-z0-9.\-]+(?:\s+[A-Z][A-Za-z0-9.\-]+){0,2})/g;
    while ((m = prepSingleRe.exec(text)) !== null) {
        const cand = m[1].trim().replace(/[.,;]+$/, '');
        if (!BROAD_GEOGRAPHIC_STOP.has(cand.toLowerCase()) && !isAmbiguousLocationName(cand)) {
            return cand;
        }
    }

    return null;
}

function roundCoord(val) {
    return Number(Number(val).toFixed(6));
}

function dmsToDecimal(deg, min, sec, hemi) {
    const d = Number(deg);
    const m = Number(min || 0);
    const s = Number(sec || 0);
    if (!Number.isFinite(d) || !Number.isFinite(m) || !Number.isFinite(s)) return NaN;
    if (m < 0 || m >= 60 || s < 0 || s >= 60) return NaN;
    let dec = Math.abs(d) + (m / 60) + (s / 3600);
    const h = String(hemi || '').toUpperCase();
    if (h === 'S' || h === 'W' || d < 0) dec = -dec;
    return roundCoord(dec);
}

/**
 * Extracts explicit geographic coordinates directly from emergency report text.
 * Supports labeled lat/lon, DMS, hemispheric N/S/E/W, and contextual decimal pairs.
 * Never fabricates coordinates. Flags out-of-range coordinates transparently.
 */
function extractCoordinatesFromText(rawText) {
    const text = String(rawText || '');
    if (!text.trim()) {
        return { found: false, valid: false, coordinates: null, rawMatch: null, format: null, reason: null };
    }

    const candidates = [];

    // Pattern 1: DMS pairs e.g. 12°25'28"N, 75°44'18"E or 12° 25' 27.8" N 75° 44' 17.5" E
    const dmsRe = /(\d{1,3})\s*[°º]\s*(\d{1,2})\s*[′']\s*(?:(\d{1,2}(?:\.\d+)?)\s*[″"]\s*)?([NS])\s*[,;/\s]+\s*(\d{1,3})\s*[°º]\s*(\d{1,2})\s*[′']\s*(?:(\d{1,2}(?:\.\d+)?)\s*[″"]\s*)?([EW])/gi;
    let m;
    while ((m = dmsRe.exec(text)) !== null) {
        const lat = dmsToDecimal(m[1], m[2], m[3], m[4]);
        const lon = dmsToDecimal(m[5], m[6], m[7], m[8]);
        candidates.push({ lat, lon, rawMatch: m[0].trim(), format: 'dms' });
    }

    // Pattern 2: Explicitly labeled lat/lon (supports either order: lat then lon OR lon then lat)
    const labeledLatLonRe = /\b(?:lat(?:itude)?)\s*[:=\s]\s*([+-]?\d{1,3}(?:\.\d+)?)\s*(?:°\s*)?([NS])?\b[\s,;/|]+(?:lon(?:g(?:itude)?)?|lng)\s*[:=\s]\s*([+-]?\d{1,3}(?:\.\d+)?)\s*(?:°\s*)?([EW])?\b/gi;
    while ((m = labeledLatLonRe.exec(text)) !== null) {
        let lat = Number(m[1]);
        let lon = Number(m[3]);
        if (m[2] && m[2].toUpperCase() === 'S' && lat > 0) lat = -lat;
        if (m[4] && m[4].toUpperCase() === 'W' && lon > 0) lon = -lon;
        candidates.push({ lat, lon, rawMatch: m[0].trim(), format: 'labeled_lat_lon' });
    }

    const labeledLonLatRe = /\b(?:lon(?:g(?:itude)?)?|lng)\s*[:=\s]\s*([+-]?\d{1,3}(?:\.\d+)?)\s*(?:°\s*)?([EW])?\b[\s,;/|]+(?:lat(?:itude)?)\s*[:=\s]\s*([+-]?\d{1,3}(?:\.\d+)?)\s*(?:°\s*)?([NS])?\b/gi;
    while ((m = labeledLonLatRe.exec(text)) !== null) {
        let lon = Number(m[1]);
        let lat = Number(m[3]);
        if (m[2] && m[2].toUpperCase() === 'W' && lon > 0) lon = -lon;
        if (m[4] && m[4].toUpperCase() === 'S' && lat > 0) lat = -lat;
        candidates.push({ lat, lon, rawMatch: m[0].trim(), format: 'labeled_lon_lat' });
    }

    // Pattern 3: Hemispheric decimal coordinates e.g. 12.4244° N, 75.7382° E or 12.4244N 75.7382E
    const hemiRe = /([+-]?\d{1,3}(?:\.\d+)?)\s*(?:°|deg)?\s*([NS])\s*[,;/\s]+\s*([+-]?\d{1,3}(?:\.\d+)?)\s*(?:°|deg)?\s*([EW])\b/gi;
    while ((m = hemiRe.exec(text)) !== null) {
        let lat = Number(m[1]);
        let lon = Number(m[3]);
        if (m[2].toUpperCase() === 'S' && lat > 0) lat = -lat;
        if (m[4].toUpperCase() === 'W' && lon > 0) lon = -lon;
        candidates.push({ lat, lon, rawMatch: m[0].trim(), format: 'hemispheric_decimal' });
    }

    // Pattern 4: Contextual decimal coordinate pairs e.g. GPS: 12.4244, 75.7382 or coords (26.3548, 92.6870)
    const contextualRe = /\b(?:gps|coord(?:inate)?s?|geo|pin|location|at)\s*[:=\s(]*\s*([+-]?\d{1,3}\.\d{2,})\s*[,;\s/]+\s*([+-]?\d{1,3}\.\d{2,})\s*\)?/gi;
    while ((m = contextualRe.exec(text)) !== null) {
        candidates.push({ lat: Number(m[1]), lon: Number(m[2]), rawMatch: m[0].trim(), format: 'contextual_decimal' });
    }

    // Pattern 5: Parenthesized or standalone high-precision decimal pair (>= 3 decimal places each) e.g. (12.4244, 75.7382) or 12.4244, 75.7382
    const barePairRe = /(?:^|[\s([:])([+-]?\d{1,3}\.\d{3,})\s*,\s*([+-]?\d{1,3}\.\d{3,})(?=[\s)\].;!?]|$)/g;
    while ((m = barePairRe.exec(text)) !== null) {
        candidates.push({ lat: Number(m[1]), lon: Number(m[2]), rawMatch: `${m[1]}, ${m[2]}`, format: 'decimal_pair' });
    }

    if (candidates.length === 0) {
        return { found: false, valid: false, coordinates: null, rawMatch: null, format: null, reason: null };
    }

    // Return the first valid candidate; if all detected candidates fail range validation, flag the invalid attempt
    let firstInvalid = null;
    for (const c of candidates) {
        const chk = geoSyncService.validateCoordinates(c.lat, c.lon);
        if (chk.valid) {
            return {
                found: true,
                valid: true,
                coordinates: { latitude: roundCoord(chk.latitude), longitude: roundCoord(chk.longitude) },
                rawMatch: c.rawMatch,
                format: c.format,
                reason: null
            };
        }
        if (!firstInvalid) {
            firstInvalid = { rawMatch: c.rawMatch, format: c.format, reason: chk.reason };
        }
    }

    return {
        found: true,
        valid: false,
        coordinates: null,
        rawMatch: firstInvalid.rawMatch,
        format: firstInvalid.format,
        reason: firstInvalid.reason
    };
}

/**
 * Checks whether an LLM-proposed coordinate pair genuinely appears in the report text
 * and passes strict coordinate range validation (anti-hallucination guard).
 */
function verifyLlmProposedCoordinates(llmLat, llmLon, rawText) {
    if (llmLat === null || llmLat === undefined || llmLon === null || llmLon === undefined) {
        return { accepted: false, reason: 'No coordinates proposed by LLM' };
    }
    const chk = geoSyncService.validateCoordinates(llmLat, llmLon);
    if (!chk.valid) {
        return { accepted: false, reason: `LLM coordinates failed range validation: ${chk.reason}` };
    }
    const text = String(rawText || '');
    const latStr = String(llmLat).trim();
    const lonStr = String(llmLon).trim();
    const latPrefix = String(Math.abs(chk.latitude)).slice(0, 5);
    const lonPrefix = String(Math.abs(chk.longitude)).slice(0, 5);

    const latInText = text.includes(latStr) || (latPrefix.length >= 4 && text.includes(latPrefix));
    const lonInText = text.includes(lonStr) || (lonPrefix.length >= 4 && text.includes(lonPrefix));
    if (!latInText || !lonInText) {
        return { accepted: false, reason: 'Rejected ungrounded LLM coordinates not present in report text' };
    }

    return {
        accepted: true,
        coordinates: { latitude: roundCoord(chk.latitude), longitude: roundCoord(chk.longitude) }
    };
}

/**
 * Checks if a named location string is too vague/ambiguous to geocode reliably.
 */
function isAmbiguousLocationName(locationText) {
    const s = String(locationText || '').trim();
    if (!s || s.length < 3) return true;
    if (AMBIGUOUS_LOCATION_RE.test(s)) return true;
    if (AMBIGUOUS_PHRASE_RE.test(s) && !s.includes(',')) return true;
    return false;
}

/**
 * Resolves a named location (e.g., "Madikeri, Kodagu" or "Hojai, Assam") using
 * OpenStreetMap Nominatim geocoding when explicit coordinates are absent.
 *
 * Guarantees:
 *   - NEVER fabricates coordinates on network failure, timeout, empty result, or offline mode.
 *   - Flags ambiguous multi-match results or low-precision country-only matches for admin confirmation.
 *   - Always marks geocoded results as `requiresAdminConfirmation: true` (never falsely claiming
 *     verified exact GPS coordinates from a text place name).
 */
async function geocodeNamedLocation(locationText, {
    fetchImpl = global.fetch,
    forceOffline = false,
    timeoutMs = GEOCODE_TIMEOUT_MS,
    countryCodes = 'in',
    bypassCache = false
} = {}) {
    const query = String(locationText || '').trim();
    if (!query || isAmbiguousLocationName(query)) {
        return {
            resolved: false,
            status: 'ambiguous_or_missing_location_name',
            coordinates: null,
            requiresAdminConfirmation: true,
            reason: query ? `Location "${query}" is too ambiguous to geocode reliably` : 'No named location available for geocoding'
        };
    }

    if (forceOffline) {
        return {
            resolved: false,
            status: 'offline_geocoding_skipped',
            coordinates: null,
            requiresAdminConfirmation: true,
            reason: 'Offline mode active; online geocoding skipped'
        };
    }

    const cacheKey = `${query.toLowerCase()}|${countryCodes || ''}`;
    if (!bypassCache && geocodeCache.has(cacheKey)) {
        const cached = geocodeCache.get(cacheKey);
        if (Date.now() - cached.ts < GEOCODE_CACHE_TTL_MS) {
            return { ...cached.result, fromCache: true };
        }
        geocodeCache.delete(cacheKey);
    }

    const baseUrl = (process.env.GEOCODER_URL || DEFAULT_NOMINATIM_URL).trim();
    const url = new URL(baseUrl);
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '3');
    url.searchParams.set('addressdetails', '1');
    if (countryCodes) url.searchParams.set('countrycodes', countryCodes);

    try {
        const res = await fetchImpl(url.toString(), {
            method: 'GET',
            headers: {
                Accept: 'application/json',
                'User-Agent': 'ReliefX-Disaster-Relief-Assistance/1.0 (Emergency Geospatial Coordinator)'
            },
            signal: AbortSignal.timeout(timeoutMs)
        });

        if (!res.ok) {
            return {
                resolved: false,
                status: 'geocoder_http_error',
                coordinates: null,
                requiresAdminConfirmation: true,
                reason: `Geocoding service returned HTTP ${res.status}`
            };
        }

        const results = await res.json();
        if (!Array.isArray(results) || results.length === 0) {
            const failRes = {
                resolved: false,
                status: 'location_not_found',
                coordinates: null,
                requiresAdminConfirmation: true,
                reason: `Geocoder returned no matching places for "${query}"`
            };
            geocodeCache.set(cacheKey, { ts: Date.now(), result: failRes });
            return failRes;
        }

        // Validate candidate coordinates strictly
        const validCandidates = [];
        for (const item of results) {
            const chk = geoSyncService.validateCoordinates(item?.lat, item?.lon);
            if (chk.valid) {
                validCandidates.push({
                    latitude: roundCoord(chk.latitude),
                    longitude: roundCoord(chk.longitude),
                    displayName: item.display_name || query,
                    placeClass: item.class || item.category || null,
                    placeType: item.type || item.addresstype || null,
                    importance: Number(item.importance || 0),
                    osmType: item.osm_type || null,
                    osmId: item.osm_id ? `${item.osm_type || 'node'}/${item.osm_id}` : null
                });
            }
        }

        if (validCandidates.length === 0) {
            return {
                resolved: false,
                status: 'invalid_geocoder_coordinates',
                coordinates: null,
                requiresAdminConfirmation: true,
                reason: 'Geocoder results failed coordinate range validation'
            };
        }

        const top = validCandidates[0];

        // Reject overly coarse country/continent-only matches
        if (['country', 'continent'].includes(String(top.placeType || '').toLowerCase())) {
            return {
                resolved: false,
                status: 'location_too_coarse',
                coordinates: null,
                requiresAdminConfirmation: true,
                reason: `Geocoded match "${top.displayName}" is too broad (${top.placeType}); administrator confirmation required`
            };
        }

        // Detect conflicting ambiguous matches (> 60 km apart with nearly equal importance)
        let ambiguousCandidates = false;
        if (validCandidates.length >= 2) {
            const second = validCandidates[1];
            const distM = impactService.computeSphericalDistanceMeters(
                top.longitude, top.latitude, second.longitude, second.latitude
            );
            const impDiff = Math.abs(top.importance - second.importance);
            if (distM > 60000 && impDiff < 0.08 && !query.includes(',')) {
                ambiguousCandidates = true;
            }
        }

        if (ambiguousCandidates) {
            return {
                resolved: false,
                status: 'ambiguous_geocoding_match',
                coordinates: null,
                candidates: validCandidates.slice(0, 3).map(c => ({
                    displayName: c.displayName,
                    latitude: c.latitude,
                    longitude: c.longitude
                })),
                requiresAdminConfirmation: true,
                reason: `Multiple distant places matched "${query}" (${validCandidates[0].displayName} vs ${validCandidates[1].displayName}); administrator confirmation required`
            };
        }

        const okRes = {
            resolved: true,
            status: 'geocoded_named_location',
            source: 'osm_nominatim_geocoder',
            coordinates: { latitude: top.latitude, longitude: top.longitude },
            displayName: top.displayName,
            placeType: top.placeType,
            osmId: top.osmId,
            attribution: '© OpenStreetMap contributors (Nominatim)',
            requiresAdminConfirmation: true,
            reason: null
        };
        geocodeCache.set(cacheKey, { ts: Date.now(), result: okRes });
        return okRes;
    } catch (err) {
        return {
            resolved: false,
            status: 'geocoder_unavailable',
            coordinates: null,
            requiresAdminConfirmation: true,
            reason: `Geocoding unavailable: ${String(err.message || err).slice(0, 180)}`
        };
    }
}

/**
 * Unified Emergency Location Resolution Pipeline:
 *   Priority 1: Valid explicit coordinates supplied via intake form / admin update
 *   Priority 2: Valid explicit coordinates extracted directly from emergency description text
 *   Priority 3: Online geocoding of non-ambiguous named location (flagged for admin confirmation)
 *   Fallback:   No coordinates (NEVER fabricated) — flagged for administrator confirmation
 */
async function resolveEmergencyLocation({
    rawText = '',
    explicitLocationText = null,
    explicitCoordinates = null,
    llmLocationText = null,
    llmCoordinates = null,
    forceOffline = false,
    enableGeocoding = true,
    fetchImpl = global.fetch
} = {}) {
    // Determine best named location text (never fabricating from thin air)
    let locationText = explicitLocationText ? String(explicitLocationText).trim() : null;
    if (!locationText && rawText) {
        locationText = extractLocationNameFromText(rawText);
    }
    if (!locationText && llmLocationText && String(llmLocationText).trim()) {
        const cand = String(llmLocationText).trim();
        if (String(rawText).toLowerCase().includes(cand.toLowerCase().slice(0, 6))) {
            locationText = cand;
        }
    }

    const ambiguousName = isAmbiguousLocationName(locationText);
    const textExtract = extractCoordinatesFromText(rawText);

    // Priority 1: Admin / Form-supplied coordinates
    if (explicitCoordinates && explicitCoordinates.latitude !== undefined && explicitCoordinates.latitude !== null &&
        explicitCoordinates.longitude !== undefined && explicitCoordinates.longitude !== null) {
        const chk = geoSyncService.validateCoordinates(explicitCoordinates.latitude, explicitCoordinates.longitude);
        if (chk.valid) {
            return {
                text: locationText,
                coordinates: { latitude: roundCoord(chk.latitude), longitude: roundCoord(chk.longitude) },
                coordinateSource: 'form_or_admin_verified',
                coordinateFormat: 'explicit_fields',
                rawCoordinateMatch: null,
                ambiguous: false,
                verified: true,
                requiresAdminConfirmation: false,
                invalidCoordinatesWarning: null,
                geocoding: null
            };
        }
    }

    // Priority 2: Explicit coordinates extracted directly from the emergency description text
    if (textExtract.found && textExtract.valid) {
        return {
            text: locationText,
            coordinates: textExtract.coordinates,
            coordinateSource: 'extracted_from_text',
            coordinateFormat: textExtract.format,
            rawCoordinateMatch: textExtract.rawMatch,
            ambiguous: false,
            verified: true,
            requiresAdminConfirmation: false,
            invalidCoordinatesWarning: null,
            geocoding: null
        };
    }

    // Priority 2B: LLM-extracted coordinates ONLY if grounded in rawText and valid
    if (llmCoordinates && llmCoordinates.latitude !== undefined && llmCoordinates.longitude !== undefined) {
        const llmChk = verifyLlmProposedCoordinates(llmCoordinates.latitude, llmCoordinates.longitude, rawText);
        if (llmChk.accepted) {
            return {
                text: locationText,
                coordinates: llmChk.coordinates,
                coordinateSource: 'extracted_from_text',
                coordinateFormat: 'llm_grounded_text',
                rawCoordinateMatch: `${llmCoordinates.latitude}, ${llmCoordinates.longitude}`,
                ambiguous: false,
                verified: true,
                requiresAdminConfirmation: false,
                invalidCoordinatesWarning: null,
                geocoding: null
            };
        }
    }

    // If invalid/out-of-range coordinates were explicitly typed in the report, capture the warning!
    const invalidCoordinatesWarning = (textExtract.found && !textExtract.valid)
        ? `Invalid coordinates detected in description ("${textExtract.rawMatch}"): ${textExtract.reason}`
        : null;

    // Priority 3: Geocode named location when coordinates are absent (and not invalid in text)
    let geocoding = null;
    if (enableGeocoding && !invalidCoordinatesWarning && locationText && !ambiguousName) {
        geocoding = await geocodeNamedLocation(locationText, {
            fetchImpl,
            forceOffline
        });

        if (geocoding.resolved && geocoding.coordinates) {
            return {
                text: locationText,
                coordinates: geocoding.coordinates,
                coordinateSource: 'geocoded_named_location',
                coordinateFormat: 'osm_nominatim',
                rawCoordinateMatch: null,
                ambiguous: false,
                verified: false,
                requiresAdminConfirmation: true,
                invalidCoordinatesWarning: null,
                geocoding: {
                    status: geocoding.status,
                    source: geocoding.source,
                    displayName: geocoding.displayName,
                    placeType: geocoding.placeType,
                    osmId: geocoding.osmId,
                    attribution: geocoding.attribution
                }
            };
        }
    }

    // Fallback: Could not resolve reliable coordinates — NEVER invent coordinates!
    return {
        text: locationText,
        coordinates: null,
        coordinateSource: invalidCoordinatesWarning ? 'invalid_in_text' : 'unresolved',
        coordinateFormat: textExtract.format || null,
        rawCoordinateMatch: textExtract.rawMatch || null,
        ambiguous: ambiguousName,
        verified: false,
        requiresAdminConfirmation: true,
        invalidCoordinatesWarning,
        geocoding: geocoding ? {
            status: geocoding.status,
            reason: geocoding.reason,
            candidates: geocoding.candidates || null
        } : null
    };
}

function clearGeocodeCache() {
    geocodeCache.clear();
}

module.exports = {
    extractLocationNameFromText,
    extractCoordinatesFromText,
    verifyLlmProposedCoordinates,
    isAmbiguousLocationName,
    geocodeNamedLocation,
    resolveEmergencyLocation,
    clearGeocodeCache
};
