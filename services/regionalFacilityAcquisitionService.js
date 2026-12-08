/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 4C: REGIONAL FACILITY INTELLIGENCE ACQUISITION SERVICE
 *
 * Derives bounded geographic acquisition regions directly from stored
 * MongoDB `geo_hazard_zones` geometries (Polygon / MultiPolygon), queries
 * the public OpenStreetMap Overpass API for genuine regional facilities
 * (hospitals, clinics, healthcare centres, shelters, emergency facilities),
 * deduplicates and persists eligible records into MySQL `external_facilities`
 * (source of truth, strictly `Unverified`), and synchronizes them into
 * MongoDB `geo_facilities` via `services/geoFacilitySyncService.js`.
 *
 * Safeguards:
 *   - Supports `dryRun: true` (zero writes to MySQL or MongoDB).
 *   - Enforces configurable `maxRecords` and `maxQueryTiles` caps.
 *   - Never fabricates coordinates, names, capacity, occupancy, or status.
 *   - Every newly acquired record stays `verificationStatus: "Unverified"`
 *     and `isOperational: false`.
 *   - Never modifies or overwrites existing verified hospitals, shelters,
 *     or external facilities.
 * =============================================================================
 */

const facilityDiscoveryService = require('./facilityDiscoveryService');
const geoFacilitySyncService = require('./geoFacilitySyncService');
const hazardZoneService = require('./hazardZoneService');

const DEFAULT_BUFFER_KM = 25;
const DEFAULT_MAX_TILE_SPAN_KM = 55;
const DEFAULT_MAX_TILES_PER_ZONE = 2;
const DEFAULT_MAX_TOTAL_TILES = 8;
const DEFAULT_MAX_RECORDS = 60;
const DEFAULT_REQUEST_DELAY_MS = 1200;
const DEFAULT_OVERPASS_TIMEOUT_MS = 22000;

const OSM_ATTRIBUTION = '© OpenStreetMap contributors';
const OSM_LICENSE = 'ODbL — © OpenStreetMap contributors';

/**
 * Computes `[minLon, minLat, maxLon, maxLat]` and approximate km dimensions
 * from a validated GeoJSON Polygon or MultiPolygon.
 */
function computeGeometryBbox(geometry) {
    const validated = hazardZoneService.validateHazardGeometry(geometry);
    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;

    const visit = (coords) => {
        if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
            if (coords[0] < minLon) minLon = coords[0];
            if (coords[0] > maxLon) maxLon = coords[0];
            if (coords[1] < minLat) minLat = coords[1];
            if (coords[1] > maxLat) maxLat = coords[1];
        } else if (Array.isArray(coords)) {
            for (const c of coords) visit(c);
        }
    };
    visit(validated.coordinates);

    const midLat = (minLat + maxLat) / 2;
    const cosLat = Math.max(Math.cos((midLat * Math.PI) / 180), 0.1);
    const heightKm = Number(((maxLat - minLat) * 111.32).toFixed(2));
    const widthKm = Number(((maxLon - minLon) * 111.32 * cosLat).toFixed(2));

    return {
        minLon: Number(minLon.toFixed(5)),
        minLat: Number(minLat.toFixed(5)),
        maxLon: Number(maxLon.toFixed(5)),
        maxLat: Number(maxLat.toFixed(5)),
        centerLon: Number(((minLon + maxLon) / 2).toFixed(5)),
        centerLat: Number(((minLat + maxLat) / 2).toFixed(5)),
        widthKm,
        heightKm
    };
}

/**
 * Expands a bounding box by `bufferKm` on all four sides.
 * NOTE: This search buffer is for facility candidate discovery ONLY and is
 * NEVER stored or represented as a hazard boundary.
 */
