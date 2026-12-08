/**
 * =============================================================================
 * RELIEFX — REAL FACILITY DISCOVERY & GEOGRAPHIC DISTANCE SERVICE
 * Source: OpenStreetMap (Overpass API) + Manual OSM JSON/GeoJSON/CSV Import
 * License: ODbL — © OpenStreetMap contributors (https://www.openstreetmap.org/copyright)
 *
 * Critical Integrity Rules:
 *   - NEVER invents bed capacity, occupancy, or medical operating status from OSM.
 *   - Straight-line Haversine distance is explicitly labeled as NOT road travel distance.
 *   - Coordinates are stored ONLY when supplied by OSM/external source or authorized admin.
 *   - Caches Overpass responses & uses multi-mirror fallback with graceful failure logging.
 * =============================================================================
 */

const { sanitizeText, parseCoordinate, parseCsvText } = require('./disasterIngestionService');

const DEFAULT_OVERPASS_ENDPOINTS = [
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter'
];

function getConfiguredOverpassEndpoints() {
    const customList = [];
    if (process.env.OVERPASS_API_URLS) {
        process.env.OVERPASS_API_URLS.split(',').map(s => s.trim()).filter(Boolean).forEach(u => customList.push(u));
    }
    if (process.env.OVERPASS_API_URL && process.env.OVERPASS_API_URL.trim()) {
        customList.push(process.env.OVERPASS_API_URL.trim());
    }
    const merged = [...customList, ...DEFAULT_OVERPASS_ENDPOINTS];
    return Array.from(new Set(merged));
}

const facilityCache = new Map(); // cacheKey -> { ts, records, endpoint }
const CACHE_TTL_MS = 10 * 60 * 1000;
const OVERPASS_TIMEOUT_MS = 22000;

/**
 * Computes straight-line (great-circle) Haversine distance in kilometers.
 * NOTE: Straight-line distance is NOT actual road travel distance.
 */
function haversineDistanceKm(lat1, lon1, lat2, lon2) {
    const a1 = Number(lat1), o1 = Number(lon1), a2 = Number(lat2), o2 = Number(lon2);
    if (![a1, o1, a2, o2].every(Number.isFinite)) return null;
    const R = 6371;
    const toRad = deg => (deg * Math.PI) / 180;
    const dLat = toRad(a2 - a1);
    const dLon = toRad(o2 - o1);
    const s = Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a1)) * Math.cos(toRad(a2)) * Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
    return Number((R * c).toFixed(2));
}

function mapOsmFacilityType(tags = {}, fallbackType = null) {
    if (fallbackType && ['hospital', 'clinic', 'shelter', 'emergency_facility'].includes(fallbackType)) {
        return fallbackType;
    }
    const amenity = String(tags.amenity || '').toLowerCase();
    const emergency = String(tags.emergency || '').toLowerCase();
    const healthcare = String(tags.healthcare || '').toLowerCase();
    if (amenity === 'hospital' || healthcare === 'hospital') return 'hospital';
    if (amenity === 'clinic' || healthcare === 'clinic' || healthcare === 'centre') return 'clinic';
    if (amenity === 'shelter' || amenity === 'community_centre' || emergency === 'shelter' || tags.social_facility === 'shelter') return 'shelter';
    return 'emergency_facility';
}

function buildAddressFromTags(tags = {}) {
    const parts = [
        tags['addr:housenumber'],
        tags['addr:street'],
        tags['addr:suburb'],
        tags['addr:city'] || tags['addr:district'],
        tags['addr:state'],
        tags['addr:postcode']
    ].filter(Boolean);
    return sanitizeText(tags['addr:full'] || parts.join(', '), 255);
}

