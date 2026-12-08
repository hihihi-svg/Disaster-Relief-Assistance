/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 4B: GEOSPATIAL DISASTER IMPACT ANALYSIS ENGINE
 *
 * Strictly READ-ONLY geospatial impact analysis against MongoDB Atlas
 * (`reliefx_intelligence.geo_hazard_zones` and `reliefx_intelligence.geo_facilities`).
 *
 * Reuses existing validated geospatial primitives from `services/hazardZoneService.js`
 * ($geoWithin, $near, geometry validation, verification partitioning).
 *
 * Core Safeguards:
 *   - Two strict assessment modes:
 *       1. `operational`: ONLY when status === "Active" AND
 *          verificationStatus === "Verified" AND
 *          geometryClassification === "observed_extent".
 *       2. `provisional`: Allowed for Draft, Unverified, forecast_extent, or
 *          hazard_risk_zone polygons; NEVER described as confirmed impact.
 *   - Uses "geographically exposed" (never "damaged" or "destroyed").
 *   - Distinguishes `projected_exposure` (forecast_extent), `potential_exposure`
 *     (hazard_risk_zone), and `provisional_geographic_exposure` (unverified
 *     observed_extent).
 *   - Preserves exact 3-bucket facility separation (`verifiedOperational`,
 *     `verifiedExternal`, `unverifiedExternal`). Unverified external OSM
 *     facilities are NEVER counted as confirmed operational resources.
 *   - Never invents road distances, travel times, or service availability.
 *   - Never modifies, activates, verifies, or deletes any database record.
 * =============================================================================
 */

const crypto = require('node:crypto');
const hazardZoneService = require('./hazardZoneService');

const VALID_ASSESSMENT_MODES = Object.freeze(['operational', 'provisional']);
const DEFAULT_SEARCH_RADII_METERS = Object.freeze([2000, 5000, 10000, 25000]);
const EARTH_MEAN_RADIUS_METERS = 6371008.8;

function createAnalysisError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

/**
 * Computes exact spherical (great-circle Haversine) distance in metres.
 * NOTE: Spherical straight-line distance is NOT road travel distance or transit time.
 */
function computeSphericalDistanceMeters(lon1, lat1, lon2, lat2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
    return Math.round(EARTH_MEAN_RADIUS_METERS * c * 10) / 10;
}

/**
 * Computes a deterministic reference point `[longitude, latitude]` from a
 * validated GeoJSON Polygon or MultiPolygon exterior ring(s).
 */
function computeGeometryReferencePoint(geometry) {
    const validated = hazardZoneService.validateHazardGeometry(geometry);
    const rings = validated.type === 'Polygon'
        ? [validated.coordinates[0]]
        : validated.coordinates.map(poly => poly[0]);

    let sumLon = 0;
    let sumLat = 0;
    let count = 0;

    for (const ring of rings) {
        // Exclude closing duplicate vertex (last === first)
        for (let i = 0; i < ring.length - 1; i++) {
            sumLon += ring[i][0];
            sumLat += ring[i][1];
            count++;
        }
    }

    if (count === 0) {
        throw createAnalysisError('Unable to derive reference point from empty geometry');
    }

    return [
        Number((sumLon / count).toFixed(6)),
        Number((sumLat / count).toFixed(6))
    ];
}

/**
 * Resolves the exposure classification label strictly based on assessmentMode
 * and geometryClassification.
 */
function resolveExposureClassification(assessmentMode, geometryClassification) {
    if (assessmentMode === 'operational') {
        return 'geographically_exposed';
    }
    if (geometryClassification === 'forecast_extent') {
        return 'projected_exposure';
    }
    if (geometryClassification === 'hazard_risk_zone') {
        return 'potential_exposure';
    }
    return 'provisional_geographic_exposure';
}

/**
 * Evaluates whether a hazard zone is eligible for the requested assessment mode
 * (`operational` vs `provisional`), returning exact eligibility reasons.
 */