function expandBboxByKm(bbox, bufferKm = DEFAULT_BUFFER_KM) {
    const safeBuffer = Math.min(Math.max(Number(bufferKm) || 0, 0), 100);
    const midLat = (bbox.minLat + bbox.maxLat) / 2;
    const cosLat = Math.max(Math.cos((midLat * Math.PI) / 180), 0.1);
    const dLat = safeBuffer / 111.32;
    const dLon = safeBuffer / (111.32 * cosLat);

    const minLat = Number(Math.max(-89.9, bbox.minLat - dLat).toFixed(5));
    const maxLat = Number(Math.min(89.9, bbox.maxLat + dLat).toFixed(5));
    const minLon = Number(Math.max(-179.9, bbox.minLon - dLon).toFixed(5));
    const maxLon = Number(Math.min(179.9, bbox.maxLon + dLon).toFixed(5));
    const heightKm = Number(((maxLat - minLat) * 111.32).toFixed(2));
    const widthKm = Number(((maxLon - minLon) * 111.32 * cosLat).toFixed(2));

    return {
        minLon,
        minLat,
        maxLon,
        maxLat,
        centerLon: Number(((minLon + maxLon) / 2).toFixed(5)),
        centerLat: Number(((minLat + maxLat) / 2).toFixed(5)),
        widthKm,
        heightKm,
        bufferKmApplied: safeBuffer
    };
}

/**
 * Splits a buffered bounding box into Overpass-safe bounded tiles (`<= maxTileSpanKm`).
 * For very large hazard polygons (e.g., 800+ km cyclone wind buffers), selects
 * bounded representative sub-tiles around the polygon core instead of issuing
 * hundreds of excessive Overpass requests.
 */
function splitBboxIntoBoundedTiles(bufferedBbox, { maxTileSpanKm = DEFAULT_MAX_TILE_SPAN_KM, maxTilesPerZone = DEFAULT_MAX_TILES_PER_ZONE } = {}) {
    const safeSpan = Math.min(Math.max(Number(maxTileSpanKm) || DEFAULT_MAX_TILE_SPAN_KM, 10), 120);
    const safeMaxTiles = Math.min(Math.max(parseInt(maxTilesPerZone, 10) || DEFAULT_MAX_TILES_PER_ZONE, 1), 9);

    if (bufferedBbox.widthKm <= safeSpan && bufferedBbox.heightKm <= safeSpan) {
        return [{
            minLon: bufferedBbox.minLon,
            minLat: bufferedBbox.minLat,
            maxLon: bufferedBbox.maxLon,
            maxLat: bufferedBbox.maxLat,
            centerLon: bufferedBbox.centerLon,
            centerLat: bufferedBbox.centerLat,
            widthKm: bufferedBbox.widthKm,
            heightKm: bufferedBbox.heightKm,
            subdivided: false
        }];
    }

    const midLat = bufferedBbox.centerLat;
    const cosLat = Math.max(Math.cos((midLat * Math.PI) / 180), 0.1);
    const halfSpanLat = (safeSpan / 2) / 111.32;
    const halfSpanLon = (safeSpan / 2) / (111.32 * cosLat);

    // If moderately large (fits in 2x2 grid), partition evenly; if huge, sample bounded core tiles
    const cols = Math.min(Math.max(Math.ceil(bufferedBbox.widthKm / safeSpan), 1), 2);
    const rows = Math.min(Math.max(Math.ceil(bufferedBbox.heightKm / safeSpan), 1), 2);

    const tiles = [];
    if (bufferedBbox.widthKm <= safeSpan * 2.2 && bufferedBbox.heightKm <= safeSpan * 2.2) {
        const dLon = (bufferedBbox.maxLon - bufferedBbox.minLon) / cols;
        const dLat = (bufferedBbox.maxLat - bufferedBbox.minLat) / rows;
        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                const tMinLon = Number((bufferedBbox.minLon + c * dLon).toFixed(5));
                const tMaxLon = Number((bufferedBbox.minLon + (c + 1) * dLon).toFixed(5));
                const tMinLat = Number((bufferedBbox.minLat + r * dLat).toFixed(5));
                const tMaxLat = Number((bufferedBbox.minLat + (r + 1) * dLat).toFixed(5));
                tiles.push({
                    minLon: tMinLon,
                    minLat: tMinLat,
                    maxLon: tMaxLon,
                    maxLat: tMaxLat,
                    centerLon: Number(((tMinLon + tMaxLon) / 2).toFixed(5)),
                    centerLat: Number(((tMinLat + tMaxLat) / 2).toFixed(5)),
                    widthKm: Number(((tMaxLon - tMinLon) * 111.32 * cosLat).toFixed(2)),
                    heightKm: Number(((tMaxLat - tMinLat) * 111.32).toFixed(2)),
                    subdivided: true
                });
            }
        }
    } else {
        // Oversized regional polygon: derive bounded core tile centered on polygon bbox centroid
        const tMinLon = Number(Math.max(bufferedBbox.minLon, bufferedBbox.centerLon - halfSpanLon).toFixed(5));
        const tMaxLon = Number(Math.min(bufferedBbox.maxLon, bufferedBbox.centerLon + halfSpanLon).toFixed(5));
        const tMinLat = Number(Math.max(bufferedBbox.minLat, bufferedBbox.centerLat - halfSpanLat).toFixed(5));
        const tMaxLat = Number(Math.min(bufferedBbox.maxLat, bufferedBbox.centerLat + halfSpanLat).toFixed(5));
        tiles.push({
            minLon: tMinLon,
            minLat: tMinLat,
            maxLon: tMaxLon,
            maxLat: tMaxLat,
            centerLon: bufferedBbox.centerLon,
            centerLat: bufferedBbox.centerLat,
            widthKm: Number(((tMaxLon - tMinLon) * 111.32 * cosLat).toFixed(2)),
            heightKm: Number(((tMaxLat - tMinLat) * 111.32).toFixed(2)),
            subdivided: true,
            oversizedPolygonCoreSample: true
        });
    }

    return tiles.slice(0, safeMaxTiles);
}

