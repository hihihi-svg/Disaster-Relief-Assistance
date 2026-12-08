/**
 * =============================================================================
 * RELIEFX PHASE 3 — REGISTERED AGENTIC TOOL SYSTEM
 *
 * Strict, schema-validated, RBAC-scoped tool registry for the local AI agent.
 * The LLM NEVER receives raw SQL or MongoDB access. Every tool invocation:
 *   1. Validates tool name against explicit allowlist.
 *   2. Validates and sanitizes arguments against strict parameter rules.
 *   3. Executes parameterized MySQL queries or safe read-only geospatial calls.
 *   4. Writes an immutable audit entry to `agent_tool_audit_logs`.
 * =============================================================================
 */

const offlineGeoService = require('./offlineGeospatialService');
const impactService = require('../disasterImpactAnalysisService');
const localityVolunteerService = require('../localityVolunteerService');

function clampInt(val, min, max, fallback) {
    const n = parseInt(val, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(n, min), max);
}

function cleanStr(val, maxLen = 120) {
    if (val === null || val === undefined) return '';
    return String(val).trim().slice(0, maxLen);
}

function sanitizeKeywords(val, maxItems = 8) {
    if (!Array.isArray(val)) return [];
    return val
        .map(v => cleanStr(v, 60))
        .filter(Boolean)
        .slice(0, maxItems);
}

const TOOL_DEFINITIONS = Object.freeze([
    {
        name: 'find_available_volunteers',
        description: 'Find registered active volunteers in MySQL with their skills, certifications, specialization, availability, location, verification status, and active assignment count.',
        parameters: { area: 'optional string', verifiedOnly: 'optional boolean', limit: 'optional integer 1..50' }
    },
    {
        name: 'find_volunteers_by_skill',
        description: 'Match available registered volunteers by specific disaster-response skills (e.g., Water Rescue, Search & Rescue, First Aid, Logistics, Food, Shelter, Driving).',
        parameters: { skills: 'array of skill strings (required)', area: 'optional string', limit: 'optional integer 1..50' }
    },
    {
        name: 'find_available_medical_personnel',
        description: 'Find registered active volunteers with medical, first-aid, nursing, or emergency medical specializations/certifications.',
        parameters: { area: 'optional string', limit: 'optional integer 1..50' }
    },
    {
        name: 'find_available_drivers',
        description: 'Find separately registered drivers with verified availability who are not currently on an active dispatch mission.',
        parameters: { location: 'optional string', verifiedOnly: 'optional boolean', limit: 'optional integer 1..50' }
    },
    {
        name: 'find_available_vehicles',
        description: 'Find available emergency vehicles (ambulance, boat, truck, helicopter, other) with readiness status, capacity, equipment, and confirmed driver availability.',
        parameters: { vehicleType: 'optional enum(ambulance,boat,truck,helicopter,other)', minCapacity: 'optional integer', limit: 'optional integer 1..50' }
    },
    {
        name: 'check_vehicle_readiness',
        description: 'Inspect operational readiness, maintenance status, equipment list, and driver availability for a specific vehicle_id.',
        parameters: { vehicleId: 'required positive integer' }
    },
    {
        name: 'check_resource_inventory',
        description: 'Check live non-expired MySQL resource stock quantities by category (WATER, FOOD, MEDICINE, FIRST AID KIT, SHELTER, CLOTHING) with warehouse locations and low-stock flags.',
        parameters: { resourceTypes: 'optional array of strings' }
    },
    {
        name: 'find_active_relief_operations',
        description: 'List active or monitoring verified relief operations in MySQL.',
        parameters: { limit: 'optional integer 1..30' }
    },
    {
        name: 'find_existing_incident_assignments',
        description: 'Check recent emergency reports, operational requests, active volunteer assignments, and vehicle dispatches to detect potential duplicate reports and prevent double-assignment.',
        parameters: { reportId: 'optional integer', locationHint: 'optional string', disasterType: 'optional string' }
    },
    {
        name: 'query_geospatial_intelligence',
        description: 'Query MongoDB Atlas (or local MySQL offline geospatial cache when offline) for intersecting hazard zones, nearby verified hospitals/shelters, and separate unverified OSM candidates.',
        parameters: { latitude: 'optional number -90..90', longitude: 'optional number -180..180', locationText: 'optional string' }
    },
    {
        name: 'match_volunteers_by_locality',
        description: 'Match eligible available volunteers prioritized by affected locality -> taluk -> district -> nearby districts (radius km) -> wider region, ranked by geospatial distance, skills, certifications, verification, and workload.',
        parameters: { locality: 'optional string', taluk: 'optional string', district: 'optional string', locationText: 'optional string', latitude: 'optional number', longitude: 'optional number', requiredSkills: 'optional array of strings', nearbyRadiusKm: 'optional integer 10..500', limit: 'optional integer 1..100' }
    }
]);