function evaluateHazardZoneEligibility(zone, assessmentMode = 'provisional') {
    if (!VALID_ASSESSMENT_MODES.includes(assessmentMode)) {
        throw createAnalysisError(`Invalid assessmentMode '${assessmentMode}'. Expected 'operational' or 'provisional'.`);
    }
    if (!zone || typeof zone !== 'object') {
        return { eligible: false, reasons: ['Hazard zone record is missing'] };
    }

    const reasons = [];

    // Geometry validation (rejects point_observation, LineString, invalid rings, etc.)
    if (zone.geometryClassification === 'point_observation') {
        reasons.push('Point observations are not eligible for polygon impact analysis');
    }
    if (!zone.geometry || (zone.geometry.type !== 'Polygon' && zone.geometry.type !== 'MultiPolygon')) {
        reasons.push(`Unsupported geometry type '${zone.geometry?.type || 'missing'}' (Polygon or MultiPolygon required)`);
    } else {
        try {
            hazardZoneService.validateHazardGeometry(zone.geometry);
        } catch (err) {
            reasons.push(`Invalid hazard geometry: ${err.message}`);
        }
    }

    if (zone.verificationStatus === 'Rejected') {
        reasons.push('Hazard zone verificationStatus is Rejected');
    }

    if (assessmentMode === 'operational') {
        if (zone.status !== 'Active') {
            reasons.push(`Operational assessment requires status === "Active" (actual: "${zone.status}")`);
        }
        if (zone.verificationStatus !== 'Verified') {
            reasons.push(`Operational assessment requires verificationStatus === "Verified" (actual: "${zone.verificationStatus}")`);
        }
        if (zone.geometryClassification !== 'observed_extent') {
            reasons.push(
                `Operational assessment requires geometryClassification === "observed_extent" ` +
                `(actual: "${zone.geometryClassification || 'unclassified'}"; forecast and hazard-risk polygons cannot be reported as observed impact)`
            );
        }
    }

    return {
        eligible: reasons.length === 0,
        reasons
    };
}

function buildFacilityKey(fac) {
    return `${fac.sourceTable || 'unknown'}:${fac.sourceId || fac._id || 'unknown'}`;
}

function resolveFacilityBucket(fac) {
    if (fac.isOperational === true && fac.verificationStatus === 'Verified') {
        return 'verifiedOperational';
    }
    if (fac.verificationStatus === 'Verified') {
        return 'verifiedExternal';
    }
    return 'unverifiedExternal';
}

function formatExposedFacility(fac, { referencePoint, exposureClassification }) {
    const coords = Array.isArray(fac.geometry?.coordinates) ? fac.geometry.coordinates : null;
    const distanceFromReferenceMeters = (coords && referencePoint)
        ? computeSphericalDistanceMeters(referencePoint[0], referencePoint[1], coords[0], coords[1])
        : null;

    const bucket = resolveFacilityBucket(fac);
    const sourceAttribution = [
        fac.source?.sourceName || fac.source?.provider || 'Unknown source',
        fac.source?.osmId ? `(${fac.source.osmId})` : null,
        fac.source?.license ? `[${fac.source.license}]` : null
    ].filter(Boolean).join(' ');

    return {
        facilityName: fac.name || 'Unnamed facility',
        facilityType: fac.sourceType || 'unknown',
        sourceTable: fac.sourceTable || null,
        sourceId: fac.sourceId !== undefined && fac.sourceId !== null ? String(fac.sourceId) : null,
        verificationStatus: fac.verificationStatus || 'Unverified',
        isOperational: Boolean(fac.isOperational),
        classificationBucket: bucket,
        coordinates: coords,
        distanceFromReferenceMeters,
        exposureClassification,
        sourceAttribution,
        provenance: {
            provider: fac.source?.provider || null,
            osmId: fac.source?.osmId || null,
            osmUrl: fac.source?.osmUrl || null,
            syncedAt: fac.syncedAt || null
        }
    };
}

