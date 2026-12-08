/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 3: GEOSPATIAL HAZARD ZONE ENGINE (CommonJS)
 *
 * Manages real geographical disaster boundaries as GeoJSON Polygon and
 * MultiPolygon documents in MongoDB Atlas (`reliefx_intelligence.geo_hazard_zones`)
 * and provides reusable geospatial queries ($geoWithin, $geoIntersects, $near)
 * against `geo_hazard_zones` and `geo_facilities`.
 *
 * Integrity & Safety Guarantees:
 *   - Strict RFC 7946 GeoJSON Polygon / MultiPolygon validation (coordinate
 *     order [lon, lat], ranges, ring closure, >= 4 positions, >= 3 distinct
 *     vertices, non-zero area, no Null Island (0, 0)).
 *   - Never automatically activates unverified hazard zones.
 *   - Preserves source provenance, attribution, retrieval timestamps, and
 *     `isTestFixture` separation.
 *   - Strictly separates verified operational facilities from unverified
 *     external OSM facilities in every exposure/proximity query.
 *   - Hard-locked to `geo_hazard_zones` (write) and `geo_facilities` (read-only)
 *     to prevent accidental modification of unrelated collections.
 * =============================================================================
 */

const HAZARD_ZONES_COLLECTION = 'geo_hazard_zones';
const FACILITIES_COLLECTION = 'geo_facilities';

const KNOWN_HAZARD_TYPES = Object.freeze([
    'flood',
    'cyclone',
    'landslide',
    'earthquake',
    'heatwave',
    'wildfire',
    'drought',
    'tsunami',
    'storm_surge',
    'other'
]);