function normalizeFacilityRecord(raw, defaults = {}) {
    const tags = raw.tags || {};
    const name = sanitizeText(raw.facility_name || raw.name || tags.name, 180);
    if (!name) {
        throw new Error('Facility record is missing a name');
    }

    const lat = parseCoordinate(raw.latitude ?? raw.lat ?? raw.center?.lat, -90, 90);
    const lon = parseCoordinate(raw.longitude ?? raw.lon ?? raw.lng ?? raw.center?.lon, -180, 180);
    if (lat === null || lon === null) {
        throw new Error(`Facility '${name}' is missing valid latitude/longitude coordinates`);
    }

    const osmTypeRaw = String(raw.osm_type || raw.type || 'external').toLowerCase();
    const osm_type = ['node', 'way', 'relation', 'external'].includes(osmTypeRaw) ? osmTypeRaw : 'external';
    const osm_id = sanitizeText(raw.osm_id || raw.id || `${name.toLowerCase().slice(0, 24)}_${lat}_${lon}`, 64);
    const facility_type = mapOsmFacilityType(tags, raw.facility_type ? String(raw.facility_type).toLowerCase() : null);
    const address = sanitizeText(raw.address || buildAddressFromTags(tags), 255);
    const locality = sanitizeText(raw.locality || tags['addr:city'] || tags['addr:district'] || tags['addr:suburb'] || defaults.locality, 150);
    const source_name = sanitizeText(raw.source_name || defaults.source_name || 'OpenStreetMap (Overpass API)', 120);
    const source_url = sanitizeText(
        raw.source_url || (osm_type !== 'external' && /^\d+$/.test(osm_id) ? `https://www.openstreetmap.org/${osm_type}/${osm_id}` : defaults.source_url),
        500
    );
    const source_license = sanitizeText(raw.source_license || defaults.source_license || 'ODbL — © OpenStreetMap contributors', 160);

    return {
        osm_id,
        osm_type,
        source_name,
        source_url,
        source_license,
        facility_name: name,
        facility_type,
        latitude: lat,
        longitude: lon,
        address,
        locality
    };
}

function buildBoundingBox(lat, lon, radiusMeters) {
    const radiusKm = radiusMeters / 1000;
    const dLat = radiusKm / 111.32;
    const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 0.1);
    const dLon = radiusKm / (111.32 * cosLat);
    const south = Math.max(-89.9, lat - dLat).toFixed(5);
    const north = Math.min(89.9, lat + dLat).toFixed(5);
    const west = Math.max(-179.9, lon - dLon).toFixed(5);
    const east = Math.min(179.9, lon + dLon).toFixed(5);
    return `${south},${west},${north},${east}`;
}

function buildOverpassQuery(lat, lon, radiusMeters, lightweight = false) {
    const safeRadius = Math.min(Math.max(parseInt(radiusMeters, 10) || 5000, 500), 25000);
    const bbox = buildBoundingBox(lat, lon, safeRadius);
    if (lightweight) {
        return `[out:json][timeout:15];nwr["amenity"="hospital"](${bbox});out center 25;`;
    }
    // Single-index lookup (nodes, ways & relations) for hospitals, clinics, shelters & community halls
    return `[out:json][timeout:15];nwr["amenity"~"^(hospital|clinic|shelter|community_centre)$"](${bbox});out center 40;`;
}

function extractGeoJsonPoint(geometry) {
    if (!geometry || !geometry.type || !geometry.coordinates) return { lat: null, lon: null };
    if (geometry.type === 'Point' && Array.isArray(geometry.coordinates) && geometry.coordinates.length >= 2) {
        return { lon: geometry.coordinates[0], lat: geometry.coordinates[1] };
    }
    // Compute exterior ring centroid for Polygon / MultiPolygon OSM building footprints
    let ring = null;
    if (geometry.type === 'Polygon' && Array.isArray(geometry.coordinates[0])) {
        ring = geometry.coordinates[0];
    } else if (geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates[0]?.[0])) {
        ring = geometry.coordinates[0][0];
    }
    if (ring && ring.length > 0) {
        let sumLon = 0, sumLat = 0, count = 0;
        for (const pt of ring) {
            if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1]))) {
                sumLon += Number(pt[0]);
                sumLat += Number(pt[1]);
                count++;
            }
        }
        if (count > 0) {
            return { lon: Number((sumLon / count).toFixed(6)), lat: Number((sumLat / count).toFixed(6)) };
        }
    }
    return { lat: null, lon: null };
}