function formatAlternativeFacility(fac, { distanceMeters, matchedSearchRadiusMeters }) {
    const bucket = resolveFacilityBucket(fac);
    const sourceAttribution = [
        fac.source?.sourceName || fac.source?.provider || 'Unknown source',
        fac.source?.osmId ? `(${fac.source.osmId})` : null,
        fac.source?.license ? `[${fac.source.license}]` : null
    ].filter(Boolean).join(' ');

    return {
        facilityName: fac.name || 'Unnamed facility',
        facilityType: fac.sourceType || 'unknown',
        sourceTable: fac.sourceTable || null,
        sourceId: fac.sourceId !== undefined && fac.sourceId !== null ? String(fac.sourceId) : null,
        verificationStatus: fac.verificationStatus || 'Unverified',
        isOperational: Boolean(fac.isOperational),
        classificationBucket: bucket,
        coordinates: Array.isArray(fac.geometry?.coordinates) ? fac.geometry.coordinates : null,
        distanceMeters,
        matchedSearchRadiusMeters,
        availabilityStatus: bucket === 'verifiedOperational'
            ? 'operational_record_capacity_unverified_realtime'
            : 'not_confirmed_operational',
        sourceAttribution,
        provenance: {
            provider: fac.source?.provider || null,
            osmId: fac.source?.osmId || null,
            osmUrl: fac.source?.osmUrl || null,
            syncedAt: fac.syncedAt || null
        }
    };
}

function buildLimitationsList({ assessmentMode, zone, hasExposed, hasAlternatives, searchRadiiMeters }) {
    const limitations = [
        'Geographic overlap indicates spatial exposure only and does NOT confirm physical damage, structural compromise, closure, or service disruption.',
        'Unverified external OpenStreetMap facilities are reported separately and are NOT confirmed operational relief resources.',
        'Nearby alternative search radii (' + searchRadiiMeters.map(r => `${r / 1000} km`).join(', ') + ') represent spherical straight-line search rings, not road travel distances, transit times, or guaranteed service coverage.',
        'Proximity of an alternative facility does NOT guarantee current bed capacity, staffing, supplies, or open access.'
    ];

    if (assessmentMode === 'provisional') {
        limitations.unshift(
            `PROVISIONAL ASSESSMENT ONLY: Zone '${zone.zoneId}' has status="${zone.status}", verificationStatus="${zone.verificationStatus}", and geometryClassification="${zone.geometryClassification || 'unclassified'}". Results must NOT be treated as confirmed disaster impact.`
        );
    }
    if (zone.geometryClassification === 'forecast_extent') {
        limitations.push('Forecast boundaries (e.g., cyclone uncertainty cones) represent projected exposure and must NOT be treated as observed inundation or impact.');
    }
    if (zone.geometryClassification === 'hazard_risk_zone') {
        limitations.push('General hazard-risk zones (e.g., wind buffers, seismic shaking contours, basin footprints) represent potential exposure only.');
    }
    if (zone.geometryClassification === 'observed_extent' && zone.verificationStatus !== 'Verified') {
        limitations.push('Although labeled observed_extent by the upstream source, this boundary has NOT yet been independently verified by an authorized ReliefX administrator.');
    }
    if (!hasExposed) {
        limitations.push('No synchronized facilities in `geo_facilities` fell within this hazard boundary (note: `geo_facilities` currently reflects synchronized facilities only and does not cover all facilities nationwide).');
    }
    if (!hasAlternatives) {
        limitations.push(`No synchronized alternative facilities outside the hazard polygon were found within the maximum configured search radius (${Math.max(...searchRadiiMeters) / 1000} km).`);
    }

    return limitations;
}

/**
 * Finds and classifies facilities geographically inside a hazard zone polygon
 * using `hazardZoneService.findFacilitiesInHazardZone` ($geoWithin).
 */