const VALID_SEVERITIES = Object.freeze(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const VALID_STATUSES = Object.freeze(['Draft', 'Active', 'Inactive', 'Archived']);
const VALID_VERIFICATION_STATUSES = Object.freeze(['Unverified', 'Verified', 'Rejected']);
const VALID_VERIFICATION_FILTERS = Object.freeze(['all', 'operational_only', 'verified_only', 'unverified_only']);
const VALID_GEOMETRY_CLASSIFICATIONS = Object.freeze([
    'observed_extent',
    'forecast_extent',
    'hazard_risk_zone',
    'point_observation'
]);

const EXPOSURE_DISCLAIMER =
    'Unverified external OpenStreetMap facilities are listed separately and are NOT confirmed operational relief resources.';

function createValidationError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

/**
 * Validates a single GeoJSON position `[longitude, latitude]`.
 */
function validatePosition(pos, context = 'position') {
    if (!Array.isArray(pos) || pos.length < 2) {
        throw createValidationError(`Invalid ${context}: expected [longitude, latitude] array`);
    }
    const [rawLon, rawLat] = pos;
    if (typeof rawLon !== 'number' || typeof rawLat !== 'number' || !Number.isFinite(rawLon) || !Number.isFinite(rawLat)) {
        throw createValidationError(`Invalid ${context}: longitude and latitude must be finite numbers`);
    }
    if (rawLon < -180 || rawLon > 180) {
        throw createValidationError(`Invalid ${context}: longitude ${rawLon} out of range [-180, 180]`);
    }
    if (rawLat < -90 || rawLat > 90) {
        throw createValidationError(`Invalid ${context}: latitude ${rawLat} out of range [-90, 90]`);
    }
    if (rawLon === 0 && rawLat === 0) {
        throw createValidationError(`Invalid ${context}: Null Island [0, 0] coordinate is rejected`);
    }
    return [rawLon, rawLat];
}

/**
 * Computes planar shoelace double-area to reject degenerate collinear rings.
 */
function computeRingDoubleArea(ring) {
    let sum = 0;
    for (let i = 0; i < ring.length - 1; i++) {
        const [x1, y1] = ring[i];
        const [x2, y2] = ring[i + 1];
        sum += (x1 * y2) - (x2 * y1);
    }
    return Math.abs(sum);
}

/**
 * Validates a single GeoJSON linear ring:
 *   - Array of >= 4 positions
 *   - Each position valid [longitude, latitude]
 *   - Ring closed (first === last)
 *   - At least 3 distinct vertices and non-zero enclosed area
 */
function validateLinearRing(ring, ringLabel = 'ring') {
    if (!Array.isArray(ring) || ring.length < 4) {
        throw createValidationError(`Invalid ${ringLabel}: GeoJSON linear ring must have at least 4 positions`);
    }

    const normalized = ring.map((pos, idx) => validatePosition(pos, `${ringLabel}[${idx}]`));
    const first = normalized[0];
    const last = normalized[normalized.length - 1];

    if (first[0] !== last[0] || first[1] !== last[1]) {
        throw createValidationError(
            `Invalid ${ringLabel}: polygon ring is not closed (first [${first[0]}, ${first[1]}] !== last [${last[0]}, ${last[1]}])`
        );
    }

    const uniqueVertices = new Set(normalized.slice(0, -1).map(([lon, lat]) => `${lon},${lat}`));
    if (uniqueVertices.size < 3) {
        throw createValidationError(`Invalid ${ringLabel}: polygon ring must contain at least 3 distinct vertices`);
    }

    if (computeRingDoubleArea(normalized) === 0) {
        throw createValidationError(`Invalid ${ringLabel}: polygon ring has zero area (collinear/degenerate)`);
    }

    return normalized;
}

/**
 * Validates a GeoJSON Polygon or MultiPolygon geometry strictly per RFC 7946.
 */
function validateHazardGeometry(geometry) {
    if (!geometry || typeof geometry !== 'object') {
        throw createValidationError('Hazard zone geometry is required');
    }
    if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') {
        throw createValidationError(`Geometry type must be 'Polygon' or 'MultiPolygon' (received '${geometry.type}')`);
    }
    if (!Array.isArray(geometry.coordinates) || geometry.coordinates.length === 0) {
        throw createValidationError(`Geometry coordinates for ${geometry.type} must be a non-empty array`);
    }

    if (geometry.type === 'Polygon') {
        const rings = geometry.coordinates.map((ring, idx) => validateLinearRing(ring, `Polygon.ring[${idx}]`));
        return { type: 'Polygon', coordinates: rings };
    }

    // MultiPolygon: array of Polygon coordinate arrays
    const polygons = geometry.coordinates.map((poly, pIdx) => {
        if (!Array.isArray(poly) || poly.length === 0) {
            throw createValidationError(`Invalid MultiPolygon.polygon[${pIdx}]: must contain at least one exterior ring`);
        }
        return poly.map((ring, rIdx) => validateLinearRing(ring, `MultiPolygon.polygon[${pIdx}].ring[${rIdx}]`));
    });
    return { type: 'MultiPolygon', coordinates: polygons };
}

/**
 * Validates Point, Polygon, or MultiPolygon geometry for $geoIntersects queries.
 */
function validateQueryGeometry(geometry) {
    if (!geometry || typeof geometry !== 'object') {
        throw createValidationError('Query geometry is required');
    }
    if (geometry.type === 'Point') {
        return { type: 'Point', coordinates: validatePosition(geometry.coordinates, 'Point.coordinates') };
    }
    return validateHazardGeometry(geometry);
}

function parseOptionalDate(value, fieldName) {
    if (value === null || value === undefined || value === '') return null;
    const d = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    if (Number.isNaN(d.getTime())) {
        throw createValidationError(`Invalid date for '${fieldName}'`);
    }
    return d;
}

function normalizeHazardType(rawType) {
    if (typeof rawType !== 'string' || !rawType.trim()) {
        throw createValidationError('hazardType is required');
    }
    const normalized = rawType.trim().toLowerCase().replace(/\s+/g, '_');
    if (!/^[a-z][a-z0-9_-]{1,49}$/.test(normalized)) {
        throw createValidationError(
            `Invalid hazardType '${rawType}': use lowercase letters, digits, underscores, or hyphens (2-50 chars)`
        );
    }
    return normalized;
}