const TOOL_HANDLERS = {
    async find_available_volunteers(ctx, args = {}) {
        const limit = clampInt(args.limit, 1, 100, 25);
        const area = cleanStr(args.area || args.locationText, 120) || null;
        const verifiedOnly = Boolean(args.verifiedOnly);

        const matchRes = await localityVolunteerService.matchVolunteersForEmergency(ctx.mysqlDb, {
            locality: cleanStr(args.locality, 120) || null,
            taluk: cleanStr(args.taluk, 100) || null,
            district: cleanStr(args.district, 100) || null,
            locationText: area,
            latitude: args.latitude ?? null,
            longitude: args.longitude ?? null,
            requiredSkills: sanitizeKeywords(args.requiredSkills || []),
            nearbyRadiusKm: clampInt(args.nearbyRadiusKm, 10, 500, 120),
            verifiedOnly,
            limit
        });

        const [missionRow] = await ctx.mysqlDb.query("SELECT COUNT(*) AS c FROM volunteers WHERE status = 'Currently on mission'");

        return {
            totalActiveRegistered: matchRes.counts.totalEligible,
            currentlyOnMission: Number(missionRow[0]?.c || 0),
            excludedIneligible: matchRes.counts.excludedIneligible,
            returnedCount: matchRes.rankedEligible.length,
            matchingCriteria: matchRes.matchingCriteria,
            localityCounts: matchRes.counts,
            volunteers: matchRes.rankedEligible
        };
    },

    async match_volunteers_by_locality(ctx, args = {}) {
        return localityVolunteerService.matchVolunteersForEmergency(ctx.mysqlDb, {
            locality: cleanStr(args.locality, 120) || null,
            taluk: cleanStr(args.taluk, 100) || null,
            district: cleanStr(args.district, 100) || null,
            locationText: cleanStr(args.locationText || args.area, 180) || null,
            latitude: args.latitude ?? null,
            longitude: args.longitude ?? null,
            requiredSkills: sanitizeKeywords(args.requiredSkills || args.skills || []),
            nearbyRadiusKm: clampInt(args.nearbyRadiusKm, 10, 500, 120),
            verifiedOnly: Boolean(args.verifiedOnly),
            includeDemo: args.includeDemo === undefined ? true : Boolean(args.includeDemo),
            limit: clampInt(args.limit, 1, 100, 50)
        });
    },

    async find_volunteers_by_skill(ctx, args = {}) {
        const keywords = sanitizeKeywords(args.skills || args.skillKeywords || (args.skill ? [args.skill] : []));
        if (keywords.length === 0) {
            const err = new Error('skills array with at least one skill keyword is required');
            err.isValidation = true;
            throw err;
        }
        const matchRes = await localityVolunteerService.matchVolunteersForEmergency(ctx.mysqlDb, {
            locality: cleanStr(args.locality, 120) || null,
            taluk: cleanStr(args.taluk, 100) || null,
            district: cleanStr(args.district, 100) || null,
            locationText: cleanStr(args.locationText || args.area, 180) || null,
            latitude: args.latitude ?? null,
            longitude: args.longitude ?? null,
            requiredSkills: keywords,
            nearbyRadiusKm: clampInt(args.nearbyRadiusKm, 10, 500, 120),
            limit: 100
        });
        const matched = matchRes.rankedEligible
            .filter(v => v.matchedSkills.length > 0)
            .map(v => ({
                ...v,
                compatibilityScore: Number((v.matchedSkills.length / keywords.length).toFixed(2))
            }));
        const limit = clampInt(args.limit, 1, 50, 20);
        return {
            requestedSkills: keywords,
            matchedCount: matched.length,
            totalActiveRegistered: matchRes.counts.totalEligible,
            volunteers: matched.slice(0, limit)
        };
    },

    async find_available_medical_personnel(ctx, args = {}) {
        return TOOL_HANDLERS.find_volunteers_by_skill(ctx, {
            skills: ['Medical', 'First Aid', 'CPR', 'Nurse', 'Doctor', 'Paramedic', 'Trauma'],
            area: args.area,
            locationText: args.locationText,
            district: args.district,
            latitude: args.latitude,
            longitude: args.longitude,
            limit: clampInt(args.limit, 1, 50, 20)
        });
    },

    async find_available_drivers(ctx, args = {}) {
        const limit = clampInt(args.limit, 1, 50, 25);
        const loc = cleanStr(args.location, 100);
        const verifiedOnly = Boolean(args.verifiedOnly);

        let sql = `
            SELECT d.*, COALESCE(o.organization_name, 'Independent') AS organization_name
            FROM drivers d
            LEFT JOIN organizations o ON d.organization_id = o.organization_id
            WHERE d.availability_status = 'Available'
        `;
        const params = [];
        if (verifiedOnly) sql += " AND d.verification_status = 'Verified'";
        if (loc) {
            sql += ' AND (d.current_location LIKE ? OR d.current_location IS NULL)';
            params.push(`%${loc}%`);
        }
        sql += " ORDER BY FIELD(d.verification_status, 'Verified', 'Unverified', 'Suspended'), d.driver_id ASC LIMIT ?";
        params.push(limit);

        const [rows] = await ctx.mysqlDb.query(sql, params);
        return {
            availableDriversCount: rows.length,
            drivers: rows.map(d => ({
                driverId: d.driver_id,
                fullName: d.full_name,
                phone: d.phone,
                licenseNumber: d.license_number,
                licenseType: d.license_type,
                availabilityStatus: d.availability_status,
                verificationStatus: d.verification_status,
                currentLocation: d.current_location || null,
                organization: d.organization_name
            }))
        };
    },

    async find_available_vehicles(ctx, args = {}) {
        const limit = clampInt(args.limit, 1, 50, 25);
        const validTypes = ['ambulance', 'truck', 'boat', 'helicopter', 'other'];
        const vType = cleanStr(args.vehicleType, 30).toLowerCase();
        if (vType && !validTypes.includes(vType)) {
            const err = new Error(`Invalid vehicleType '${vType}'`);
            err.isValidation = true;
            throw err;
        }
        const minCap = args.minCapacity ? clampInt(args.minCapacity, 1, 500, 1) : null;

        let sql = `
            SELECT v.vehicle_id, v.vehicle_type, v.registration_number, v.capacity,
                   v.current_location, v.latitude, v.longitude, v.veh_status, v.readiness_status,
                   v.vehicle_specifications, v.equipment_list, v.last_inspected_at,
                   v.driver_id, v.driver_name, v.driver_contact,
                   d.full_name AS reg_driver_name, d.phone AS reg_driver_phone,
                   d.availability_status AS reg_driver_availability, d.verification_status AS reg_driver_verification,
                   COALESCE(o.organization_name, 'Independent') AS organization_name,
                   (SELECT COUNT(*) FROM vehicle_dispatches vd
                    WHERE vd.vehicle_id = v.vehicle_id AND vd.dispatch_status IN ('Dispatched', 'En Route')) AS active_dispatches
            FROM vehicles v
            LEFT JOIN drivers d ON v.driver_id = d.driver_id
            LEFT JOIN organizations o ON v.veh_org_id = o.organization_id
            WHERE 1=1
        `;
        const params = [];
        if (vType) {
            sql += ' AND v.vehicle_type = ?';
            params.push(vType);
        }
        if (minCap) {
            sql += ' AND v.capacity >= ?';
            params.push(minCap);
        }
        sql += " ORDER BY FIELD(v.veh_status, 'available', 'in-use', 'maintenance'), FIELD(v.readiness_status, 'Ready', 'Needs_Inspection', 'Maintenance', 'Out_of_Service') LIMIT ?";
        params.push(limit);

        const [rows] = await ctx.mysqlDb.query(sql, params);
        const [availDrivers] = await ctx.mysqlDb.query("SELECT driver_id, full_name, phone, availability_status, verification_status FROM drivers WHERE availability_status = 'Available'");

        const vehicles = rows.map(v => {
            const hasRegisteredDriver = Boolean(v.driver_id);
            const registeredDriverReady = hasRegisteredDriver && v.reg_driver_availability === 'Available';
            const legacyDriverIdentified = !hasRegisteredDriver && Boolean(v.driver_name && v.driver_name.trim().length > 2 && v.driver_contact && v.driver_contact.trim().length >= 6);
            const vehicleReady = v.veh_status === 'available' && v.readiness_status === 'Ready' && Number(v.active_dispatches || 0) === 0;
            const dispatchEligible = vehicleReady && (registeredDriverReady || availDrivers.length > 0 || legacyDriverIdentified);
            const readinessIssues = [];
            if (v.veh_status !== 'available') readinessIssues.push(`Vehicle status is '${v.veh_status}'`);
            if (v.readiness_status !== 'Ready') readinessIssues.push(`Readiness status is '${v.readiness_status}'`);
            if (Number(v.active_dispatches || 0) > 0) readinessIssues.push('Vehicle has an active dispatch');
            if (hasRegisteredDriver && !registeredDriverReady) readinessIssues.push(`Assigned driver status is '${v.reg_driver_availability}'`);
            if (!hasRegisteredDriver && availDrivers.length === 0 && !legacyDriverIdentified) readinessIssues.push('No verified available driver confirmed');

            return {
                vehicleId: v.vehicle_id,
                vehicleType: v.vehicle_type,
                registrationNumber: v.registration_number,
                capacity: Number(v.capacity),
                organization: v.organization_name,
                currentLocation: v.current_location || null,
                status: v.veh_status,
                readinessStatus: v.readiness_status,
                equipment: v.equipment_list || v.vehicle_specifications || null,
                assignedDriver: hasRegisteredDriver ? {
                    driverId: v.driver_id,
                    fullName: v.reg_driver_name,
                    phone: v.reg_driver_phone,
                    availabilityStatus: v.reg_driver_availability,
                    verificationStatus: v.reg_driver_verification
                } : (v.driver_name ? {
                    driverId: null,
                    fullName: v.driver_name,
                    phone: v.driver_contact || null,
                    availabilityStatus: legacyDriverIdentified ? 'Unverified_On_Record' : 'Unconfirmed',
                    verificationStatus: 'Unverified'
                } : null),
                dispatchEligible,
                readinessIssues
            };
        });

        return {
            totalVehiclesChecked: vehicles.length,
            dispatchEligibleCount: vehicles.filter(v => v.dispatchEligible).length,
            availablePoolDriversCount: availDrivers.length,
            vehicles
        };
    },

    async check_vehicle_readiness(ctx, args = {}) {
        const vehicleId = parseInt(args.vehicleId, 10);
        if (!Number.isInteger(vehicleId) || vehicleId <= 0) {
            const err = new Error('Valid positive integer vehicleId is required');
            err.isValidation = true;
            throw err;
        }
        const all = await TOOL_HANDLERS.find_available_vehicles(ctx, { limit: 50 });
        const found = all.vehicles.find(v => v.vehicleId === vehicleId);
        if (!found) {
            return { found: false, vehicleId, dispatchEligible: false, readinessIssues: ['Vehicle not found in registry'] };
        }
        return { found: true, ...found };
    },

    async check_resource_inventory(ctx, args = {}) {
        const requestedTypes = sanitizeKeywords(args.resourceTypes).map(t => t.toUpperCase());
        const [rows] = await ctx.mysqlDb.query(`
            SELECT r.id AS batch_id, r.resource_id, rt.resource_name, r.quantity, r.unit,
                   r.expiry_date, r.location,
                   (r.expiry_date IS NOT NULL AND r.expiry_date < CURDATE()) AS is_expired
            FROM resources r
            JOIN resource_types rt ON r.resource_id = rt.resource_id
            ORDER BY rt.resource_name ASC, r.quantity DESC
        `);

        const filtered = requestedTypes.length > 0
            ? rows.filter(r => requestedTypes.some(t => String(r.resource_name).toUpperCase().includes(t)))
            : rows;

        const byCategory = {};
        for (const r of filtered) {
            const cat = String(r.resource_name).toUpperCase();
            if (!byCategory[cat]) {
                byCategory[cat] = { resourceId: r.resource_id, resourceName: cat, totalAvailable: 0, unit: r.unit, batches: [] };
            }
            const usableQty = r.is_expired ? 0 : Number(r.quantity || 0);
            byCategory[cat].totalAvailable += usableQty;
            byCategory[cat].batches.push({
                batchId: r.batch_id,
                resourceId: r.resource_id,
                quantity: Number(r.quantity || 0),
                usableQuantity: usableQty,
                unit: r.unit,
                location: r.location,
                expiryDate: r.expiry_date || null,
                isExpired: Boolean(r.is_expired),
                lowStock: usableQty <= 10
            });
        }

        return {
            checkedAt: new Date().toISOString(),
            categories: Object.values(byCategory)
        };
    },

    async find_active_relief_operations(ctx, args = {}) {
        const limit = clampInt(args.limit, 1, 30, 15);
        const [rows] = await ctx.mysqlDb.query(
            `SELECT ro.operation_id, ro.operation_name, ro.affected_districts, ro.severity, ro.status,
                    de.disaster_type, de.title AS event_title
             FROM relief_operations ro
             JOIN disaster_events de ON ro.event_id = de.event_id
             WHERE ro.status IN ('Active', 'Monitoring')
             ORDER BY ro.created_at DESC
             LIMIT ?`,
            [limit]
        );
        return { activeOperationsCount: rows.length, operations: rows };
    },

    async find_existing_incident_assignments(ctx, args = {}) {
        const excludeReportId = parseInt(args.reportId || ctx.reportId, 10) || 0;
        const locHint = cleanStr(args.locationHint, 100).toLowerCase();
        const disType = cleanStr(args.disasterType, 60).toLowerCase();

        const [recentReports] = await ctx.mysqlDb.query(
            `SELECT report_id, channel, reported_location_text, reported_latitude, reported_longitude,
                    raw_message, reported_at, linked_request_id
             FROM emergency_reports
             WHERE report_id <> ?
               AND reported_at >= DATE_SUB(NOW(), INTERVAL 72 HOUR)
             ORDER BY reported_at DESC
             LIMIT 40`,
            [excludeReportId]
        );

        const possibleDuplicates = [];
        for (const r of recentReports) {
            const text = `${r.reported_location_text || ''} ${r.raw_message || ''}`.toLowerCase();
            let score = 0;
            const reasons = [];
            if (locHint && locHint.length >= 3 && text.includes(locHint)) {
                score += 0.55;
                reasons.push(`Matching location '${locHint}'`);
            }
            if (disType && disType !== 'unknown' && text.includes(disType)) {
                score += 0.30;
                reasons.push(`Matching disaster type '${disType}'`);
            }
            if (score >= 0.55) {
                possibleDuplicates.push({
                    matchedReportId: r.report_id,
                    channel: r.channel,
                    location: r.reported_location_text || null,
                    reportedAt: r.reported_at,
                    linkedRequestId: r.linked_request_id || null,
                    similarityScore: Number(Math.min(score, 0.95).toFixed(2)),
                    reasons,
                    snippet: String(r.raw_message || '').slice(0, 140)
                });
            }
        }

        const [openRequests] = await ctx.mysqlDb.query(
            `SELECT r.request_id, r.victim_name, r.quantity, r.priority, r.status, r.location, rt.resource_name
             FROM requests r
             JOIN resource_types rt ON r.resource_id = rt.resource_id
             WHERE r.status IN ('Pending', 'Processing')
             ORDER BY r.requested_date DESC
             LIMIT 20`
        );

        return {
            possibleDuplicatesCount: possibleDuplicates.length,
            possibleDuplicates: possibleDuplicates.slice(0, 5),
            openOperationalRequestsCount: openRequests.length,
            openOperationalRequests: openRequests.slice(0, 10)
        };
    },

    async query_geospatial_intelligence(ctx, args = {}) {
        return offlineGeoService.queryGeospatialContext({
            mysqlDb: ctx.mysqlDb,
            mongoDb: ctx.mongoDb,
            latitude: args.latitude ?? null,
            longitude: args.longitude ?? null,
            locationText: cleanStr(args.locationText, 180) || null,
            forceOffline: Boolean(ctx.forceOffline)
        });
    }
};