async function fetchOsmFacilitiesOverpass({ latitude, longitude, radiusKm = 5, bypassCache = false }, fetchImpl = global.fetch) {
    const lat = parseCoordinate(latitude, -90, 90);
    const lon = parseCoordinate(longitude, -180, 180);
    if (lat === null || lon === null) {
        throw new Error('Valid latitude and longitude are required for Overpass facility discovery');
    }
    const radiusMeters = Math.min(Math.max(Math.round(Number(radiusKm) * 1000) || 5000, 500), 25000);
    const maxRadiusKm = radiusMeters / 1000;
    const cacheKey = `${lat.toFixed(3)}|${lon.toFixed(3)}|${radiusMeters}`;

    if (!bypassCache && facilityCache.has(cacheKey)) {
        const cached = facilityCache.get(cacheKey);
        if (Date.now() - cached.ts < CACHE_TTL_MS) {
            return { records: cached.records, fromCache: true, endpoint: cached.endpoint };
        }
    }

    const primaryQuery = buildOverpassQuery(lat, lon, radiusMeters, false);
    const fallbackQuery = buildOverpassQuery(lat, lon, radiusMeters, true);
    const endpoints = getConfiguredOverpassEndpoints();
    const attemptErrors = [];

    const executeQueryOnEndpoint = async (endpoint, queryStr) => {
        const response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'Accept': 'application/json',
                'User-Agent': 'ReliefX-Disaster-Management-Academic-Prototype/1.0'
            },
            body: 'data=' + encodeURIComponent(queryStr),
            signal: AbortSignal.timeout(OVERPASS_TIMEOUT_MS)
        });

        if (!response.ok) {
            return { ok: false, status: response.status, reason: `HTTP ${response.status}` };
        }

        const rawText = await response.text();
        const trimmed = rawText.trim();
        if (!trimmed.startsWith('{')) {
            const errMatch = trimmed.match(/<strong[^>]*>Error<\/strong>:\s*([^<]+)/i);
            const reason = errMatch ? errMatch[1].trim() : 'returned non-JSON response (server error page)';
            return { ok: false, status: response.status, reason };
        }

        const payload = JSON.parse(trimmed);
        if (payload.remark && (!Array.isArray(payload.elements) || payload.elements.length === 0)) {
            return { ok: false, status: response.status, reason: `Overpass remark (${payload.remark})` };
        }

        return { ok: true, elements: Array.isArray(payload.elements) ? payload.elements : [] };
    };

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    for (const endpoint of endpoints) {
        try {
            let outcome = await executeQueryOnEndpoint(endpoint, primaryQuery);
            // Polite backoff retry on transient capacity/timeout responses (502/504/429)
            if (!outcome.ok && (outcome.status === 504 || outcome.status === 502 || outcome.status === 429)) {
                await sleep(1500);
                outcome = await executeQueryOnEndpoint(endpoint, fallbackQuery);
            }
            if (!outcome.ok) {
                attemptErrors.push(`${endpoint}: ${outcome.reason}`);
                continue;
            }

            const namedWithinRadius = outcome.elements.filter(el => {
                if (!el.tags || !el.tags.name) return false;
                const elLat = parseCoordinate(el.lat ?? el.center?.lat, -90, 90);
                const elLon = parseCoordinate(el.lon ?? el.center?.lon, -180, 180);
                if (elLat === null || elLon === null) return false;
                const d = haversineDistanceKm(lat, lon, elLat, elLon);
                return d !== null && d <= maxRadiusKm;
            });

            facilityCache.set(cacheKey, { ts: Date.now(), records: namedWithinRadius, endpoint });
            return { records: namedWithinRadius, fromCache: false, endpoint };
        } catch (err) {
            const detail = err.cause && (err.cause.code || err.cause.message)
                ? `${err.message} (${err.cause.code || err.cause.message})`
                : err.message;
            attemptErrors.push(`${endpoint}: ${detail}`);
        }
    }

    throw new Error(
        `OpenStreetMap Overpass API is currently unavailable across ${endpoints.length} endpoints (${attemptErrors.join(' | ')}). ` +
        'You can retry shortly or use Manual OSM JSON/GeoJSON/CSV Facility Import.'
    );
}

