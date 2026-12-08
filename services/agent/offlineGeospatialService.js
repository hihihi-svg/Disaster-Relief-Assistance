/**
 * =============================================================================
 * RELIEFX PHASE 3 — OFFLINE-FIRST GEOSPATIAL INTELLIGENCE ENGINE
 *
 * Bridges existing Phase 3 MongoDB Atlas geospatial services
 * (`hazardZoneService.js`, `disasterImpactAnalysisService.js`,
 * `geoFacilitySyncService.js`) with a local MySQL geospatial cache
 * (`local_geo_hazard_zones`, `local_geo_facilities`) for 100% offline operation.
 *
 * Guarantees:
 *   - Reuses Atlas services directly whenever Atlas is reachable.
 *   - Never pretends Atlas is reachable when offline; switches transparently to
 *     local MySQL point-in-polygon + Haversine search and labels the source.
 *   - Strictly separates Verified Operational vs Verified External vs Unverified OSM.
 *   - Never claims physical damage from geometric overlap alone.
 *   - Never fabricates coordinates.
 * =============================================================================
 */

const hazardZoneService = require('../hazardZoneService');
const impactService = require('../disasterImpactAnalysisService');
const geoSyncService = require('../geoFacilitySyncService');
const { getMongoDb } = require('../../mongo');

const GEOSPATIAL_DISCLAIMERS = Object.freeze([
    'Geographic intersection indicates spatial overlap only and does NOT prove physical damage or facility closure.',
    'Unverified external OpenStreetMap facilities are advisory candidates only and are NOT confirmed operational resources.',
    'Distances are spherical straight-line metres — NOT road travel distance or transit time.'
]);

function safeParseJson(val, fallback = null) {
    if (val === null || val === undefined) return fallback;
    if (typeof val === 'object') return val;
    try { return JSON.parse(val); } catch (_) { return fallback; }
}

function computeGeometryBbox(geometry) {
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    const visit = (coords) => {
        if (!Array.isArray(coords)) return;
        if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
            if (coords[0] < minLon) minLon = coords[0];
            if (coords[0] > maxLon) maxLon = coords[0];
            if (coords[1] < minLat) minLat = coords[1];
            if (coords[1] > maxLat) maxLat = coords[1];
            return;
        }
        for (const item of coords) visit(item);
    };
    visit(geometry?.coordinates);
    if (!Number.isFinite(minLon)) return null;
    return { minLon, minLat, maxLon, maxLat };
}

/**
 * Ray-casting point-in-ring test on `[lon, lat]`.
 */
function pointInRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], yi = ring[i][1];
        const xj = ring[j][0], yj = ring[j][1];
        const intersect = ((yi > lat) !== (yj > lat)) &&
            (lon < ((xj - xi) * (lat - yi)) / ((yj - yi) || 1e-12) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

function pointInPolygonRings(lon, lat, rings) {
    if (!Array.isArray(rings) || rings.length === 0) return false;
    if (!pointInRing(lon, lat, rings[0])) return false;
    for (let h = 1; h < rings.length; h++) {
        if (pointInRing(lon, lat, rings[h])) return false;
    }
    return true;
}

function pointInGeoJsonGeometry(lon, lat, geometry) {
    if (!geometry || !geometry.type || !geometry.coordinates) return false;
    if (geometry.type === 'Polygon') {
        return pointInPolygonRings(lon, lat, geometry.coordinates);
    }
    if (geometry.type === 'MultiPolygon') {
        return geometry.coordinates.some(poly => pointInPolygonRings(lon, lat, poly));
    }
    return false;
}

function classifyRelationship(zones) {
    if (!Array.isArray(zones) || zones.length === 0) return 'outside_known_hazard_zones';
    const hasConfirmed = zones.some(z =>
        z.status === 'Active' &&
        z.verificationStatus === 'Verified' &&
        z.geometryClassification === 'observed_extent'
    );
    if (hasConfirmed) return 'confirmed_geographic_intersection';
    const hasForecast = zones.some(z => z.geometryClassification === 'forecast_extent');
    const hasRiskOrUnverified = zones.some(z =>
        z.geometryClassification === 'hazard_risk_zone' ||
        (z.geometryClassification === 'observed_extent' && z.verificationStatus !== 'Verified')
    );
    if (hasForecast && !hasRiskOrUnverified) return 'forecast_exposure';
    return 'potential_exposure';
}

/**
 * Syncs MongoDB Atlas `geo_hazard_zones` + `geo_facilities` AND verified local
 * MySQL operational facilities into `local_geo_hazard_zones` / `local_geo_facilities`.
 */
async function syncAtlasToLocalCache(mysqlDb, mongoDb = undefined) {
    let activeMongo = mongoDb;
    if (activeMongo === undefined && process.env.MONGODB_URI) {
        try {
            activeMongo = await getMongoDb();
        } catch (_) {
            activeMongo = null;
        }
    }

    let zonesSynced = 0;
    let facilitiesSynced = 0;
    let atlasConnected = Boolean(activeMongo);

    if (activeMongo) {
        const zones = await activeMongo.collection(hazardZoneService.HAZARD_ZONES_COLLECTION)
            .find({ isTestFixture: { $ne: true } })
            .limit(300)
            .toArray();

        for (const z of zones) {
            const bbox = computeGeometryBbox(z.geometry);
            if (!bbox) continue;
            await mysqlDb.query(
                `INSERT INTO local_geo_hazard_zones (
                    zone_id, name, hazard_type, severity, status, verification_status,
                    geometry_classification, geometry_json, bbox_min_lon, bbox_min_lat,
                    bbox_max_lon, bbox_max_lat, source_json, synced_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
                ON DUPLICATE KEY UPDATE
                    name = VALUES(name), hazard_type = VALUES(hazard_type), severity = VALUES(severity),
                    status = VALUES(status), verification_status = VALUES(verification_status),
                    geometry_classification = VALUES(geometry_classification),
                    geometry_json = VALUES(geometry_json),
                    bbox_min_lon = VALUES(bbox_min_lon), bbox_min_lat = VALUES(bbox_min_lat),
                    bbox_max_lon = VALUES(bbox_max_lon), bbox_max_lat = VALUES(bbox_max_lat),
                    source_json = VALUES(source_json), synced_at = NOW()`,
                [
                    z.zoneId,
                    String(z.name || z.zoneId).slice(0, 255),
                    z.hazardType || 'other',
                    z.severity || 'MEDIUM',
                    z.status || 'Draft',
                    z.verificationStatus || 'Unverified',
                    z.geometryClassification || null,
                    JSON.stringify(z.geometry),
                    bbox.minLon, bbox.minLat, bbox.maxLon, bbox.maxLat,
                    JSON.stringify(z.source || {})
                ]
            );
            zonesSynced++;
        }

        const atlasFacs = await activeMongo.collection(hazardZoneService.FACILITIES_COLLECTION)
            .find({})
            .limit(1000)
            .toArray();

        for (const f of atlasFacs) {
            const coords = f.geometry?.coordinates;
            if (!Array.isArray(coords) || coords.length < 2) continue;
            const key = `${f.sourceTable || 'atlas'}:${f.sourceId || f._id}`;
            await mysqlDb.query(
                `INSERT INTO local_geo_facilities (
                    facility_key, source_table, source_id, source_type, name, address, locality,
                    latitude, longitude, verification_status, is_operational, source_json, synced_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
                ON DUPLICATE KEY UPDATE
                    name = VALUES(name), address = VALUES(address), locality = VALUES(locality),
                    latitude = VALUES(latitude), longitude = VALUES(longitude),
                    verification_status = VALUES(verification_status), is_operational = VALUES(is_operational),
                    source_json = VALUES(source_json), synced_at = NOW()`,
                [
                    key.slice(0, 120),
                    f.sourceTable || 'external_facilities',
                    String(f.sourceId || ''),
                    f.sourceType || 'facility',
                    String(f.name || 'Unnamed Facility').slice(0, 220),
                    f.address ? String(f.address).slice(0, 255) : null,
                    f.locality ? String(f.locality).slice(0, 150) : null,
                    coords[1],
                    coords[0],
                    f.verificationStatus || 'Unverified',
                    f.isOperational ? 1 : 0,
                    JSON.stringify(f.source || {})
                ]
            );
            facilitiesSynced++;
        }
    }

    // Always merge direct local MySQL operational facilities so offline mode is never empty
    const [hospitals] = await mysqlDb.query(
        'SELECT hospital_id, name, location, latitude, longitude, osm_id FROM hospitals WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
    ).catch(() => [[]]);
    for (const h of hospitals) {
        const chk = geoSyncService.validateCoordinates(h.latitude, h.longitude);
        if (!chk.valid) continue;
        await mysqlDb.query(
            `INSERT INTO local_geo_facilities (
                facility_key, source_table, source_id, source_type, name, address, locality,
                latitude, longitude, verification_status, is_operational, source_json, synced_at
            ) VALUES (?, 'hospitals', ?, 'hospital', ?, ?, NULL, ?, ?, 'Verified', 1, ?, NOW())
            ON DUPLICATE KEY UPDATE
                name = VALUES(name), address = VALUES(address), latitude = VALUES(latitude),
                longitude = VALUES(longitude), verification_status = 'Verified', is_operational = 1, synced_at = NOW()`,
            [`hospitals:${h.hospital_id}`, String(h.hospital_id), h.name, h.location, chk.latitude, chk.longitude, JSON.stringify({ provider: 'mysql', osmId: h.osm_id || null })]
        );
        facilitiesSynced++;
    }

    const [shelters] = await mysqlDb.query(
        'SELECT shelter_id, name, address, latitude, longitude, osm_id FROM shelters WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
    ).catch(() => [[]]);
    for (const s of shelters) {
        const chk = geoSyncService.validateCoordinates(s.latitude, s.longitude);
        if (!chk.valid) continue;
        await mysqlDb.query(
            `INSERT INTO local_geo_facilities (
                facility_key, source_table, source_id, source_type, name, address, locality,
                latitude, longitude, verification_status, is_operational, source_json, synced_at
            ) VALUES (?, 'shelters', ?, 'shelter', ?, ?, NULL, ?, ?, 'Verified', 1, ?, NOW())
            ON DUPLICATE KEY UPDATE
                name = VALUES(name), address = VALUES(address), latitude = VALUES(latitude),
                longitude = VALUES(longitude), verification_status = 'Verified', is_operational = 1, synced_at = NOW()`,
            [`shelters:${s.shelter_id}`, String(s.shelter_id), s.name, s.address, chk.latitude, chk.longitude, JSON.stringify({ provider: 'mysql', osmId: s.osm_id || null })]
        );
        facilitiesSynced++;
    }

    const [extFacs] = await mysqlDb.query(
        'SELECT ext_facility_id, facility_name, facility_type, address, locality, latitude, longitude, osm_id, source_name, verification_status FROM external_facilities WHERE verification_status <> "Rejected"'
    ).catch(() => [[]]);
    for (const e of extFacs) {
        const chk = geoSyncService.validateCoordinates(e.latitude, e.longitude);
        if (!chk.valid) continue;
        await mysqlDb.query(
            `INSERT INTO local_geo_facilities (
                facility_key, source_table, source_id, source_type, name, address, locality,
                latitude, longitude, verification_status, is_operational, source_json, synced_at
            ) VALUES (?, 'external_facilities', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NOW())
            ON DUPLICATE KEY UPDATE
                name = VALUES(name), address = VALUES(address), locality = VALUES(locality),
                latitude = VALUES(latitude), longitude = VALUES(longitude),
                verification_status = VALUES(verification_status), is_operational = 0, synced_at = NOW()`,
            [
                `external_facilities:${e.ext_facility_id}`,
                String(e.ext_facility_id),
                e.facility_type || 'emergency_facility',
                e.facility_name,
                e.address || null,
                e.locality || null,
                chk.latitude,
                chk.longitude,
                e.verification_status || 'Unverified',
                JSON.stringify({ provider: 'osm', sourceName: e.source_name || 'OpenStreetMap', osmId: e.osm_id || null })
            ]
        );
    }

    return {
        atlasConnected,
        zonesSynced,
        facilitiesSynced,
        syncedAt: new Date().toISOString()
    };
}

/**
 * Pure local offline geospatial query using MySQL `local_geo_hazard_zones` + `local_geo_facilities`.
 */
async function queryLocalOfflineGeospatial(mysqlDb, { latitude, longitude, searchRadiiMeters }) {
    const maxRadius = Math.max(...searchRadiiMeters);
    const [zoneRows] = await mysqlDb.query(
        `SELECT * FROM local_geo_hazard_zones
         WHERE bbox_min_lon <= ? AND bbox_max_lon >= ? AND bbox_min_lat <= ? AND bbox_max_lat >= ?`,
        [longitude, longitude, latitude, latitude]
    );

    const intersectingZones = [];
    for (const row of zoneRows) {
        const geom = safeParseJson(row.geometry_json, null);
        if (pointInGeoJsonGeometry(longitude, latitude, geom)) {
            intersectingZones.push({
                zoneId: row.zone_id,
                name: row.name,
                hazardType: row.hazard_type,
                severity: row.severity,
                status: row.status,
                verificationStatus: row.verification_status,
                geometryClassification: row.geometry_classification,
                isOperationalHazard: row.status === 'Active' && row.verification_status === 'Verified' && row.geometry_classification === 'observed_extent',
                geometry: geom,
                source: safeParseJson(row.source_json, {})
            });
        }
    }

    const [facRows] = await mysqlDb.query('SELECT * FROM local_geo_facilities');
    const verifiedOperational = [];
    const verifiedExternal = [];
    const unverifiedExternal = [];

    for (const f of facRows) {
        const dist = impactService.computeSphericalDistanceMeters(longitude, latitude, Number(f.longitude), Number(f.latitude));
        if (!Number.isFinite(dist) || dist > maxRadius) continue;
        const src = safeParseJson(f.source_json, {});
        const formatted = {
            facilityName: f.name,
            facilityType: f.source_type,
            sourceTable: f.source_table,
            sourceId: f.source_id,
            verificationStatus: f.verification_status,
            isOperational: Boolean(f.is_operational),
            coordinates: [Number(f.longitude), Number(f.latitude)],
            distanceMeters: Math.round(dist),
            sourceAttribution: src.sourceName || src.provider || f.source_table,
            osmId: src.osmId || null
        };
        if (formatted.isOperational && formatted.verificationStatus === 'Verified') verifiedOperational.push(formatted);
        else if (formatted.verificationStatus === 'Verified') verifiedExternal.push(formatted);
        else unverifiedExternal.push(formatted);
    }

    const sortDist = (a, b) => a.distanceMeters - b.distanceMeters;
    verifiedOperational.sort(sortDist);
    verifiedExternal.sort(sortDist);
    unverifiedExternal.sort(sortDist);

    const primaryZone = intersectingZones.find(z => z.isOperationalHazard) || intersectingZones[0] || null;
    const exposedInPrimary = { verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] };
    const altOutside = { verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] };

    if (primaryZone && primaryZone.geometry) {
        const classifySplit = (list, bucketKey) => {
            for (const item of list) {
                const inside = pointInGeoJsonGeometry(item.coordinates[0], item.coordinates[1], primaryZone.geometry);
                if (inside) exposedInPrimary[bucketKey].push(item);
                else altOutside[bucketKey].push(item);
            }
        };
        classifySplit(verifiedOperational, 'verifiedOperational');
        classifySplit(verifiedExternal, 'verifiedExternal');
        classifySplit(unverifiedExternal, 'unverifiedExternal');
    }

    return {
        evaluatedAt: new Date().toISOString(),
        atlasReachable: false,
        geospatialSource: 'local_mysql_geospatial_cache',
        coordinateStatus: 'valid_explicit_coordinates',
        resolvedCoordinates: { latitude, longitude, geojson: [longitude, latitude] },
        geographicRelationship: classifyRelationship(intersectingZones),
        intersectingHazardZones: intersectingZones.map(({ geometry, ...rest }) => rest),
        exposedFacilitiesInPrimaryHazard: primaryZone ? {
            primaryZoneId: primaryZone.zoneId,
            ...exposedInPrimary
        } : { primaryZoneId: null, verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] },
        nearbyFacilities: {
            searchRadiiMeters,
            distanceBasis: 'spherical_straight_line_meters_not_road_travel',
            verifiedOperational: verifiedOperational.slice(0, 15),
            verifiedExternal: verifiedExternal.slice(0, 15),
            unverifiedExternal: unverifiedExternal.slice(0, 15)
        },
        nearbyAlternativeFacilities: primaryZone ? {
            status: (altOutside.verifiedOperational.length + altOutside.verifiedExternal.length + altOutside.unverifiedExternal.length) > 0 ? 'alternatives_found' : 'no_alternatives_within_radius',
            verifiedOperational: altOutside.verifiedOperational.slice(0, 10),
            verifiedExternal: altOutside.verifiedExternal.slice(0, 10),
            unverifiedExternal: altOutside.unverifiedExternal.slice(0, 10)
        } : { status: 'not_applicable_outside_hazard', verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] },
        disclaimers: [...GEOSPATIAL_DISCLAIMERS]
    };
}