async function findExposedFacilities(mongoDb, zone, options = {}) {
    const assessmentMode = options.assessmentMode || 'provisional';
    const exposureClassification = resolveExposureClassification(assessmentMode, zone.geometryClassification);
    const referencePoint = computeGeometryReferencePoint(zone.geometry);

    const rawExposure = await hazardZoneService.findFacilitiesInHazardZone(mongoDb, zone.geometry, {
        verificationFilter: 'all',
        limit: options.limit || 1000
    });

    const verifiedOperational = rawExposure.verifiedOperational.map(f =>
        formatExposedFacility(f, { referencePoint, exposureClassification })
    );
    const verifiedExternal = rawExposure.verifiedExternal.map(f =>
        formatExposedFacility(f, { referencePoint, exposureClassification })
    );
    const unverifiedExternal = rawExposure.unverifiedExternal.map(f =>
        formatExposedFacility(f, { referencePoint, exposureClassification })
    );

    // Sort each bucket by distance from zone reference point
    const byDist = (a, b) => (a.distanceFromReferenceMeters ?? Infinity) - (b.distanceFromReferenceMeters ?? Infinity);
    verifiedOperational.sort(byDist);
    verifiedExternal.sort(byDist);
    unverifiedExternal.sort(byDist);

    const exposedFacilities = [
        ...verifiedOperational,
        ...verifiedExternal,
        ...unverifiedExternal
    ];

    const exposedKeySet = new Set(exposedFacilities.map(buildFacilityKey));

    return {
        referencePoint,
        exposureClassification,
        exposureSummary: {
            totalGeographicallyExposed: exposedFacilities.length,
            verifiedOperational: verifiedOperational.length,
            verifiedExternal: verifiedExternal.length,
            unverifiedExternal: unverifiedExternal.length
        },
        buckets: {
            verifiedOperational,
            verifiedExternal,
            unverifiedExternal
        },
        exposedFacilities,
        exposedKeySet
    };
}

/**
 * Finds nearby alternative facilities OUTSIDE the hazard polygon using MongoDB
 * `$near` (via `hazardZoneService.findNearbyFacilities` on the 2dsphere index).
 */
async function findNearbyAlternativeFacilities(mongoDb, {
    hazardGeometry,
    referencePoints = [],
    excludeKeys = null,
    searchRadiiMeters = DEFAULT_SEARCH_RADII_METERS,
    limit = 50
} = {}) {
    const validatedGeom = hazardZoneService.validateHazardGeometry(hazardGeometry);
    const radii = Array.from(
        new Set(
            (Array.isArray(searchRadiiMeters) && searchRadiiMeters.length > 0 ? searchRadiiMeters : DEFAULT_SEARCH_RADII_METERS)
                .map(r => Number(r))
                .filter(r => Number.isFinite(r) && r > 0 && r <= 500000)
        )
    ).sort((a, b) => a - b);

    if (radii.length === 0) {
        throw createAnalysisError('At least one valid positive search radius (1..500000 m) is required');
    }

    // Ensure facilities inside the hazard polygon are ALWAYS excluded from alternatives
    let excludedSet = excludeKeys instanceof Set ? new Set(excludeKeys) : null;
    if (!excludedSet) {
        const inside = await hazardZoneService.findFacilitiesInHazardZone(mongoDb, validatedGeom, {
            verificationFilter: 'all',
            limit: 1000
        });
        const allInside = [
            ...inside.verifiedOperational,
            ...inside.verifiedExternal,
            ...inside.unverifiedExternal
        ];
        excludedSet = new Set(allInside.map(buildFacilityKey));
    }

    const origins = Array.isArray(referencePoints) && referencePoints.length > 0
        ? referencePoints
        : [computeGeometryReferencePoint(validatedGeom)];

    const maxRadiusMeters = radii[radii.length - 1];
    const bestByKey = new Map(); // key -> { fac, distanceMeters }

    for (const origin of origins) {
        const [lon, lat] = hazardZoneService.validatePosition(origin, 'alternative search origin');
        const nearRes = await hazardZoneService.findNearbyFacilities(mongoDb, {
            longitude: lon,
            latitude: lat,
            maxDistanceMeters: maxRadiusMeters,
            verificationFilter: 'all',
            limit
        });

        const candidates = [
            ...nearRes.verifiedOperational,
            ...nearRes.verifiedExternal,
            ...nearRes.unverifiedExternal
        ];

        for (const fac of candidates) {
            const key = buildFacilityKey(fac);
            if (excludedSet.has(key)) continue;

            const coords = fac.geometry?.coordinates;
            if (!Array.isArray(coords) || coords.length < 2) continue;

            const dist = computeSphericalDistanceMeters(lon, lat, coords[0], coords[1]);
            const prev = bestByKey.get(key);
            if (!prev || dist < prev.distanceMeters) {
                bestByKey.set(key, { fac, distanceMeters: dist });
            }
        }
    }

    const verifiedOperational = [];
    const verifiedExternal = [];
    const unverifiedExternal = [];

    for (const { fac, distanceMeters } of bestByKey.values()) {
        const matchedSearchRadiusMeters = radii.find(r => distanceMeters <= r) || maxRadiusMeters;
        const formatted = formatAlternativeFacility(fac, { distanceMeters, matchedSearchRadiusMeters });
        if (formatted.classificationBucket === 'verifiedOperational') {
            verifiedOperational.push(formatted);
        } else if (formatted.classificationBucket === 'verifiedExternal') {
            verifiedExternal.push(formatted);
        } else {
            unverifiedExternal.push(formatted);
        }
    }

    const sortByDist = (a, b) => a.distanceMeters - b.distanceMeters;
    verifiedOperational.sort(sortByDist);
    verifiedExternal.sort(sortByDist);
    unverifiedExternal.sort(sortByDist);

    const totalFound = verifiedOperational.length + verifiedExternal.length + unverifiedExternal.length;
    const minMatchedRadius = totalFound > 0
        ? Math.min(
            ...[...verifiedOperational, ...verifiedExternal, ...unverifiedExternal].map(x => x.matchedSearchRadiusMeters)
        )
        : null;

    return {
        queryOperator: '$near',
        searchRadiiMeters: radii,
        matchedWithinMeters: minMatchedRadius,
        distanceBasis: 'spherical_straight_line_meters_not_road_travel',
        status: totalFound > 0 ? 'alternatives_found' : 'no_alternatives_found',
        totalAlternativesFound: totalFound,
        verifiedOperational,
        verifiedExternal,
        unverifiedExternal
    };
}