/**
 * Computes intersection-over-minimum-area ratio between two bounding boxes
 * to deduplicate concentric/overlapping hazard query tiles.
 */
function bboxOverlapRatio(a, b) {
    const xOverlap = Math.max(0, Math.min(a.maxLon, b.maxLon) - Math.max(a.minLon, b.minLon));
    const yOverlap = Math.max(0, Math.min(a.maxLat, b.maxLat) - Math.max(a.minLat, b.minLat));
    const interArea = xOverlap * yOverlap;
    if (interArea <= 0) return 0;
    const areaA = Math.max((a.maxLon - a.minLon) * (a.maxLat - a.minLat), 1e-12);
    const areaB = Math.max((b.maxLon - b.minLon) * (b.maxLat - b.minLat), 1e-12);
    return interArea / Math.min(areaA, areaB);
}

/**
 * Derives bounded, deduplicated Overpass acquisition regions strictly from
 * actual stored MongoDB hazard-zone geometries.
 *
 * Prioritizes smaller, sharper hazard footprints first (e.g., observed flood
 * areas and high-intensity seismic contours) before oversized basin/wind zones.
 */
function deriveAcquisitionRegionsFromHazards(hazardZones, options = {}) {
    const bufferKm = options.bufferKm !== undefined ? Number(options.bufferKm) : DEFAULT_BUFFER_KM;
    const maxTileSpanKm = options.maxTileSpanKm || DEFAULT_MAX_TILE_SPAN_KM;
    const maxTilesPerZone = options.maxTilesPerZone || DEFAULT_MAX_TILES_PER_ZONE;
    const maxTotalTiles = Math.min(Math.max(parseInt(options.maxTotalTiles, 10) || DEFAULT_MAX_TOTAL_TILES, 1), 30);

    const eligibleZoneMeta = [];
    const skippedZones = [];

    for (const z of (hazardZones || [])) {
        if (!z || !z.geometry || (z.geometry.type !== 'Polygon' && z.geometry.type !== 'MultiPolygon')) {
            skippedZones.push({ zoneId: z?.zoneId || null, reason: 'Unsupported or missing Polygon/MultiPolygon geometry' });
            continue;
        }
        try {
            const rawBbox = computeGeometryBbox(z.geometry);
            const bufferedBbox = expandBboxByKm(rawBbox, bufferKm);
            eligibleZoneMeta.push({
                zoneId: z.zoneId,
                hazardType: z.hazardType,
                geometryClassification: z.geometryClassification || null,
                sourceEventId: z.source?.externalId || null,
                sourceProvider: z.source?.provider || null,
                sourceRetrievedAt: z.source?.retrievedAt || null,
                country: z.source?.country || null,
                rawBbox,
                bufferedBbox,
                areaScore: rawBbox.widthKm * rawBbox.heightKm
            });
        } catch (err) {
            skippedZones.push({ zoneId: z?.zoneId || null, reason: `Invalid geometry: ${err.message}` });
        }
    }

    // Prioritize compact, localized footprints (observed_extent first, then smallest area)
    eligibleZoneMeta.sort((a, b) => {
        const aObs = a.geometryClassification === 'observed_extent' ? 0 : 1;
        const bObs = b.geometryClassification === 'observed_extent' ? 0 : 1;
        if (aObs !== bObs) return aObs - bObs;
        return a.areaScore - b.areaScore;
    });

    const deduplicatedRegions = [];
    let mergedOverlapTiles = 0;

    for (const zm of eligibleZoneMeta) {
        const tiles = splitBboxIntoBoundedTiles(zm.bufferedBbox, { maxTileSpanKm, maxTilesPerZone });
        for (const tile of tiles) {
            // Check overlap against already-accepted query tiles
            const existingOverlap = deduplicatedRegions.find(r => bboxOverlapRatio(r.bbox, tile) >= 0.45);
            if (existingOverlap) {
                mergedOverlapTiles++;
                if (!existingOverlap.derivedFromZoneIds.includes(zm.zoneId)) {
                    existingOverlap.derivedFromZoneIds.push(zm.zoneId);
                }
                if (zm.sourceEventId && !existingOverlap.derivedFromEventIds.includes(zm.sourceEventId)) {
                    existingOverlap.derivedFromEventIds.push(zm.sourceEventId);
                }
                continue;
            }

            if (deduplicatedRegions.length >= maxTotalTiles) {
                continue;
            }

            deduplicatedRegions.push({
                regionId: `region-${deduplicatedRegions.length + 1}-${zm.zoneId}`,
                primaryZoneId: zm.zoneId,
                primaryHazardType: zm.hazardType,
                primaryGeometryClassification: zm.geometryClassification,
                derivedFromZoneIds: [zm.zoneId],
                derivedFromEventIds: zm.sourceEventId ? [zm.sourceEventId] : [],
                country: zm.country,
                bufferKmApplied: bufferKm,
                bbox: tile
            });
        }
    }

    return {
        bufferKm,
        maxTileSpanKm,
        maxTotalTiles,
        hazardZonesEvaluated: (hazardZones || []).length,
        eligibleHazardZones: eligibleZoneMeta.length,
        skippedHazardZones: skippedZones,
        mergedOverlapTiles,
        regions: deduplicatedRegions
    };
}