async function persistFacilitiesImport(db, { sourceName, importMode, rawRecords, defaults = {}, triggeredBy = null, externalError = null }) {
    const [runRes] = await db.query(
        'INSERT INTO data_import_runs (source_name, import_mode, status, records_fetched, triggered_by) VALUES (?, ?, ?, ?, ?)',
        [sanitizeText(sourceName, 120) || 'OpenStreetMap Facilities', importMode, 'Running', Array.isArray(rawRecords) ? rawRecords.length : 0, triggeredBy]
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
            const norm = normalizeFacilityRecord(raw, defaults);
            const [existing] = await db.query(
                'SELECT ext_facility_id FROM external_facilities WHERE osm_type = ? AND osm_id = ?',
                [norm.osm_type, norm.osm_id]
            );
            if (existing.length > 0) {
                duplicate++;
                continue;
            }
            const [ins] = await db.query(
                `INSERT INTO external_facilities (
                    import_run_id, osm_id, osm_type, source_name, source_url, source_license,
                    facility_name, facility_type, latitude, longitude, address, locality, verification_status
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Unverified')`,
                [
                    runId, norm.osm_id, norm.osm_type, norm.source_name, norm.source_url, norm.source_license,
                    norm.facility_name, norm.facility_type, norm.latitude, norm.longitude, norm.address, norm.locality
                ]
            );
            inserted++;
            insertedIds.push(ins.insertId);
        } catch (err) {
            if (err && err.code === 'ER_DUP_ENTRY') {
                duplicate++;
            } else {
                failed++;
                errors.push(err.message);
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
        attribution: '© OpenStreetMap contributors (ODbL)',
        errors: errors.slice(0, 5)
    };
}

async function discoverOsmFacilities(db, { latitude, longitude, radiusKm, locality, bypassCache, triggeredBy }, fetchImpl = global.fetch) {
    try {
        const fetched = await fetchOsmFacilitiesOverpass({ latitude, longitude, radiusKm, bypassCache }, fetchImpl);
        const result = await persistFacilitiesImport(db, {
            sourceName: 'OpenStreetMap (Overpass API)',
            importMode: 'API',
            rawRecords: fetched.records,
            defaults: {
                source_name: 'OpenStreetMap (Overpass API)',
                source_license: 'ODbL — © OpenStreetMap contributors',
                locality
            },
            triggeredBy
        });
        result.from_cache = Boolean(fetched.fromCache);
        result.overpass_endpoint = fetched.endpoint || null;
        return result;
    } catch (err) {
        return persistFacilitiesImport(db, {
            sourceName: 'OpenStreetMap (Overpass API)',
            importMode: 'API',
            rawRecords: [],
            triggeredBy,
            externalError: err.message
        });
    }
}

async function importManualFacilities(db, { format, content, source_name, source_license, triggeredBy }) {
    const fmt = String(format || 'json').toLowerCase().trim();
    const importMode = fmt === 'csv' ? 'Manual CSV' : 'Manual JSON';
    const defaults = {
        source_name: sanitizeText(source_name, 120) || 'OpenStreetMap (Manual Export)',
        source_license: sanitizeText(source_license, 160) || 'ODbL — © OpenStreetMap contributors'
    };

    let rawRecords = [];
    try {
        if (fmt === 'csv') {
            rawRecords = parseCsvText(typeof content === 'string' ? content : '');
        } else {
            const parsed = typeof content === 'string' ? JSON.parse(content) : content;
            if (Array.isArray(parsed)) {
                rawRecords = parsed;
            } else if (Array.isArray(parsed?.elements)) {
                rawRecords = parsed.elements;
            } else if (Array.isArray(parsed?.features)) {
                // Support standard GeoJSON FeatureCollection (Point, Polygon & MultiPolygon footprints)
                rawRecords = parsed.features.map(f => {
                    const pt = extractGeoJsonPoint(f.geometry);
                    return {
                        osm_id: f.id || f.properties?.osm_id || f.properties?.id,
                        osm_type: f.properties?.osm_type || 'external',
                        facility_name: f.properties?.name || f.properties?.facility_name,
                        facility_type: f.properties?.facility_type || f.properties?.amenity || f.properties?.emergency,
                        longitude: pt.lon,
                        latitude: pt.lat,
                        address: f.properties?.address || f.properties?.['addr:full'],
                        locality: f.properties?.locality || f.properties?.['addr:city'],
                        tags: f.properties || {}
                    };
                });
            } else {
                rawRecords = [parsed];
            }
        }
        if (rawRecords.length === 0) throw new Error('No facility records found in payload');
    } catch (parseErr) {
        return persistFacilitiesImport(db, {
            sourceName: defaults.source_name,
            importMode,
            rawRecords: [],
            defaults,
            triggeredBy,
            externalError: `Parse error: ${parseErr.message}`
        });
    }

    return persistFacilitiesImport(db, {
        sourceName: defaults.source_name,
        importMode,
        rawRecords,
        defaults,
        triggeredBy
    });
}

/**
 * Verifies an imported external facility and optionally promotes it into
 * ReliefX's existing `hospitals` or `shelters` tables.
 * Operational capacity/occupancy are NEVER invented from OSM; admin enters them explicitly.
 */
async function verifyAndPromoteFacility(db, extFacilityId, payload, adminUserId) {
    const decision = String(payload.verification_status || 'Verified').trim();
    if (!['Verified', 'Rejected', 'Unverified'].includes(decision)) {
        const err = new Error('verification_status must be Verified, Rejected, or Unverified');
        err.statusCode = 400;
        throw err;
    }

    const [rows] = await db.query('SELECT * FROM external_facilities WHERE ext_facility_id = ?', [extFacilityId]);
    if (rows.length === 0) {
        const err = new Error('External facility not found');
        err.statusCode = 404;
        throw err;
    }
    const fac = rows[0];
    let promotedHospitalId = fac.promoted_hospital_id;
    let promotedShelterId = fac.promoted_shelter_id;

    if (decision === 'Verified' && payload.promote_to) {
        const target = String(payload.promote_to).toLowerCase();
        const phone = sanitizeText(payload.phone, 20) || 'Admin Pending';
        const contactPerson = sanitizeText(payload.contact_person, 100) || null;
        const email = sanitizeText(payload.email, 100) || null;
        // Never invent capacity/occupancy; require explicit admin input or default to 0 (unassessed)
        const capacity = payload.capacity !== undefined && payload.capacity !== '' ? Number(payload.capacity) : 0;
        const currentOccupancy = payload.current_occupancy !== undefined && payload.current_occupancy !== '' ? Number(payload.current_occupancy) : 0;

        if (!Number.isFinite(capacity) || capacity < 0 || !Number.isFinite(currentOccupancy) || currentOccupancy < 0) {
            const err = new Error('Operational capacity and occupancy must be non-negative numbers');
            err.statusCode = 400;
            throw err;
        }
        if (currentOccupancy > capacity) {
            const err = new Error('Current occupancy cannot exceed total capacity');
            err.statusCode = 400;
            throw err;
        }

        const locText = sanitizeText(fac.address || fac.locality || `${fac.latitude}, ${fac.longitude}`, 150);

        if (target === 'hospital' && !promotedHospitalId) {
            const [ins] = await db.query(
                'INSERT INTO hospitals (name, capacity, current_occupancy, contact_person, phone, email, location, latitude, longitude, osm_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [fac.facility_name, capacity, currentOccupancy, contactPerson, phone, email, locText, fac.latitude, fac.longitude, `${fac.osm_type}/${fac.osm_id}`]
            );
            promotedHospitalId = ins.insertId;
        } else if (target === 'shelter' && !promotedShelterId) {
            const [ins] = await db.query(
                'INSERT INTO shelters (name, capacity, current_occupancy, contact_person, phone, email, address, latitude, longitude, osm_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [fac.facility_name, capacity, currentOccupancy, contactPerson, phone, email, locText, fac.latitude, fac.longitude, `${fac.osm_type}/${fac.osm_id}`]
            );
            promotedShelterId = ins.insertId;
        }
    }

    await db.query(
        `UPDATE external_facilities
         SET verification_status = ?, promoted_hospital_id = ?, promoted_shelter_id = ?,
             verified_by = ?, verified_at = NOW(), notes = COALESCE(?, notes)
         WHERE ext_facility_id = ?`,
        [decision, promotedHospitalId, promotedShelterId, adminUserId, sanitizeText(payload.notes, 500), extFacilityId]
    );

    try {
        await db.query(
            'INSERT INTO operation_audit_logs (entity_type, entity_id, action, actor_user_id, details) VALUES (?, ?, ?, ?, ?)',
            [
                'external_facility',
                extFacilityId,
                `facility_${decision.toLowerCase()}`,
                adminUserId,
                `Facility '${fac.facility_name}' marked ${decision}${promotedHospitalId ? ' (linked Hospital #' + promotedHospitalId + ')' : ''}${promotedShelterId ? ' (linked Shelter #' + promotedShelterId + ')' : ''}`
            ]
        );
    } catch (e) {}

    return {
        ext_facility_id: Number(extFacilityId),
        verification_status: decision,
        promoted_hospital_id: promotedHospitalId,
        promoted_shelter_id: promotedShelterId
    };
}

/**
 * Finds nearby verified ReliefX hospitals, shelters, relief centres, and verified external facilities
 * using straight-line Haversine distance.
 */
async function findNearbyFacilities(db, { latitude, longitude, radiusKm = 50 }) {
    const lat = parseCoordinate(latitude, -90, 90);
    const lon = parseCoordinate(longitude, -180, 180);
    if (lat === null || lon === null) {
        const err = new Error('Valid latitude and longitude are required for nearby discovery');
        err.statusCode = 400;
        throw err;
    }
    const maxKm = Math.min(Math.max(Number(radiusKm) || 50, 1), 500);

    const [hospitals] = await db.query(
        'SELECT hospital_id AS id, name, capacity, current_occupancy, phone, location AS address, latitude, longitude, osm_id FROM hospitals WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
    );
    const [shelters] = await db.query(
        'SELECT shelter_id AS id, name, capacity, current_occupancy, phone, address, latitude, longitude, osm_id FROM shelters WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
    );
    const [centers] = await db.query(
        'SELECT id, center_name AS name, location AS address, latitude, longitude FROM relief_centers WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
    );
    const [extFacs] = await db.query(
        `SELECT ext_facility_id AS id, facility_name AS name, facility_type, address, locality, latitude, longitude, osm_id, source_name, source_license, verification_status, imported_at
         FROM external_facilities
         WHERE verification_status = 'Verified' AND promoted_hospital_id IS NULL AND promoted_shelter_id IS NULL`
    );

    const results = [];
    const pushIfWithin = (item, domain, facilityType, sourceLabel) => {
        const dist = haversineDistanceKm(lat, lon, item.latitude, item.longitude);
        if (dist !== null && dist <= maxKm) {
            results.push({
                domain,
                id: item.id,
                name: item.name,
                facility_type: facilityType,
                address: item.address || item.locality || null,
                latitude: Number(item.latitude),
                longitude: Number(item.longitude),
                distance_km: dist,
                capacity: item.capacity !== undefined ? item.capacity : null,
                current_occupancy: item.current_occupancy !== undefined ? item.current_occupancy : null,
                phone: item.phone || null,
                osm_id: item.osm_id || null,
                source: sourceLabel
            });
        }
    };

    hospitals.forEach(h => pushIfWithin(h, 'hospital', 'hospital', h.osm_id ? 'ReliefX Operational (OSM-verified)' : 'ReliefX Operational'));
    shelters.forEach(s => pushIfWithin(s, 'shelter', 'shelter', s.osm_id ? 'ReliefX Operational (OSM-verified)' : 'ReliefX Operational'));
    centers.forEach(c => pushIfWithin(c, 'relief_center', 'relief_center', 'ReliefX Relief Centre'));
    extFacs.forEach(e => pushIfWithin(e, 'external_verified', e.facility_type, `${e.source_name} (${e.source_license})`));

    results.sort((a, b) => a.distance_km - b.distance_km);

    return {
        origin: { latitude: lat, longitude: lon },
        radius_km: maxKm,
        distance_note: 'Distances are straight-line (Haversine) calculations and do NOT represent actual road travel distance or transit time.',
        attribution: '© OpenStreetMap contributors (ODbL)',
        facilities: results
    };
}

function clearFacilityCache() {
    facilityCache.clear();
}

module.exports = {
    haversineDistanceKm,
    buildOverpassQuery,
    extractGeoJsonPoint,
    getConfiguredOverpassEndpoints,
    normalizeFacilityRecord,
    fetchOsmFacilitiesOverpass,
    discoverOsmFacilities,
    importManualFacilities,
    verifyAndPromoteFacility,
    findNearbyFacilities,
    clearFacilityCache
};