function normalizeSource(rawSource, topLevelIsTestFixture) {
    if (!rawSource || typeof rawSource !== 'object') {
        throw createValidationError('source provenance object is required');
    }
    const provider = typeof rawSource.provider === 'string' ? rawSource.provider.trim() : '';
    const sourceName = typeof rawSource.sourceName === 'string' ? rawSource.sourceName.trim() : '';
    const attribution = typeof rawSource.attribution === 'string' ? rawSource.attribution.trim() : '';

    if (!provider) throw createValidationError('source.provider is required');
    if (!sourceName) throw createValidationError('source.sourceName is required');
    if (!attribution) throw createValidationError('source.attribution is required');

    const retrievedAt = rawSource.retrievedAt !== undefined && rawSource.retrievedAt !== null
        ? parseOptionalDate(rawSource.retrievedAt, 'source.retrievedAt')
        : new Date();

    const isTestFixture = Boolean(topLevelIsTestFixture ?? rawSource.isTestFixture ?? false);

    const normalized = {
        provider,
        sourceName,
        sourceUrl: typeof rawSource.sourceUrl === 'string' && rawSource.sourceUrl.trim() ? rawSource.sourceUrl.trim() : null,
        attribution,
        license: typeof rawSource.license === 'string' && rawSource.license.trim() ? rawSource.license.trim() : null,
        externalId: rawSource.externalId !== undefined && rawSource.externalId !== null && String(rawSource.externalId).trim()
            ? String(rawSource.externalId).trim()
            : null,
        retrievedAt,
        isTestFixture
    };

    // Preserve optional upstream audit provenance fields when provided by acquisition adapters
    if (rawSource.alertLevel !== undefined && rawSource.alertLevel !== null && String(rawSource.alertLevel).trim()) {
        normalized.alertLevel = String(rawSource.alertLevel).trim();
    }
    if (rawSource.episodeId !== undefined && rawSource.episodeId !== null && String(rawSource.episodeId).trim()) {
        normalized.episodeId = String(rawSource.episodeId).trim();
    }
    if (rawSource.country !== undefined && rawSource.country !== null && String(rawSource.country).trim()) {
        normalized.country = String(rawSource.country).trim();
    }
    if (rawSource.iso3 !== undefined && rawSource.iso3 !== null && String(rawSource.iso3).trim()) {
        normalized.iso3 = String(rawSource.iso3).trim().toUpperCase();
    }
    if (rawSource.polygonClass !== undefined && rawSource.polygonClass !== null && String(rawSource.polygonClass).trim()) {
        normalized.polygonClass = String(rawSource.polygonClass).trim();
    }
    if (rawSource.polygonLabel !== undefined && rawSource.polygonLabel !== null && String(rawSource.polygonLabel).trim()) {
        normalized.polygonLabel = String(rawSource.polygonLabel).trim();
    }
    if (rawSource.eventStart !== undefined && rawSource.eventStart !== null) {
        normalized.eventStart = parseOptionalDate(rawSource.eventStart, 'source.eventStart');
    }
    if (rawSource.eventEnd !== undefined && rawSource.eventEnd !== null) {
        normalized.eventEnd = parseOptionalDate(rawSource.eventEnd, 'source.eventEnd');
    }
    if (rawSource.auditProperties && typeof rawSource.auditProperties === 'object' && !Array.isArray(rawSource.auditProperties)) {
        normalized.auditProperties = rawSource.auditProperties;
    }

    return normalized;
}

/**
 * Validates and normalizes a complete hazard zone document for creation.
 */