/**
 * Builds Overpass QL query for a bounded bbox covering hospitals, clinics,
 * healthcare centres, emergency medical facilities, shelters, and assembly points.
 */
function buildRegionalOverpassQuery(bbox, { lightweight = false, maxElementsPerTile = 40 } = {}) {
    const limit = Math.min(Math.max(parseInt(maxElementsPerTile, 10) || 40, 5), 100);
    const b = `${bbox.minLat.toFixed(5)},${bbox.minLon.toFixed(5)},${bbox.maxLat.toFixed(5)},${bbox.maxLon.toFixed(5)}`;
    if (lightweight) {
        return `[out:json][timeout:15];nwr["amenity"~"^(hospital|clinic|shelter)$"](${b});out center ${limit};`;
    }
    return [
        '[out:json][timeout:18];(',
        `nwr["amenity"~"^(hospital|clinic|doctors|shelter)$"](${b});`,
        `nwr["healthcare"~"^(hospital|clinic|centre)$"](${b});`,
        `nwr["social_facility"="shelter"](${b});`,
        `nwr["emergency"="assembly_point"](${b});`,
        `);out center ${limit};`
    ].join('');
}

function mapRegionalOsmCategory(tags = {}) {
    const amenity = String(tags.amenity || '').toLowerCase();
    const healthcare = String(tags.healthcare || '').toLowerCase();
    const emergency = String(tags.emergency || '').toLowerCase();
    const socialFacility = String(tags.social_facility || '').toLowerCase();

    if (amenity === 'hospital' || healthcare === 'hospital') return 'hospital';
    if (amenity === 'clinic' || amenity === 'doctors' || healthcare === 'clinic' || healthcare === 'centre') return 'clinic';
    if (amenity === 'shelter' || emergency === 'shelter' || socialFacility === 'shelter') return 'shelter';
    if (emergency === 'assembly_point' || emergency) return 'emergency_facility';
    return 'emergency_facility';
}

function buildAddressFromOsmTags(tags = {}) {
    if (tags['addr:full']) return String(tags['addr:full']).trim().slice(0, 255);
    const parts = [
        tags['addr:housenumber'],
        tags['addr:street'],
        tags['addr:suburb'],
        tags['addr:city'] || tags['addr:town'] || tags['addr:village'] || tags['addr:district'],
        tags['addr:state'],
        tags['addr:postcode']
    ].filter(Boolean).map(v => String(v).trim());
    return parts.length > 0 ? parts.join(', ').slice(0, 255) : null;
}