/**
 * Runs a read-only geospatial disaster impact analysis for a single hazard zone.
 */
async function analyzeHazardZoneImpact(mongoDb, zoneIdOrZone, options = {}) {
    const assessmentMode = options.assessmentMode || 'provisional';
    const searchRadiiMeters = options.searchRadiiMeters || DEFAULT_SEARCH_RADII_METERS;

    const zone = typeof zoneIdOrZone === 'string'
        ? await hazardZoneService.getHazardZoneById(mongoDb, zoneIdOrZone)
        : zoneIdOrZone;

    if (!zone) {
        throw createAnalysisError(`Hazard zone '${zoneIdOrZone}' not found`, 404);
    }

    const eligibility = evaluateHazardZoneEligibility(zone, assessmentMode);
    if (!eligibility.eligible) {
        throw createAnalysisError(
            `Hazard zone '${zone.zoneId || 'unknown'}' is not eligible for ${assessmentMode} assessment: ${eligibility.reasons.join('; ')}`,
            400
        );
    }

    const exposure = await findExposedFacilities(mongoDb, zone, {
        assessmentMode,
        limit: options.facilityLimit
    });

    // Search nearby alternatives around exposed facility coordinates (or zone reference point if none exposed)
    const searchOrigins = exposure.exposedFacilities.length > 0
        ? exposure.exposedFacilities.map(f => f.coordinates).filter(Boolean).slice(0, 15)
        : [exposure.referencePoint];

    const nearbyAlternatives = await findNearbyAlternativeFacilities(mongoDb, {
        hazardGeometry: zone.geometry,
        referencePoints: searchOrigins,
        excludeKeys: exposure.exposedKeySet,
        searchRadiiMeters,
        limit: options.alternativesLimit || 50
    });

    const generatedAt = new Date().toISOString();
    const assessmentId = `ia-${zone.zoneId}-${crypto.randomBytes(4).toString('hex')}`;

    const limitations = buildLimitationsList({
        assessmentMode,
        zone,
        hasExposed: exposure.exposedFacilities.length > 0,
        hasAlternatives: nearbyAlternatives.totalAlternativesFound > 0,
        searchRadiiMeters: nearbyAlternatives.searchRadiiMeters
    });

    return {
        assessmentId,
        generatedAt,
        assessmentMode,
        exposureClassification: exposure.exposureClassification,
        hazardZone: {
            zoneId: zone.zoneId,
            name: zone.name,
            hazardType: zone.hazardType,
            severity: zone.severity,
            status: zone.status,
            verificationStatus: zone.verificationStatus,
            geometryClassification: zone.geometryClassification || null,
            validFrom: zone.validFrom || null,
            validUntil: zone.validUntil || null,
            source: {
                provider: zone.source?.provider || null,
                sourceName: zone.source?.sourceName || null,
                externalId: zone.source?.externalId || null,
                sourceUrl: zone.source?.sourceUrl || null,
                attribution: zone.source?.attribution || null,
                license: zone.source?.license || null,
                retrievedAt: zone.source?.retrievedAt || null,
                eventStart: zone.source?.eventStart || null,
                eventEnd: zone.source?.eventEnd || null,
                alertLevel: zone.source?.alertLevel || null,
                country: zone.source?.country || null,
                iso3: zone.source?.iso3 || null,
                polygonClass: zone.source?.polygonClass || null,
                polygonLabel: zone.source?.polygonLabel || null
            }
        },
        exposureSummary: exposure.exposureSummary,
        exposedFacilities: exposure.exposedFacilities,
        nearbyAlternatives: {
            searchRadiiMeters: nearbyAlternatives.searchRadiiMeters,
            matchedWithinMeters: nearbyAlternatives.matchedWithinMeters,
            distanceBasis: nearbyAlternatives.distanceBasis,
            status: nearbyAlternatives.status,
            totalAlternativesFound: nearbyAlternatives.totalAlternativesFound,
            verifiedOperational: nearbyAlternatives.verifiedOperational,
            verifiedExternal: nearbyAlternatives.verifiedExternal,
            unverifiedExternal: nearbyAlternatives.unverifiedExternal
        },
        limitations
    };
}