function buildValidatedHazardZone(input, now = new Date()) {
    if (!input || typeof input !== 'object') {
        throw createValidationError('Hazard zone payload must be an object');
    }

    const zoneId = typeof input.zoneId === 'string' ? input.zoneId.trim() : '';
    if (!zoneId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{1,99}$/.test(zoneId)) {
        throw createValidationError('zoneId is required (2-100 alphanumeric, dot, underscore, colon, or hyphen chars)');
    }

    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 200) {
        throw createValidationError('name is required (max 200 characters)');
    }

    const hazardType = normalizeHazardType(input.hazardType);

    const severity = typeof input.severity === 'string' ? input.severity.trim().toUpperCase() : '';
    if (!VALID_SEVERITIES.includes(severity)) {
        throw createValidationError(`severity must be one of: ${VALID_SEVERITIES.join(', ')}`);
    }

    const verificationStatus = input.verificationStatus !== undefined
        ? String(input.verificationStatus).trim()
        : 'Unverified';
    if (!VALID_VERIFICATION_STATUSES.includes(verificationStatus)) {
        throw createValidationError(`verificationStatus must be one of: ${VALID_VERIFICATION_STATUSES.join(', ')}`);
    }

    // Never automatically activate unverified hazard zones
    const status = input.status !== undefined
        ? String(input.status).trim()
        : 'Draft';
    if (!VALID_STATUSES.includes(status)) {
        throw createValidationError(`status must be one of: ${VALID_STATUSES.join(', ')}`);
    }
    if (status === 'Active' && verificationStatus !== 'Verified') {
        throw createValidationError('Cannot activate an unverified hazard zone: verificationStatus must be Verified first');
    }

    const geometry = validateHazardGeometry(input.geometry);

    let geometryClassification = null;
    if (input.geometryClassification !== undefined && input.geometryClassification !== null && input.geometryClassification !== '') {
        const cls = String(input.geometryClassification).trim().toLowerCase();
        if (!VALID_GEOMETRY_CLASSIFICATIONS.includes(cls)) {
            throw createValidationError(
                `geometryClassification must be one of: ${VALID_GEOMETRY_CLASSIFICATIONS.join(', ')}`
            );
        }
        if (cls === 'point_observation') {
            throw createValidationError('Point observations cannot be stored as polygon hazard zones');
        }
        geometryClassification = cls;
    }

    const source = normalizeSource(input.source, input.isTestFixture);
    const isTestFixture = source.isTestFixture;

    const description = typeof input.description === 'string' ? input.description.trim().slice(0, 2000) : '';

    const validFrom = input.validFrom !== undefined && input.validFrom !== null
        ? parseOptionalDate(input.validFrom, 'validFrom')
        : new Date(now.getTime());
    const validUntil = parseOptionalDate(input.validUntil, 'validUntil');

    if (validFrom && validUntil && validUntil.getTime() <= validFrom.getTime()) {
        throw createValidationError('validUntil must be strictly later than validFrom');
    }

    const timestamp = now instanceof Date ? new Date(now.getTime()) : new Date();

    const doc = {
        zoneId,
        name,
        hazardType,
        severity,
        status,
        verificationStatus,
        isTestFixture,
        geometry,
        source,
        description,
        validFrom,
        validUntil,
        createdAt: timestamp,
        updatedAt: timestamp
    };
    if (geometryClassification) {
        doc.geometryClassification = geometryClassification;
    }
    return doc;
}

/**
 * Ensures MongoDB indexes exist on `geo_hazard_zones`:
 *   1. `geometry_2dsphere`: 2dsphere index on `geometry`
 *   2. `uniq_zone_id`: unique index on `zoneId`
 *   3. `idx_hazard_type_status`: compound index on `{ hazardType: 1, status: 1 }`
 *   4. `idx_status`: index on `{ status: 1 }`
 */