/**
 * Validates and normalizes a single Overpass element (`node`, `way`, or `relation`).
 * Returns `{ accepted: true, record }` or `{ accepted: false, reason }`.
 */
function normalizeOverpassElement(el, { region, retrievedAt = new Date() } = {}) {
    if (!el || typeof el !== 'object') {
        return { accepted: false, reason: 'Malformed Overpass element' };
    }

    const osmType = String(el.type || '').trim().toLowerCase();
    if (!['node', 'way', 'relation'].includes(osmType)) {
        return { accepted: false, reason: `Unsupported OSM element type '${el.type}'` };
    }

    const osmId = el.id !== undefined && el.id !== null ? String(el.id).trim() : '';
    if (!osmId || !/^\d+$/.test(osmId)) {
        return { accepted: false, reason: `Invalid or missing OSM element ID '${el.id}'` };
    }

    const tags = (el.tags && typeof el.tags === 'object') ? el.tags : {};
    const name = typeof tags.name === 'string' ? tags.name.trim().slice(0, 180) : '';
    if (!name) {
        return {
            accepted: false,
            osmKey: `${osmType}/${osmId}`,
            reason: 'Missing facility name in OSM tags (unnamed elements are never given fabricated names)'
        };
    }

    // Extract coordinates without fabricating centroids:
    // - node: direct `lat` / `lon`
    // - way / relation: Overpass `out center` documented bounding-box center (`center.lat`, `center.lon`)
    const rawLat = osmType === 'node' ? el.lat : el.center?.lat;
    const rawLon = osmType === 'node' ? el.lon : el.center?.lon;
    const coordCheck = geoFacilitySyncService.validateCoordinates(rawLat, rawLon);
    if (!coordCheck.valid) {
        return {
            accepted: false,
            osmKey: `${osmType}/${osmId}`,
            name,
            reason: `Invalid coordinates: ${coordCheck.reason}`
        };
    }

    const facilityType = mapRegionalOsmCategory(tags);
    const address = buildAddressFromOsmTags(tags);
    const locality = String(
        tags['addr:city'] || tags['addr:district'] || tags['addr:town'] || tags['addr:state'] || region?.country || 'India'
    ).trim().slice(0, 150);

    const originalGeometryType = osmType === 'node'
        ? 'Point'
        : (osmType === 'way' ? 'WayCentroid(Overpass out center)' : 'RelationCentroid(Overpass out center)');

    return {
        accepted: true,
        record: {
            osm_type: osmType,
            osm_id: osmId,
            osm_key: `${osmType}/${osmId}`,
            facility_name: name,
            facility_type: facilityType,
            latitude: coordCheck.latitude,
            longitude: coordCheck.longitude,
            address,
            locality,
            source_name: 'OpenStreetMap (Overpass API)',
            source_url: `https://www.openstreetmap.org/${osmType}/${osmId}`,
            source_license: OSM_LICENSE,
            attribution: OSM_ATTRIBUTION,
            retrieved_at: retrievedAt.toISOString(),
            original_geometry_type: originalGeometryType,
            verification_status: 'Unverified',
            is_operational: false,
            tags,
            derived_from_region: region?.regionId || null,
            derived_from_zones: region?.derivedFromZoneIds || []
        }
    };
}

/**
 * Executes a regional Overpass bounding-box query with mirror failover,
 * XHTML error detection, and lightweight fallback retry.
 */