/**
 * Aggregates multiple individual zone impact reports WITHOUT double-counting
 * facilities that fall within overlapping hazard polygons.
 */
function generateImpactSummary(zoneReports = [], meta = {}) {
    const uniqueFacilities = new Map(); // facilityKey -> { bucket, facilityName, facilityType, exposedByZones: Set }
    const byHazardType = {};
    const byGeometryClassification = {};

    for (const report of zoneReports) {
        const hzType = report.hazardZone?.hazardType || 'unknown';
        byHazardType[hzType] = (byHazardType[hzType] || 0) + 1;

        const gCls = report.hazardZone?.geometryClassification || 'unclassified';
        byGeometryClassification[gCls] = (byGeometryClassification[gCls] || 0) + 1;

        for (const fac of (report.exposedFacilities || [])) {
            const key = buildFacilityKey(fac);
            if (!uniqueFacilities.has(key)) {
                uniqueFacilities.set(key, {
                    sourceTable: fac.sourceTable,
                    sourceId: fac.sourceId,
                    facilityName: fac.facilityName,
                    facilityType: fac.facilityType,
                    classificationBucket: fac.classificationBucket,
                    verificationStatus: fac.verificationStatus,
                    isOperational: fac.isOperational,
                    exposedByZones: new Set()
                });
            }
            uniqueFacilities.get(key).exposedByZones.add(report.hazardZone?.zoneId);
        }
    }

    let uniqueVerifiedOperational = 0;
    let uniqueVerifiedExternal = 0;
    let uniqueUnverifiedExternal = 0;

    for (const entry of uniqueFacilities.values()) {
        if (entry.classificationBucket === 'verifiedOperational') uniqueVerifiedOperational++;
        else if (entry.classificationBucket === 'verifiedExternal') uniqueVerifiedExternal++;
        else uniqueUnverifiedExternal++;
    }

    return {
        generatedAt: new Date().toISOString(),
        assessmentMode: meta.assessmentMode || 'provisional',
        zonesEvaluated: meta.zonesEvaluated ?? zoneReports.length,
        zonesAnalyzed: zoneReports.length,
        zonesSkipped: meta.zonesSkipped ?? 0,
        zonesFailed: meta.zonesFailed ?? 0,
        zonesByHazardType: byHazardType,
        zonesByGeometryClassification: byGeometryClassification,
        deduplicatedFacilityExposure: {
            totalUniqueGeographicallyExposed: uniqueFacilities.size,
            verifiedOperational: uniqueVerifiedOperational,
            verifiedExternal: uniqueVerifiedExternal,
            unverifiedExternal: uniqueUnverifiedExternal
        },
        exposedFacilityRegistry: Array.from(uniqueFacilities.values()).map(f => ({
            sourceTable: f.sourceTable,
            sourceId: f.sourceId,
            facilityName: f.facilityName,
            facilityType: f.facilityType,
            classificationBucket: f.classificationBucket,
            exposedByZoneCount: f.exposedByZones.size,
            exposedByZoneIds: Array.from(f.exposedByZones)
        }))
    };
}