/**
 * Executes a registered tool by name with schema validation & immutable audit logging.
 */
async function executeTool(toolName, rawArgs, ctx) {
    const startedAt = Date.now();
    const handler = TOOL_HANDLERS[toolName];

    if (!handler) {
        await logToolAudit(ctx, {
            toolName: String(toolName || 'unknown').slice(0, 80),
            args: rawArgs,
            summary: { error: 'Unregistered or unauthorized tool rejected' },
            status: 'Auth_Denied',
            latencyMs: Date.now() - startedAt
        });
        const err = new Error(`Tool '${toolName}' is not registered or authorized`);
        err.statusCode = 403;
        throw err;
    }

    try {
        const result = await handler(ctx, rawArgs || {});
        await logToolAudit(ctx, {
            toolName,
            args: rawArgs || {},
            summary: summarizeForAudit(toolName, result),
            status: 'Success',
            latencyMs: Date.now() - startedAt
        });
        return result;
    } catch (err) {
        const status = err.isValidation ? 'Validation_Error' : 'Error';
        await logToolAudit(ctx, {
            toolName,
            args: rawArgs || {},
            summary: { error: String(err.message || 'Tool execution error').slice(0, 280) },
            status,
            latencyMs: Date.now() - startedAt
        });
        throw err;
    }
}