async function fetchRegionalFacilitiesOverpass(region, options = {}, fetchImpl = global.fetch) {
    const endpoints = Array.isArray(options.endpoints) && options.endpoints.length > 0
        ? options.endpoints
        : facilityDiscoveryService.getConfiguredOverpassEndpoints();
    const timeoutMs = Math.min(Math.max(parseInt(options.timeoutMs, 10) || DEFAULT_OVERPASS_TIMEOUT_MS, 2000), 45000);
    const retryDelayMs = options.retryDelayMs !== undefined ? Math.max(0, Number(options.retryDelayMs)) : 1200;

    const primaryQuery = buildRegionalOverpassQuery(region.bbox, {
        lightweight: false,
        maxElementsPerTile: options.maxElementsPerTile || 40
    });
    const fallbackQuery = buildRegionalOverpassQuery(region.bbox, {
        lightweight: true,
        maxElementsPerTile: options.maxElementsPerTile || 35
    });

    const runQuery = async (endpoint, queryStr) => {
        const res = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                Accept: 'application/json',
                'User-Agent': 'ReliefX-Disaster-Management-Academic-Prototype/1.0'
            },
            body: 'data=' + encodeURIComponent(queryStr),
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (!res.ok) {
            return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
        }
        const text = await res.text();
        const trimmed = text.trim();
        if (!trimmed.startsWith('{')) {
            const errMatch = trimmed.match(/<strong[^>]*>Error<\/strong>:\s*([^<]+)/i);
            return { ok: false, status: res.status, reason: errMatch ? errMatch[1].trim() : 'non-JSON response' };
        }
        const payload = JSON.parse(trimmed);
        if (payload.remark && (!Array.isArray(payload.elements) || payload.elements.length === 0)) {
            return { ok: false, status: res.status, reason: `Overpass remark: ${payload.remark}` };
        }
        return { ok: true, elements: Array.isArray(payload.elements) ? payload.elements : [] };
    };

    const errors = [];
    for (const endpoint of endpoints) {
        try {
            let outcome = await runQuery(endpoint, primaryQuery);
            if (!outcome.ok && (outcome.status === 502 || outcome.status === 504 || outcome.status === 429)) {
                if (retryDelayMs > 0) await new Promise(r => setTimeout(r, retryDelayMs));
                outcome = await runQuery(endpoint, fallbackQuery);
            }
            if (outcome.ok) {
                return { ok: true, endpoint, elements: outcome.elements, errors };
            }
            errors.push(`${endpoint}: ${outcome.reason}`);
        } catch (err) {
            errors.push(`${endpoint}: ${err.message || 'request error'}`);
        }
    }

    return { ok: false, endpoint: null, elements: [], errors };
}

/**
 * End-to-end regional facility acquisition orchestrator.
 *
 * When `dryRun: true`:
 *   - Reads hazard zones from MongoDB and existing OSM keys from MySQL.
 *   - Queries Overpass, validates, deduplicates, and computes exact candidate counts.
 *   - Performs ZERO writes to MySQL or MongoDB!
 *
 * When `dryRun: false`:
 *   - Persists only new, deduplicated, unverified external candidates via
 *     `facilityDiscoveryService.importManualFacilities()` into MySQL `external_facilities`.
 *   - Runs `geoFacilitySyncService.syncFacilitiesToMongo(mysqlDb, mongoDb)` to sync
 *     to MongoDB Atlas `geo_facilities`.
 */