/**
 * Batch-analyzes all eligible hazard zones with filter support, strict
 * per-zone error isolation, and deduplicated aggregate reporting.
 */
async function analyzeAllEligibleHazardZones(mongoDb, options = {}) {
    const assessmentMode = options.assessmentMode || 'provisional';
    if (!VALID_ASSESSMENT_MODES.includes(assessmentMode)) {
        throw createAnalysisError(`Invalid assessmentMode '${assessmentMode}'. Expected 'operational' or 'provisional'.`);
    }

    const queryFilters = {};
    if (options.hazardType) queryFilters.hazardType = options.hazardType;
    if (options.severity) queryFilters.severity = options.severity;
    if (options.status) queryFilters.status = options.status;
    if (options.excludeTestFixtures === true) queryFilters.excludeTestFixtures = true;
    if (options.limit) queryFilters.limit = options.limit;

    const zones = await hazardZoneService.getHazardZones(mongoDb, queryFilters);

    const zoneReports = [];
    const skippedZones = [];
    const failedZones = [];

    for (const zone of zones) {
        const eligibility = evaluateHazardZoneEligibility(zone, assessmentMode);
        if (!eligibility.eligible) {
            skippedZones.push({
                zoneId: zone?.zoneId || null,
                name: zone?.name || null,
                hazardType: zone?.hazardType || null,
                status: zone?.status || null,
                verificationStatus: zone?.verificationStatus || null,
                geometryClassification: zone?.geometryClassification || null,
                reasons: eligibility.reasons
            });
            continue;
        }

        try {
            const report = await analyzeHazardZoneImpact(mongoDb, zone, {
                assessmentMode,
                searchRadiiMeters: options.searchRadiiMeters || DEFAULT_SEARCH_RADII_METERS,
                facilityLimit: options.facilityLimit,
                alternativesLimit: options.alternativesLimit
            });
            zoneReports.push(report);
        } catch (err) {
            failedZones.push({
                zoneId: zone?.zoneId || null,
                name: zone?.name || null,
                error: err.message || 'Impact analysis failed'
            });
        }
    }

    const summary = generateImpactSummary(zoneReports, {
        assessmentMode,
        zonesEvaluated: zones.length,
        zonesSkipped: skippedZones.length,
        zonesFailed: failedZones.length
    });

    return {
        summary,
        zoneReports,
        skippedZones,
        failedZones
    };
}

module.exports = {
    VALID_ASSESSMENT_MODES,
    DEFAULT_SEARCH_RADII_METERS,
    computeSphericalDistanceMeters,
    computeGeometryReferencePoint,
    resolveExposureClassification,
    evaluateHazardZoneEligibility,
    findExposedFacilities,
    findNearbyAlternativeFacilities,
    analyzeHazardZoneImpact,
    analyzeAllEligibleHazardZones,
    generateImpactSummary
};