async function ensureHazardZoneIndexes(mongoDb) {
    const col = mongoDb.collection(HAZARD_ZONES_COLLECTION);
    await col.createIndex({ geometry: '2dsphere' }, { name: 'geometry_2dsphere' });
    await col.createIndex({ zoneId: 1 }, { unique: true, name: 'uniq_zone_id' });
    await col.createIndex({ hazardType: 1, status: 1 }, { name: 'idx_hazard_type_status' });
    await col.createIndex({ status: 1 }, { name: 'idx_status' });
    return col.indexes();
}

/**
 * Creates a validated hazard zone document in `geo_hazard_zones`.
 */
async function createHazardZone(mongoDb, input) {
    const doc = buildValidatedHazardZone(input);
    const col = mongoDb.collection(HAZARD_ZONES_COLLECTION);

    try {
        await col.insertOne(doc);
        return doc;
    } catch (err) {
        if (err && (err.code === 11000 || /duplicate key/i.test(err.message || ''))) {
            throw createValidationError(`Hazard zone with zoneId '${doc.zoneId}' already exists`, 409);
        }
        throw err;
    }
}

/**
 * Retrieves hazard zones from `geo_hazard_zones` with optional filters.
 */
async function getHazardZones(mongoDb, filters = {}) {
    const col = mongoDb.collection(HAZARD_ZONES_COLLECTION);
    const query = {};

    if (filters.hazardType) {
        query.hazardType = normalizeHazardType(filters.hazardType);
    }
    if (filters.status) {
        if (!VALID_STATUSES.includes(filters.status)) {
            throw createValidationError(`Invalid status filter '${filters.status}'`);
        }
        query.status = filters.status;
    }
    if (filters.severity) {
        const sev = String(filters.severity).trim().toUpperCase();
        if (!VALID_SEVERITIES.includes(sev)) {
            throw createValidationError(`Invalid severity filter '${filters.severity}'`);
        }
        query.severity = sev;
    }
    if (filters.verificationStatus) {
        if (!VALID_VERIFICATION_STATUSES.includes(filters.verificationStatus)) {
            throw createValidationError(`Invalid verificationStatus filter '${filters.verificationStatus}'`);
        }
        query.verificationStatus = filters.verificationStatus;
    }
    if (filters.excludeTestFixtures === true) {
        query.isTestFixture = { $ne: true };
    } else if (filters.isTestFixture !== undefined) {
        query.isTestFixture = Boolean(filters.isTestFixture);
    }

    const limit = Math.min(Math.max(parseInt(filters.limit, 10) || 100, 1), 500);
    return col.find(query).sort({ updatedAt: -1 }).limit(limit).toArray();
}

/**
 * Retrieves a single hazard zone by its unique `zoneId`.
 */
async function getHazardZoneById(mongoDb, zoneId) {
    if (typeof zoneId !== 'string' || !zoneId.trim()) {
        throw createValidationError('zoneId is required');
    }
    const col = mongoDb.collection(HAZARD_ZONES_COLLECTION);
    return col.findOne({ zoneId: zoneId.trim() });
}

/**
 * Updates an existing hazard zone with full validation & verification guards.
 */