async function acquireRegionalFacilities({ mysqlDb, mongoDb, options = {}, fetchImpl = global.fetch }) {
    const dryRun = options.dryRun !== false; // Safe default: dry-run unless explicitly disabled
    const maxRecords = Math.min(Math.max(parseInt(options.maxRecords, 10) || DEFAULT_MAX_RECORDS, 1), 250);
    const requestDelayMs = options.requestDelayMs !== undefined ? Math.max(0, Number(options.requestDelayMs)) : DEFAULT_REQUEST_DELAY_MS;
    const retrievedAt = options.retrievedAt instanceof Date ? options.retrievedAt : new Date();

    // 1. Read existing stored hazard zones (real zones only, never test fixtures)
    const hazardZones = await hazardZoneService.getHazardZones(mongoDb, {
        excludeTestFixtures: options.excludeTestFixtures !== false,
        limit: 500
    });

    // 2. Derive bounded, deduplicated geographic query regions from actual hazard geometries
    const regionPlan = deriveAcquisitionRegionsFromHazards(hazardZones, {
        bufferKm: options.bufferKm,
        maxTileSpanKm: options.maxTileSpanKm,
        maxTilesPerZone: options.maxTilesPerZone,
        maxTotalTiles: options.maxTotalTiles
    });

    // 3. Snapshot existing MySQL external_facilities keys (read-only) for exact duplicate pre-check
    const [existingRows] = await mysqlDb.query(
        'SELECT osm_type, osm_id, verification_status FROM external_facilities'
    );
    const existingOsmKeys = new Set(existingRows.map(r => `${String(r.osm_type).toLowerCase()}/${String(r.osm_id)}`));
    const beforeMySqlCount = existingRows.length;
    const beforeMongoFacCount = await mongoDb.collection(geoFacilitySyncService.COLLECTION_NAME).countDocuments();

    // 4. Query Overpass across derived regions with polite pacing and bounded record cap
    const seenBatchOsmKeys = new Set();
    const candidates = [];
    const skippedExistingDuplicates = [];
    const skippedBatchDuplicates = [];
    const rejectedElements = [];
    const regionReports = [];
    const endpointsUsed = new Set();
    let totalRawElementsRetrieved = 0;

    for (let i = 0; i < regionPlan.regions.length; i++) {
        if (candidates.length >= maxRecords) break;
        const region = regionPlan.regions[i];
        if (i > 0 && requestDelayMs > 0) {
            await new Promise(r => setTimeout(r, requestDelayMs));
        }

        const res = await fetchRegionalFacilitiesOverpass(region, options, fetchImpl);
        if (res.endpoint) endpointsUsed.add(res.endpoint);

        let regionAccepted = 0;
        let regionRejected = 0;
        let regionDupExisting = 0;
        let regionDupBatch = 0;

        if (res.ok) {
            totalRawElementsRetrieved += res.elements.length;
            for (const el of res.elements) {
                if (candidates.length >= maxRecords) break;

                const norm = normalizeOverpassElement(el, { region, retrievedAt });
                if (!norm.accepted) {
                    regionRejected++;
                    rejectedElements.push({ regionId: region.regionId, ...norm });
                    continue;
                }

                const key = norm.record.osm_key;
                if (existingOsmKeys.has(key)) {
                    regionDupExisting++;
                    skippedExistingDuplicates.push({ osmKey: key, name: norm.record.facility_name, regionId: region.regionId });
                    continue;
                }
                if (seenBatchOsmKeys.has(key)) {
                    regionDupBatch++;
                    skippedBatchDuplicates.push({ osmKey: key, name: norm.record.facility_name, regionId: region.regionId });
                    continue;
                }

                seenBatchOsmKeys.add(key);
                candidates.push(norm.record);
                regionAccepted++;
            }
        }

        regionReports.push({
            regionId: region.regionId,
            primaryZoneId: region.primaryZoneId,
            primaryHazardType: region.primaryHazardType,
            derivedFromZoneIds: region.derivedFromZoneIds,
            derivedFromEventIds: region.derivedFromEventIds,
            bbox: region.bbox,
            overpassOk: res.ok,
            endpointUsed: res.endpoint,
            errors: res.errors,
            rawElements: res.elements.length,
            newCandidates: regionAccepted,
            existingDuplicates: regionDupExisting,
            crossRegionDuplicates: regionDupBatch,
            rejected: regionRejected
        });
    }

    // 5. Persist (only if dryRun === false) via existing MySQL workflow + existing MongoDB sync
    let persistenceResult = null;
    let mongoSyncResult = null;

    if (!dryRun && candidates.length > 0) {
        persistenceResult = await facilityDiscoveryService.importManualFacilities(mysqlDb, {
            format: 'json',
            content: candidates,
            source_name: 'OpenStreetMap (Overpass API)',
            source_license: OSM_LICENSE,
            triggeredBy: options.triggeredBy || null
        });
        mongoSyncResult = await geoFacilitySyncService.syncFacilitiesToMongo(mysqlDb, mongoDb);
    } else if (!dryRun && candidates.length === 0) {
        persistenceResult = {
            status: 'NoNewRecords',
            records_fetched: 0,
            records_inserted: 0,
            records_duplicate: skippedExistingDuplicates.length,
            records_failed: 0
        };
        mongoSyncResult = await geoFacilitySyncService.syncFacilitiesToMongo(mysqlDb, mongoDb);
    }

    const [[afterMySqlRow]] = await mysqlDb.query('SELECT COUNT(*) AS cnt FROM external_facilities');
    const afterMySqlCount = Number(afterMySqlRow.cnt);
    const afterMongoFacCount = await mongoDb.collection(geoFacilitySyncService.COLLECTION_NAME).countDocuments();

    const categoryBreakdown = {};
    const localityBreakdown = {};
    for (const c of candidates) {
        categoryBreakdown[c.facility_type] = (categoryBreakdown[c.facility_type] || 0) + 1;
        const loc = c.locality || 'Unknown';
        localityBreakdown[loc] = (localityBreakdown[loc] || 0) + 1;
    }

    return {
        mode: dryRun ? 'dry-run' : 'live-persist',
        retrievedAt: retrievedAt.toISOString(),
        attribution: OSM_ATTRIBUTION,
        license: OSM_LICENSE,
        maxRecordsCap: maxRecords,
        facilityCategoriesQueried: ['hospital', 'clinic', 'doctors', 'healthcare:centre', 'shelter', 'social_facility:shelter', 'emergency:assembly_point'],
        overpassEndpointsUsed: Array.from(endpointsUsed),
        regionPlan: {
            bufferKm: regionPlan.bufferKm,
            maxTileSpanKm: regionPlan.maxTileSpanKm,
            hazardZonesEvaluated: regionPlan.hazardZonesEvaluated,
            eligibleHazardZones: regionPlan.eligibleHazardZones,
            mergedOverlapTiles: regionPlan.mergedOverlapTiles,
            queryRegionsCount: regionPlan.regions.length
        },
        counts: {
            rawElementsRetrieved: totalRawElementsRetrieved,
            newValidCandidates: candidates.length,
            skippedExistingDuplicates: skippedExistingDuplicates.length,
            skippedCrossRegionDuplicates: skippedBatchDuplicates.length,
            rejectedInvalidOrUnnamed: rejectedElements.length,
            insertedIntoMySql: persistenceResult ? (persistenceResult.records_inserted || 0) : 0,
            mysqlDuplicateOnInsert: persistenceResult ? (persistenceResult.records_duplicate || 0) : 0,
            mysqlFailedOnInsert: persistenceResult ? (persistenceResult.records_failed || 0) : 0,
            mongoUpserted: mongoSyncResult ? mongoSyncResult.upsertedCount : 0,
            mongoMatched: mongoSyncResult ? mongoSyncResult.matchedCount : 0
        },
        beforeAfterCounts: {
            mysql_external_facilities_before: beforeMySqlCount,
            mysql_external_facilities_after: afterMySqlCount,
            mongo_geo_facilities_before: beforeMongoFacCount,
            mongo_geo_facilities_after: afterMongoFacCount
        },
        candidateCategoryBreakdown: categoryBreakdown,
        candidateLocalityBreakdown: localityBreakdown,
        regionReports,
        sampleCandidates: candidates.slice(0, 15).map(c => ({
            osmKey: c.osm_key,
            name: c.facility_name,
            facilityType: c.facility_type,
            coordinates: [c.longitude, c.latitude],
            locality: c.locality,
            originalGeometryType: c.original_geometry_type,
            verificationStatus: c.verification_status,
            isOperational: c.is_operational,
            derivedFromZones: c.derived_from_zones
        })),
        persistenceResult: persistenceResult ? {
            run_id: persistenceResult.run_id || null,
            status: persistenceResult.status,
            records_inserted: persistenceResult.records_inserted || 0,
            records_duplicate: persistenceResult.records_duplicate || 0,
            records_failed: persistenceResult.records_failed || 0
        } : null,
        mongoSyncSummary: mongoSyncResult ? {
            synchronizedCount: mongoSyncResult.synchronizedCount,
            excludedCount: mongoSyncResult.excludedCount,
            upsertedCount: mongoSyncResult.upsertedCount,
            matchedCount: mongoSyncResult.matchedCount,
            totalCollectionCount: mongoSyncResult.totalCollectionCount,
            indexes: mongoSyncResult.indexes
        } : null
    };
}

module.exports = {
    DEFAULT_BUFFER_KM,
    DEFAULT_MAX_TILE_SPAN_KM,
    DEFAULT_MAX_TILES_PER_ZONE,
    DEFAULT_MAX_TOTAL_TILES,
    DEFAULT_MAX_RECORDS,
    OSM_ATTRIBUTION,
    OSM_LICENSE,
    computeGeometryBbox,
    expandBboxByKm,
    splitBboxIntoBoundedTiles,
    bboxOverlapRatio,
    deriveAcquisitionRegionsFromHazards,
    buildRegionalOverpassQuery,
    mapRegionalOsmCategory,
    normalizeOverpassElement,
    fetchRegionalFacilitiesOverpass,
    acquireRegionalFacilities
};