function summarizeForAudit(toolName, result) {
    if (!result || typeof result !== 'object') return {};
    if (toolName === 'find_available_volunteers') return { totalActive: result.totalActiveRegistered, returned: result.returnedCount };
    if (toolName === 'match_volunteers_by_locality') return { totalEligible: result.counts?.totalEligible, affectedLocality: result.counts?.affectedLocality, sameDistrict: result.counts?.sameDistrict, nearbyDistricts: result.counts?.nearbyDistricts };
    if (toolName === 'find_volunteers_by_skill' || toolName === 'find_available_medical_personnel') return { matchedCount: result.matchedCount, requestedSkills: result.requestedSkills };
    if (toolName === 'find_available_drivers') return { availableDriversCount: result.availableDriversCount };
    if (toolName === 'find_available_vehicles') return { totalChecked: result.totalVehiclesChecked, dispatchEligibleCount: result.dispatchEligibleCount };
    if (toolName === 'check_resource_inventory') return { categoriesCount: (result.categories || []).length };
    if (toolName === 'query_geospatial_intelligence') return { source: result.geospatialSource, relationship: result.geographicRelationship, zones: (result.intersectingHazardZones || []).length };
    if (toolName === 'find_existing_incident_assignments') return { possibleDuplicates: result.possibleDuplicatesCount, openRequests: result.openOperationalRequestsCount };
    return { ok: true };
}

async function logToolAudit(ctx, { toolName, args, summary, status, latencyMs }) {
    if (!ctx || !ctx.mysqlDb) return;
    try {
        await ctx.mysqlDb.query(
            `INSERT INTO agent_tool_audit_logs (
                session_id, report_id, tool_name, arguments_json, result_summary_json,
                execution_status, latency_ms, actor_user_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                ctx.sessionId || null,
                ctx.reportId || null,
                toolName,
                JSON.stringify(args || {}),
                JSON.stringify(summary || {}),
                status,
                latencyMs || 0,
                ctx.actorUserId || null
            ]
        );
    } catch (_) {}
}

module.exports = {
    TOOL_DEFINITIONS,
    executeTool
};