async function updateHazardZone(mongoDb, zoneId, updates) {
    if (typeof zoneId !== 'string' || !zoneId.trim()) {
        throw createValidationError('zoneId is required');
    }
    if (!updates || typeof updates !== 'object') {
        throw createValidationError('Update payload must be an object');
    }

    const col = mongoDb.collection(HAZARD_ZONES_COLLECTION);
    const existing = await col.findOne({ zoneId: zoneId.trim() });
    if (!existing) {
        throw createValidationError(`Hazard zone '${zoneId}' not found`, 404);
    }

    if (updates.zoneId !== undefined && String(updates.zoneId).trim() !== existing.zoneId) {
        throw createValidationError('zoneId is immutable and cannot be changed');
    }

    const merged = {
        zoneId: existing.zoneId,
        name: updates.name !== undefined ? updates.name : existing.name,
        hazardType: updates.hazardType !== undefined ? updates.hazardType : existing.hazardType,
        severity: updates.severity !== undefined ? updates.severity : existing.severity,
        status: updates.status !== undefined ? updates.status : existing.status,
        verificationStatus: updates.verificationStatus !== undefined ? updates.verificationStatus : existing.verificationStatus,
        isTestFixture: updates.isTestFixture !== undefined ? updates.isTestFixture : existing.isTestFixture,
        geometry: updates.geometry !== undefined ? updates.geometry : existing.geometry,
        geometryClassification: updates.geometryClassification !== undefined ? updates.geometryClassification : existing.geometryClassification,
        source: updates.source !== undefined ? { ...existing.source, ...updates.source } : existing.source,
        description: updates.description !== undefined ? updates.description : existing.description,
        validFrom: updates.validFrom !== undefined ? updates.validFrom : existing.validFrom,
        validUntil: updates.validUntil !== undefined ? updates.validUntil : existing.validUntil
    };

    const now = new Date();
    const validated = buildValidatedHazardZone(merged, now);
    validated.createdAt = existing.createdAt;
    validated.updatedAt = now;

    await col.updateOne({ zoneId: existing.zoneId }, { $set: validated });
    return col.findOne({ zoneId: existing.zoneId });
}

/**
 * Deactivates a hazard zone safely by transitioning `status` to `'Inactive'`.
 */
async function deactivateHazardZone(mongoDb, zoneId, { reason = null } = {}) {
    if (typeof zoneId !== 'string' || !zoneId.trim()) {
        throw createValidationError('zoneId is required');
    }
    const col = mongoDb.collection(HAZARD_ZONES_COLLECTION);
    const existing = await col.findOne({ zoneId: zoneId.trim() });
    if (!existing) {
        throw createValidationError(`Hazard zone '${zoneId}' not found`, 404);
    }

    const now = new Date();
    const setFields = {
        status: 'Inactive',
        updatedAt: now,
        deactivatedAt: now
    };
    if (typeof reason === 'string' && reason.trim()) {
        setFields.deactivationReason = reason.trim().slice(0, 500);
    }

    await col.updateOne({ zoneId: existing.zoneId }, { $set: setFields });
    return col.findOne({ zoneId: existing.zoneId });
}

/**
 * Deletes a hazard zone with safety guards:
 *   - Requires a non-empty exact `zoneId`.
 *   - Blocks deleting an `Active` hazard zone unless `{ force: true }` is explicitly passed.
 *   - Strictly targets only `geo_hazard_zones`.
 */
async function deleteHazardZone(mongoDb, zoneId, { force = false } = {}) {
    if (typeof zoneId !== 'string' || !zoneId.trim()) {
        throw createValidationError('zoneId is required');
    }
    const col = mongoDb.collection(HAZARD_ZONES_COLLECTION);
    const existing = await col.findOne({ zoneId: zoneId.trim() });
    if (!existing) {
        throw createValidationError(`Hazard zone '${zoneId}' not found`, 404);
    }

    if (existing.status === 'Active' && !force) {
        throw createValidationError(
            `Cannot delete Active hazard zone '${existing.zoneId}'. Deactivate it first or pass { force: true }.`,
            409
        );
    }

    const res = await col.deleteOne({ zoneId: existing.zoneId });
    return {
        deleted: res.deletedCount === 1,
        zoneId: existing.zoneId,
        previousStatus: existing.status
    };
}

/**
 * Helper: builds verification filter clause for `geo_facilities` queries.
 */
function buildFacilityVerificationQuery(verificationFilter = 'all') {
    if (!VALID_VERIFICATION_FILTERS.includes(verificationFilter)) {
        throw createValidationError(
            `Invalid verificationFilter '${verificationFilter}'. Expected one of: ${VALID_VERIFICATION_FILTERS.join(', ')}`
        );
    }
    if (verificationFilter === 'operational_only') {
        return { isOperational: true, verificationStatus: 'Verified' };
    }
    if (verificationFilter === 'verified_only') {
        return { verificationStatus: 'Verified' };
    }
    if (verificationFilter === 'unverified_only') {
        return { verificationStatus: 'Unverified' };
    }
    return {};
}

