/**
 * =============================================================================
 * RELIEFX — DISASTER OPERATIONS, EXTERNAL INGESTION & FACILITY DISCOVERY ROUTES
 * Mounted under /dashboard (protected by existing isAdmin RBAC middleware).
 * =============================================================================
 */

const express = require('express');
const disasterService = require('../services/disasterIngestionService');
const facilityService = require('../services/facilityDiscoveryService');
const operationsService = require('../services/operationsService');

function createDisasterOperationsRouter(db, fetchImpl) {
    const router = express.Router();
    const getFetch = () => fetchImpl || global.fetch;

    // -------------------------------------------------------------------------
    // PHASE B: EXTERNAL DISASTER INGESTION & PROVENANCE
    // -------------------------------------------------------------------------

    router.get('/disasters', async (req, res) => {
        try {
            const { classification, verification_status, source, search } = req.query;
            let query = `
                SELECT de.*, COALESCE(u.fname, '') AS verified_by_name,
                       (SELECT COUNT(*) FROM relief_operations ro WHERE ro.event_id = de.event_id) AS operation_count
                FROM disaster_events de
                LEFT JOIN users u ON de.verified_by = u.user_id
                WHERE 1=1
            `;
            const params = [];
            if (classification) {
                query += ' AND de.event_classification = ?';
                params.push(classification);
            }
            if (verification_status) {
                query += ' AND de.verification_status = ?';
                params.push(verification_status);
            }
            if (source) {
                query += ' AND de.source_name LIKE ?';
                params.push(`%${source}%`);
            }
            if (search) {
                query += ' AND (de.title LIKE ? OR de.disaster_type LIKE ? OR de.state_region LIKE ? OR de.district LIKE ? OR de.location_text LIKE ?)';
                const like = `%${search}%`;
                params.push(like, like, like, like, like);
            }
            query += ' ORDER BY de.retrieved_at DESC, de.event_id DESC LIMIT 100';
            const [rows] = await db.query(query, params);
            res.json(rows);
        } catch (err) {
            console.error('Error fetching disaster events:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.get('/disasters/import-runs', async (req, res) => {
        try {
            const [rows] = await db.query(`
                SELECT r.*, COALESCE(u.fname, 'System') AS triggered_by_name
                FROM data_import_runs r
                LEFT JOIN users u ON r.triggered_by = u.user_id
                ORDER BY r.started_at DESC, r.run_id DESC
                LIMIT 30
            `);
            res.json(rows);
        } catch (err) {
            console.error('Error fetching import runs:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.post('/disasters/ingest', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await disasterService.runApiIngestion(db, {
                source: req.body.source || 'hdx',
                query: req.body.query,
                limit: req.body.limit,
                resource_id: req.body.resource_id,
                bypassCache: Boolean(req.body.bypassCache),
                triggeredBy: adminUserId
            }, getFetch());

            const statusCode = result.status === 'Failed' ? 502 : 200;
            res.status(statusCode).json(result);
        } catch (err) {
            console.error('Disaster API ingestion error:', err);
            res.status(500).json({ error: err.message || 'Ingestion failed' });
        }
    });

    router.post('/disasters/import', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await disasterService.runManualImport(db, {
                format: req.body.format || 'json',
                content: req.body.content,
                source_name: req.body.source_name,
                source_url: req.body.source_url,
                source_license: req.body.source_license,
                triggeredBy: adminUserId
            });
            const statusCode = result.status === 'Failed' ? 400 : 201;
            res.status(statusCode).json(result);
        } catch (err) {
            console.error('Manual disaster import error:', err);
            res.status(500).json({ error: err.message || 'Manual import failed' });
        }
    });

    // -------------------------------------------------------------------------
    // PHASE C: ADMIN VERIFICATION & RELIEF OPERATIONS
    // -------------------------------------------------------------------------

    router.put('/disasters/:eventId/verify', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await operationsService.verifyDisasterEvent(db, req.params.eventId, req.body, adminUserId);
            const [rows] = await db.query('SELECT * FROM disaster_events WHERE event_id = ?', [req.params.eventId]);
            res.json({ message: 'Disaster event verification updated', ...result, record: rows[0] || null });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Verification failed' });
        }
    });

    router.delete('/disasters/:eventId', async (req, res) => {
        try {
            const [del] = await db.query('DELETE FROM disaster_events WHERE event_id = ?', [req.params.eventId]);
            if (!del || del.affectedRows === 0) {
                return res.status(404).json({ error: 'Disaster event not found' });
            }
            res.json({ message: 'Disaster event deleted successfully', event_id: Number(req.params.eventId) });
        } catch (err) {
            if (err.code === 'ER_ROW_IS_REFERENCED_2') {
                return res.status(409).json({ error: 'Cannot delete disaster event because it is linked to an active or historical relief operation' });
            }
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.get('/operations', async (req, res) => {
        try {
            const { status, severity } = req.query;
            let query = `
                SELECT ro.*,
                       de.title AS event_title, de.disaster_type, de.source_name, de.source_url,
                       de.source_license, de.event_date, de.retrieved_at, de.event_classification,
                       COALESCE(uc.fname, 'Admin') AS created_by_name,
                       (SELECT COUNT(*) FROM requests r WHERE r.operation_id = ro.operation_id) AS total_requests,
                       (SELECT COUNT(*) FROM requests r WHERE r.operation_id = ro.operation_id AND r.status = 'Completed') AS completed_requests,
                       (SELECT COUNT(*) FROM operation_resource_allocations a WHERE a.operation_id = ro.operation_id AND a.delivery_status <> 'Cancelled') AS total_allocations,
                       (SELECT COUNT(*) FROM operation_resource_allocations a WHERE a.operation_id = ro.operation_id AND a.delivery_status = 'Delivered') AS delivered_allocations,
                       (SELECT COUNT(*) FROM operation_volunteers ov WHERE ov.operation_id = ro.operation_id) AS assigned_volunteers,
                       (SELECT COUNT(*) FROM vehicle_dispatches vd WHERE vd.operation_id = ro.operation_id) AS total_dispatches
                FROM relief_operations ro
                JOIN disaster_events de ON ro.event_id = de.event_id
                LEFT JOIN users uc ON ro.created_by = uc.user_id
                WHERE 1=1
            `;
            const params = [];
            if (status) {
                query += ' AND ro.status = ?';
                params.push(status);
            }
            if (severity) {
                query += ' AND ro.severity = ?';
                params.push(severity.toUpperCase());
            }
            query += ' ORDER BY FIELD(ro.status, "Active", "Monitoring", "Closed"), ro.created_at DESC';
            const [rows] = await db.query(query, params);
            res.json(rows);
        } catch (err) {
            console.error('Error fetching relief operations:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.get('/operations/:id', async (req, res) => {
        const opId = parseInt(req.params.id, 10);
        try {
            const [ops] = await db.query(`
                SELECT ro.*,
                       de.title AS event_title, de.disaster_type, de.source_name, de.source_url,
                       de.source_license, de.event_date, de.retrieved_at, de.event_classification, de.verification_status
                FROM relief_operations ro
                JOIN disaster_events de ON ro.event_id = de.event_id
                WHERE ro.operation_id = ?
            `, [opId]);
            if (ops.length === 0) {
                return res.status(404).json({ error: 'Relief operation not found' });
            }
            const op = ops[0];

            const [linkedRequests] = await db.query(`
                SELECT r.request_id, r.victim_name, r.quantity, r.priority, r.status, r.location, r.requested_date,
                       rt.resource_name, u.fname AS user_name
                FROM requests r
                JOIN resource_types rt ON r.resource_id = rt.resource_id
                JOIN users u ON r.user_id = u.user_id
                WHERE r.operation_id = ?
                ORDER BY r.requested_date DESC
            `, [opId]);

            const [allocations] = await db.query(`
                SELECT a.*, rt.resource_name, res.unit, res.location AS warehouse_location,
                       COALESCE(u.fname, 'Admin') AS allocated_by_name
                FROM operation_resource_allocations a
                JOIN resources res ON a.resource_item_id = res.id
                JOIN resource_types rt ON res.resource_id = rt.resource_id
                LEFT JOIN users u ON a.allocated_by = u.user_id
                WHERE a.operation_id = ?
                ORDER BY a.allocated_at DESC
            `, [opId]);

            const [volunteers] = await db.query(`
                SELECT ov.operation_id, ov.volunteer_id, ov.role_note, ov.assigned_at,
                       u.fname AS volunteer_name, u.email AS volunteer_email,
                       v.availability, v.vol_area, v.status AS volunteer_status,
                       COALESCE(GROUP_CONCAT(s.skill_name SEPARATOR ', '), '') AS skills
                FROM operation_volunteers ov
                JOIN volunteers v ON ov.volunteer_id = v.volunteer_id
                JOIN users u ON v.user_id = u.user_id
                LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
                LEFT JOIN skills s ON vs.skill_id = s.skill_id
                WHERE ov.operation_id = ?
                GROUP BY ov.operation_id, ov.volunteer_id, ov.role_note, ov.assigned_at,
                         u.fname, u.email, v.availability, v.vol_area, v.status
            `, [opId]);

            const [dispatches] = await db.query(`
                SELECT vd.dispatch_id, vd.request_id, vd.vehicle_id, vd.dispatch_status, vd.notes,
                       vd.dispatched_at, vd.completed_at, v.vehicle_type, v.registration_number, v.driver_name
                FROM vehicle_dispatches vd
                JOIN vehicles v ON vd.vehicle_id = v.vehicle_id
                WHERE vd.operation_id = ?
                ORDER BY vd.dispatched_at DESC
            `, [opId]);

            const [auditLogs] = await db.query(`
                SELECT a.*, COALESCE(u.fname, 'System') AS actor_name
                FROM operation_audit_logs a
                LEFT JOIN users u ON a.actor_user_id = u.user_id
                WHERE (a.entity_type = 'relief_operation' AND a.entity_id = ?)
                   OR (a.entity_type = 'disaster_event' AND a.entity_id = ?)
                ORDER BY a.created_at DESC, a.audit_id DESC
                LIMIT 25
            `, [opId, op.event_id]);

            let nearbyFacilities = null;
            if (op.latitude !== null && op.longitude !== null) {
                try {
                    nearbyFacilities = await facilityService.findNearbyFacilities(db, {
                        latitude: op.latitude,
                        longitude: op.longitude,
                        radiusKm: 50
                    });
                } catch (e) {}
            }

            res.json({
                operation: op,
                requests: linkedRequests,
                allocations,
                volunteers,
                dispatches,
                nearby_facilities: nearbyFacilities,
                audit_logs: auditLogs
            });
        } catch (err) {
            console.error('Error fetching operation detail:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.post('/operations', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await operationsService.createReliefOperation(db, req.body, adminUserId);
            res.status(201).json({ message: 'Relief operation created successfully', ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to create relief operation' });
        }
    });

    router.put('/operations/:id', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await operationsService.updateReliefOperation(db, req.params.id, req.body, adminUserId);
            res.json({ message: 'Relief operation updated successfully', ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update relief operation' });
        }
    });

    router.put('/operations/:id/close', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await operationsService.closeReliefOperation(db, req.params.id, req.body.closure_notes, adminUserId);
            res.json({ message: 'Relief operation closed successfully', ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to close operation' });
        }
    });

    router.get('/audit-logs', async (req, res) => {
        try {
            const [rows] = await db.query(`
                SELECT a.*, COALESCE(u.fname, 'System') AS actor_name
                FROM operation_audit_logs a
                LEFT JOIN users u ON a.actor_user_id = u.user_id
                ORDER BY a.created_at DESC, a.audit_id DESC
                LIMIT 50
            `);
            res.json(rows);
        } catch (err) {
            console.error('Error fetching audit logs:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // -------------------------------------------------------------------------
    // PHASE D: REAL FACILITY DISCOVERY & GEOGRAPHIC VISUALIZATION
    // -------------------------------------------------------------------------

    router.get('/facilities/external', async (req, res) => {
        try {
            const { verification_status, facility_type, search } = req.query;
            let query = `
                SELECT ef.*, COALESCE(u.fname, '') AS verified_by_name
                FROM external_facilities ef
                LEFT JOIN users u ON ef.verified_by = u.user_id
                WHERE 1=1
            `;
            const params = [];
            if (verification_status) {
                query += ' AND ef.verification_status = ?';
                params.push(verification_status);
            }
            if (facility_type) {
                query += ' AND ef.facility_type = ?';
                params.push(facility_type);
            }
            if (search) {
                query += ' AND (ef.facility_name LIKE ? OR ef.address LIKE ? OR ef.locality LIKE ?)';
                const like = `%${search}%`;
                params.push(like, like, like);
            }
            query += ' ORDER BY ef.imported_at DESC, ef.ext_facility_id DESC LIMIT 150';
            const [rows] = await db.query(query, params);
            res.json(rows);
        } catch (err) {
            console.error('Error fetching external facilities:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.post('/facilities/discover', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await facilityService.discoverOsmFacilities(db, {
                latitude: req.body.latitude,
                longitude: req.body.longitude,
                radiusKm: req.body.radius_km || req.body.radiusKm || 5,
                locality: req.body.locality,
                bypassCache: Boolean(req.body.bypassCache),
                triggeredBy: adminUserId
            }, getFetch());
            const statusCode = result.status === 'Failed' ? 502 : 200;
            res.status(statusCode).json(result);
        } catch (err) {
            res.status(500).json({ error: err.message || 'Facility discovery failed' });
        }
    });

    router.post('/facilities/import', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await facilityService.importManualFacilities(db, {
                format: req.body.format || 'json',
                content: req.body.content,
                source_name: req.body.source_name,
                source_license: req.body.source_license,
                triggeredBy: adminUserId
            });
            const statusCode = result.status === 'Failed' ? 400 : 201;
            res.status(statusCode).json(result);
        } catch (err) {
            res.status(500).json({ error: err.message || 'Manual facility import failed' });
        }
    });

    router.put('/facilities/external/:extId/verify', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await facilityService.verifyAndPromoteFacility(db, req.params.extId, req.body, adminUserId);
            res.json({ message: 'External facility verification saved', ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Facility verification failed' });
        }
    });

    router.get('/facilities/nearby', async (req, res) => {
        try {
            const result = await facilityService.findNearbyFacilities(db, {
                latitude: req.query.latitude,
                longitude: req.query.longitude,
                radiusKm: req.query.radius_km || req.query.radiusKm || 50
            });
            res.json(result);
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Nearby discovery failed' });
        }
    });

    router.get('/geo/map-data', async (req, res) => {
        try {
            const [disasters] = await db.query(
                'SELECT event_id, title, disaster_type, source_name, event_date, retrieved_at, event_classification, verification_status, latitude, longitude, location_text FROM disaster_events WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
            );
            const [operations] = await db.query(
                'SELECT operation_id, event_id, operation_name, affected_districts, severity, status, latitude, longitude, created_at FROM relief_operations WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
            );
            const [hospitals] = await db.query(
                'SELECT hospital_id, name, capacity, current_occupancy, location, latitude, longitude, osm_id FROM hospitals WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
            );
            const [shelters] = await db.query(
                'SELECT shelter_id, name, capacity, current_occupancy, address, latitude, longitude, osm_id FROM shelters WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
            );
            const [reliefCenters] = await db.query(
                'SELECT id, center_name, location, latitude, longitude FROM relief_centers WHERE latitude IS NOT NULL AND longitude IS NOT NULL'
            );
            const [externalFacilities] = await db.query(
                'SELECT ext_facility_id, facility_name, facility_type, latitude, longitude, address, locality, osm_id, source_name, verification_status, imported_at FROM external_facilities'
            );
            res.json({
                attribution: '© OpenStreetMap contributors (ODbL)',
                tile_url: process.env.OSM_TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                disclaimer: 'Academic disaster-management prototype. Coordinates reflect external OSM/imported sources or admin-entered assessments only; straight-line distances do not represent road travel distances.',
                disasters,
                operations,
                hospitals,
                shelters,
                relief_centers: reliefCenters,
                external_facilities: externalFacilities
            });
        } catch (err) {
            console.error('Error building admin map data:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // -------------------------------------------------------------------------
    // PHASE E: CONNECT OPERATIONS TO REQUESTS, ACID INVENTORY, VOLUNTEERS
    // -------------------------------------------------------------------------

    router.put('/operations/:id/requests/:requestId', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await operationsService.linkRequestToOperation(db, req.params.id, req.params.requestId, adminUserId);
            res.json({ message: 'Emergency request linked to relief operation', ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to link request' });
        }
    });

    router.post('/operations/:id/allocations', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await operationsService.allocateOperationStock(db, req.params.id, req.body, adminUserId);
            res.status(201).json({ message: 'Inventory allocated and committed to operation', ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Allocation transaction rolled back' });
        }
    });

    router.put('/operations/allocations/:allocationId/status', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await operationsService.updateAllocationDeliveryStatus(db, req.params.allocationId, req.body, adminUserId);
            res.json({ message: `Allocation status updated to ${result.delivery_status}`, ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update allocation status' });
        }
    });

    router.post('/operations/:id/volunteers', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const volunteerId = parseInt(req.body.volunteer_id, 10);
            if (!volunteerId) return res.status(400).json({ error: 'volunteer_id is required' });
            const result = await operationsService.assignVolunteerToOperation(db, req.params.id, volunteerId, req.body.role_note, adminUserId);
            res.status(201).json({ message: 'Volunteer assigned to relief operation', ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to assign volunteer' });
        }
    });

    router.delete('/operations/:id/volunteers/:volunteerId', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const [del] = await db.query(
                'DELETE FROM operation_volunteers WHERE operation_id = ? AND volunteer_id = ?',
                [req.params.id, req.params.volunteerId]
            );
            if (!del || del.affectedRows === 0) {
                return res.status(404).json({ error: 'Volunteer assignment not found on this operation' });
            }
            const nextVolStatus = await operationsService.syncVolunteerMissionStatus(db, req.params.volunteerId);
            await operationsService.recordAudit(
                db,
                'relief_operation',
                req.params.id,
                'volunteer_unassigned',
                adminUserId,
                `Removed Volunteer #${req.params.volunteerId} from Operation #${req.params.id}`
            );
            res.json({ message: 'Volunteer removed from operation', volunteer_status: nextVolStatus });
        } catch (err) {
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    return router;
}

module.exports = { createDisasterOperationsRouter };