/**
 * Dual-mode Geospatial Context query:
 *   1. Uses MongoDB Atlas services (`hazardZoneService`, `disasterImpactAnalysisService`) when online.
 *   2. Automatically falls back to local MySQL geospatial cache (`local_geo_*`) when offline.
 */
async function queryGeospatialContext({
    mysqlDb,
    mongoDb = undefined,
    latitude = null,
    longitude = null,
    locationText = null,
    searchRadiiMeters = impactService.DEFAULT_SEARCH_RADII_METERS,
    forceOffline = false
} = {}) {
    if (latitude === null || latitude === undefined || latitude === '' || longitude === null || longitude === undefined || longitude === '') {
        return {
            evaluatedAt: new Date().toISOString(),
            atlasReachable: false,
            geospatialSource: 'not_evaluated_missing_coordinates',
            coordinateStatus: 'missing_coordinates',
            resolvedCoordinates: null,
            geographicRelationship: 'unknown_geographic_relationship',
            clarificationRequired: true,
            locationText: locationText || null,
            intersectingHazardZones: [],
            exposedFacilitiesInPrimaryHazard: { primaryZoneId: null, verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] },
            nearbyFacilities: { searchRadiiMeters, verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] },
            nearbyAlternativeFacilities: { status: 'not_evaluated_missing_coordinates', verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] },
            disclaimers: [...GEOSPATIAL_DISCLAIMERS]
        };
    }

    const check = geoSyncService.validateCoordinates(latitude, longitude);
    if (!check.valid) {
        return {
            evaluatedAt: new Date().toISOString(),
            atlasReachable: false,
            geospatialSource: 'invalid_coordinates',
            coordinateStatus: `invalid_coordinates: ${check.reason}`,
            resolvedCoordinates: null,
            geographicRelationship: 'unknown_geographic_relationship',
            clarificationRequired: true,
            intersectingHazardZones: [],
            exposedFacilitiesInPrimaryHazard: { primaryZoneId: null, verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] },
            nearbyFacilities: { searchRadiiMeters, verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] },
            nearbyAlternativeFacilities: { status: 'invalid_coordinates', verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] },
            disclaimers: [...GEOSPATIAL_DISCLAIMERS]
        };
    }

    let activeMongo = null;
    if (!forceOffline) {
        if (mongoDb !== undefined) {
            activeMongo = mongoDb;
        } else if (process.env.MONGODB_URI) {
            try {
                activeMongo = await getMongoDb();
            } catch (_) {
                activeMongo = null;
            }
        }
    }

    if (activeMongo) {
        try {
            const point = { type: 'Point', coordinates: [check.longitude, check.latitude] };
            const intersectRes = await hazardZoneService.findIntersectingHazardZones(activeMongo, point, {
                excludeTestFixtures: true,
                limit: 50
            });
            const intersectingZones = intersectRes.zones || [];
            const maxRadius = Math.max(...searchRadiiMeters);
            const nearbyRes = await hazardZoneService.findNearbyFacilities(activeMongo, {
                longitude: check.longitude,
                latitude: check.latitude,
                maxDistanceMeters: maxRadius,
                verificationFilter: 'all',
                limit: 30
            });

            const enrich = (list) => list.map(f => {
                const c = f.geometry?.coordinates;
                const dist = Array.isArray(c)
                    ? Math.round(impactService.computeSphericalDistanceMeters(check.longitude, check.latitude, c[0], c[1]))
                    : null;
                return {
                    facilityName: f.name,
                    facilityType: f.sourceType,
                    sourceTable: f.sourceTable,
                    sourceId: f.sourceId,
                    verificationStatus: f.verificationStatus,
                    isOperational: Boolean(f.isOperational),
                    coordinates: c || null,
                    distanceMeters: dist,
                    sourceAttribution: f.source?.sourceName || f.source?.provider || null,
                    osmId: f.source?.osmId || null
                };
            }).sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity));

            let exposed = { primaryZoneId: null, verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] };
            let alternatives = { status: 'not_applicable_outside_hazard', verifiedOperational: [], verifiedExternal: [], unverifiedExternal: [] };

            if (intersectingZones.length > 0) {
                const primary = intersectingZones.find(z =>
                    z.status === 'Active' && z.verificationStatus === 'Verified' && z.geometryClassification === 'observed_extent'
                ) || intersectingZones[0];
                const mode = (primary.status === 'Active' && primary.verificationStatus === 'Verified' && primary.geometryClassification === 'observed_extent')
                    ? 'operational'
                    : 'provisional';
                const expRes = await impactService.findExposedFacilities(activeMongo, primary, { assessmentMode: mode });
                exposed = {
                    primaryZoneId: primary.zoneId,
                    assessmentMode: mode,
                    exposureClassification: expRes.exposureClassification,
                    ...expRes.buckets
                };
                const altRes = await impactService.findNearbyAlternativeFacilities(activeMongo, {
                    hazardGeometry: primary.geometry,
                    referencePoints: [[check.longitude, check.latitude]],
                    excludeKeys: expRes.exposedKeySet,
                    searchRadiiMeters,
                    limit: 25
                });
                alternatives = {
                    status: altRes.status,
                    verifiedOperational: altRes.verifiedOperational,
                    verifiedExternal: altRes.verifiedExternal,
                    unverifiedExternal: altRes.unverifiedExternal
                };
            }

            return {
                evaluatedAt: new Date().toISOString(),
                atlasReachable: true,
                geospatialSource: 'mongodb_atlas',
                coordinateStatus: 'valid_explicit_coordinates',
                resolvedCoordinates: { latitude: check.latitude, longitude: check.longitude, geojson: [check.longitude, check.latitude] },
                geographicRelationship: classifyRelationship(intersectingZones),
                intersectingHazardZones: intersectingZones.map(z => ({
                    zoneId: z.zoneId,
                    name: z.name,
                    hazardType: z.hazardType,
                    severity: z.severity,
                    status: z.status,
                    verificationStatus: z.verificationStatus,
                    geometryClassification: z.geometryClassification || null,
                    isOperationalHazard: z.status === 'Active' && z.verificationStatus === 'Verified' && z.geometryClassification === 'observed_extent',
                    source: z.source || {}
                })),
                exposedFacilitiesInPrimaryHazard: exposed,
                nearbyFacilities: {
                    searchRadiiMeters,
                    distanceBasis: 'spherical_straight_line_meters_not_road_travel',
                    verifiedOperational: enrich(nearbyRes.verifiedOperational),
                    verifiedExternal: enrich(nearbyRes.verifiedExternal),
                    unverifiedExternal: enrich(nearbyRes.unverifiedExternal)
                },
                nearbyAlternativeFacilities: alternatives,
                disclaimers: [...GEOSPATIAL_DISCLAIMERS]
            };
        } catch (_) {
            // Fall through cleanly to local MySQL offline geospatial cache
        }
    }

    return queryLocalOfflineGeospatial(mysqlDb, {
        latitude: check.latitude,
        longitude: check.longitude,
        searchRadiiMeters
    });
}

module.exports = {
    GEOSPATIAL_DISCLAIMERS,
    computeGeometryBbox,
    pointInGeoJsonGeometry,
    syncAtlasToLocalCache,
    queryLocalOfflineGeospatial,
    queryGeospatialContext
};