/**
 * Strictly partitions facility records so unverified OSM facilities are NEVER
 * presented or counted as confirmed operational resources.
 */
function partitionFacilitiesByVerification(facilities) {
    const verifiedOperational = [];
    const verifiedExternal = [];
    const unverifiedExternal = [];

    for (const fac of facilities) {
        if (fac.isOperational === true && fac.verificationStatus === 'Verified') {
            verifiedOperational.push(fac);
        } else if (fac.verificationStatus === 'Verified') {
            verifiedExternal.push(fac);
        } else {
            unverifiedExternal.push(fac);
        }
    }

    return {
        summary: {
            totalMatched: facilities.length,
            verifiedOperationalCount: verifiedOperational.length,
            verifiedExternalCount: verifiedExternal.length,
            unverifiedExternalCount: unverifiedExternal.length
        },
        verifiedOperational,
        verifiedExternal,
        unverifiedExternal,
        disclaimer: EXPOSURE_DISCLAIMER
    };
}

/**
 * GEOSPATIAL QUERY 1: Finds facilities inside a hazard Polygon/MultiPolygon
 * using MongoDB `$geoWithin`.
 *
 * @param {object} mongoDb
 * @param {string|object} zoneIdOrGeometry - Stored `zoneId` OR raw GeoJSON Polygon/MultiPolygon
 * @param {object} options - `{ verificationFilter, sourceType, limit }`
 */
async function findFacilitiesInHazardZone(mongoDb, zoneIdOrGeometry, options = {}) {
    let zoneMeta = null;
    let geometry = null;

    if (typeof zoneIdOrGeometry === 'string') {
        const zone = await getHazardZoneById(mongoDb, zoneIdOrGeometry);
        if (!zone) {
            throw createValidationError(`Hazard zone '${zoneIdOrGeometry}' not found`, 404);
        }
        zoneMeta = {
            zoneId: zone.zoneId,
            name: zone.name,
            hazardType: zone.hazardType,
            severity: zone.severity,
            status: zone.status,
            verificationStatus: zone.verificationStatus,
            isTestFixture: Boolean(zone.isTestFixture)
        };
        geometry = validateHazardGeometry(zone.geometry);
    } else {
        geometry = validateHazardGeometry(zoneIdOrGeometry);
    }

    const query = {
        ...buildFacilityVerificationQuery(options.verificationFilter || 'all'),
        geometry: {
            $geoWithin: {
                $geometry: geometry
            }
        }
    };
    if (options.sourceType) {
        query.sourceType = String(options.sourceType).trim().toLowerCase();
    }

    const limit = Math.min(Math.max(parseInt(options.limit, 10) || 200, 1), 1000);
    const facCol = mongoDb.collection(FACILITIES_COLLECTION);
    const matched = await facCol.find(query).limit(limit).toArray();

    return {
        zone: zoneMeta,
        queryOperator: '$geoWithin',
        verificationFilter: options.verificationFilter || 'all',
        ...partitionFacilitiesByVerification(matched)
    };
}

/**
 * GEOSPATIAL QUERY 2: Finds hazard zones intersecting a GeoJSON Point,
 * Polygon, or MultiPolygon using MongoDB `$geoIntersects`.
 */
async function findIntersectingHazardZones(mongoDb, geometry, options = {}) {
    const validatedGeom = validateQueryGeometry(geometry);
    const query = {
        geometry: {
            $geoIntersects: {
                $geometry: validatedGeom
            }
        }
    };

    if (options.hazardType) query.hazardType = normalizeHazardType(options.hazardType);
    if (options.status) {
        if (!VALID_STATUSES.includes(options.status)) {
            throw createValidationError(`Invalid status filter '${options.status}'`);
        }
        query.status = options.status;
    }
    if (options.severity) {
        const sev = String(options.severity).trim().toUpperCase();
        if (!VALID_SEVERITIES.includes(sev)) {
            throw createValidationError(`Invalid severity filter '${options.severity}'`);
        }
        query.severity = sev;
    }
    if (options.verificationStatus) {
        if (!VALID_VERIFICATION_STATUSES.includes(options.verificationStatus)) {
            throw createValidationError(`Invalid verificationStatus filter '${options.verificationStatus}'`);
        }
        query.verificationStatus = options.verificationStatus;
    }
    if (options.excludeTestFixtures === true) {
        query.isTestFixture = { $ne: true };
    }

    const limit = Math.min(Math.max(parseInt(options.limit, 10) || 100, 1), 500);
    const col = mongoDb.collection(HAZARD_ZONES_COLLECTION);
    const zones = await col.find(query).limit(limit).toArray();

    return {
        queryOperator: '$geoIntersects',
        count: zones.length,
        zones
    };
}

/**
 * GEOSPATIAL QUERY 3: Finds facilities near a geographical point using
 * MongoDB `$near` (backed by `geo_facilities.geometry_2dsphere`).
 */
async function findNearbyFacilities(mongoDb, {
    longitude,
    latitude,
    maxDistanceMeters = 5000,
    minDistanceMeters = 0,
    verificationFilter = 'all',
    sourceType = null,
    limit = 50
} = {}) {
    const [lon, lat] = validatePosition([Number(longitude), Number(latitude)], 'origin [longitude, latitude]');

    const maxDist = Number(maxDistanceMeters);
    const minDist = Number(minDistanceMeters);
    if (!Number.isFinite(maxDist) || maxDist <= 0 || maxDist > 500000) {
        throw createValidationError('maxDistanceMeters must be a finite number between 1 and 500000');
    }
    if (!Number.isFinite(minDist) || minDist < 0 || minDist >= maxDist) {
        throw createValidationError('minDistanceMeters must be >= 0 and less than maxDistanceMeters');
    }

    const nearSpec = {
        $geometry: {
            type: 'Point',
            coordinates: [lon, lat]
        },
        $maxDistance: maxDist
    };
    if (minDist > 0) {
        nearSpec.$minDistance = minDist;
    }

    const query = {
        ...buildFacilityVerificationQuery(verificationFilter),
        geometry: {
            $near: nearSpec
        }
    };
    if (sourceType) {
        query.sourceType = String(sourceType).trim().toLowerCase();
    }

    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 500);
    const facCol = mongoDb.collection(FACILITIES_COLLECTION);
    const matched = await facCol.find(query).limit(safeLimit).toArray();

    return {
        queryOperator: '$near',
        origin: { type: 'Point', coordinates: [lon, lat] },
        maxDistanceMeters: maxDist,
        minDistanceMeters: minDist,
        verificationFilter,
        ...partitionFacilitiesByVerification(matched)
    };
}

module.exports = {
    HAZARD_ZONES_COLLECTION,
    FACILITIES_COLLECTION,
    KNOWN_HAZARD_TYPES,
    VALID_SEVERITIES,
    VALID_STATUSES,
    VALID_VERIFICATION_STATUSES,
    VALID_VERIFICATION_FILTERS,
    VALID_GEOMETRY_CLASSIFICATIONS,
    EXPOSURE_DISCLAIMER,
    validatePosition,
    validateLinearRing,
    validateHazardGeometry,
    validateQueryGeometry,
    buildValidatedHazardZone,
    ensureHazardZoneIndexes,
    createHazardZone,
    getHazardZones,
    getHazardZoneById,
    updateHazardZone,
    deactivateHazardZone,
    deleteHazardZone,
    partitionFacilitiesByVerification,
    findFacilitiesInHazardZone,
    findIntersectingHazardZones,
    findNearbyFacilities
};
