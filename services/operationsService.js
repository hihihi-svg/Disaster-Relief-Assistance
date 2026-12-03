/**
 * =============================================================================
 * RELIEFX — DISASTER VERIFICATION & RELIEF OPERATIONS WORKFLOW SERVICE
 * End-to-End Pipeline:
 *   Imported External Disaster -> Admin Verification -> Create Relief Operation
 *   -> Link Emergency Requests -> ACID Inventory Allocation -> Volunteer Assignment
 *   -> Vehicle Dispatch -> Delivery Confirmation -> Operation Closure + Audit Trail
 *
 * Integrity Guarantees:
 *   - Historical events can NEVER become active relief operations automatically.
 *   - Relief operations require an explicitly Admin-verified disaster event.
 *   - Stock allocations reuse InnoDB ACID transactions (SELECT ... FOR UPDATE, COMMIT, ROLLBACK).
 *   - Never invents estimated affected populations or fake victim requests.
 * =============================================================================
 */

const { sanitizeText, parseCoordinate } = require('./disasterIngestionService');

async function syncVolunteerMissionStatus(connOrDb, volunteerId) {
    if (!volunteerId) return null;
    try {
        const [volRows] = await connOrDb.query(
            'SELECT volunteer_id, status FROM volunteers WHERE volunteer_id = ?',
            [volunteerId]
        );
        if (volRows.length === 0) return null;
        if (volRows[0].status === 'Inactive') return 'Inactive';

        const [reqActive] = await connOrDb.query(
            `SELECT COUNT(*) AS cnt
             FROM volunteer_request_assignment vra
             JOIN requests r ON vra.request_id = r.request_id
             WHERE vra.volunteer_id = ? AND r.status <> 'Completed'`,
            [volunteerId]
        );
        let opActiveCnt = 0;
        try {
            const [opActive] = await connOrDb.query(
                `SELECT COUNT(*) AS cnt
                 FROM operation_volunteers ov
                 JOIN relief_operations ro ON ov.operation_id = ro.operation_id
                 WHERE ov.volunteer_id = ? AND ro.status <> 'Closed'`,
                [volunteerId]
            );
            opActiveCnt = (opActive[0] && opActive[0].cnt) || 0;
        } catch (e) {}

        const totalActive = ((reqActive[0] && reqActive[0].cnt) || 0) + opActiveCnt;
        const nextStatus = totalActive > 0 ? 'Currently on mission' : 'Active';
        if (volRows[0].status !== nextStatus) {
            await connOrDb.query(
                'UPDATE volunteers SET status = ? WHERE volunteer_id = ?',
                [nextStatus, volunteerId]
            );
        }
        return nextStatus;
    } catch (e) {
        console.warn('Volunteer status sync skipped:', e.message);
        return null;
    }
}

async function syncVolunteersForRequest(connOrDb, requestId) {
    if (!requestId) return;
    try {
        const [vols] = await connOrDb.query(
            'SELECT volunteer_id FROM volunteer_request_assignment WHERE request_id = ?',
            [requestId]
        );
        for (const v of vols) {
            await syncVolunteerMissionStatus(connOrDb, v.volunteer_id);
        }
    } catch (e) {}
}

async function recordAudit(connOrDb, entityType, entityId, action, actorUserId, details) {
    try {
        await connOrDb.query(
            'INSERT INTO operation_audit_logs (entity_type, entity_id, action, actor_user_id, details) VALUES (?, ?, ?, ?, ?)',
            [entityType, entityId, action, actorUserId || null, sanitizeText(details, 1000)]
        );
    } catch (e) {
        console.warn('Audit log insert skipped:', e.message);
    }
}

async function verifyDisasterEvent(db, eventId, payload, adminUserId) {
    const decision = String(payload.verification_status || '').trim();
    const validDecisions = ['Verified', 'Rejected', 'Marked Historical'];
    if (!validDecisions.includes(decision)) {
        const err = new Error('verification_status must be Verified, Rejected, or Marked Historical');
        err.statusCode = 400;
        throw err;
    }

    const [rows] = await db.query('SELECT * FROM disaster_events WHERE event_id = ?', [eventId]);
    if (rows.length === 0) {
        const err = new Error('Disaster event not found');
        err.statusCode = 404;
        throw err;
    }
    const ev = rows[0];

    // Determine updated classification based on admin decision
    let nextClass = ev.event_classification;
    if (decision === 'Marked Historical') {
        nextClass = 'Historical';
    } else if (decision === 'Verified') {
        // Explicit confirmation required to override a Historical event into operational use
        if (ev.event_classification === 'Historical' && payload.confirm_historical_override !== true) {
            const err = new Error(
                'This record is classified as a Historical event and cannot automatically become an operational event. ' +
                'Pass confirm_historical_override=true only for an intentional historical exercise or admin-verified active recurrence.'
            );
            err.statusCode = 409;
            throw err;
        }
        nextClass = 'Verified Operational';
    } else if (decision === 'Rejected') {
        nextClass = 'Unverified External';
    }

    const lat = payload.latitude !== undefined ? parseCoordinate(payload.latitude, -90, 90) : ev.latitude;
    const lon = payload.longitude !== undefined ? parseCoordinate(payload.longitude, -180, 180) : ev.longitude;
    const stateRegion = payload.state_region !== undefined ? sanitizeText(payload.state_region, 120) : ev.state_region;
    const district = payload.district !== undefined ? sanitizeText(payload.district, 120) : ev.district;
    const notes = sanitizeText(payload.verification_notes, 500);

    await db.query(
        `UPDATE disaster_events
         SET verification_status = ?, event_classification = ?, latitude = ?, longitude = ?,
             state_region = ?, district = ?, verified_by = ?, verified_at = NOW(), verification_notes = ?
         WHERE event_id = ?`,
        [decision, nextClass, lat, lon, stateRegion, district, adminUserId, notes, eventId]
    );

    await recordAudit(
        db,
        'disaster_event',
        eventId,
        `event_${decision.toLowerCase().replace(/\s+/g, '_')}`,
        adminUserId,
        `Disaster Event #${eventId} ('${ev.title}') -> ${decision} [${nextClass}]${notes ? ' | ' + notes : ''}`
    );

    return {
        event_id: Number(eventId),
        verification_status: decision,
        event_classification: nextClass
    };
}

async function createReliefOperation(db, payload, adminUserId) {
    const eventId = parseInt(payload.event_id, 10);
    const operationName = sanitizeText(payload.operation_name, 180);
    const affectedDistricts = sanitizeText(payload.affected_districts, 255);
    const affectedLocations = sanitizeText(payload.affected_locations, 255);
    const severity = String(payload.severity || 'HIGH').toUpperCase();

    if (!eventId || !operationName || !affectedDistricts) {
        const err = new Error('event_id, operation_name, and affected_districts are required');
        err.statusCode = 400;
        throw err;
    }
    if (!['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(severity)) {
        const err = new Error('severity must be LOW, MEDIUM, HIGH, or CRITICAL');
        err.statusCode = 400;
        throw err;
    }

    const [evRows] = await db.query('SELECT * FROM disaster_events WHERE event_id = ?', [eventId]);
    if (evRows.length === 0) {
        const err = new Error('Referenced disaster event not found');
        err.statusCode = 404;
        throw err;
    }
    const ev = evRows[0];

    if (ev.verification_status !== 'Verified' || ev.event_classification !== 'Verified Operational') {
        const err = new Error(
            'Relief operations can only be created from an Admin-verified operational disaster event. ' +
            'Verify the imported disaster event first.'
        );
        err.statusCode = 409;
        throw err;
    }

    let estPop = null;
    let popSourceNote = sanitizeText(payload.population_source_note, 255);
    if (payload.estimated_affected_population !== undefined && payload.estimated_affected_population !== '' && payload.estimated_affected_population !== null) {
        estPop = parseInt(payload.estimated_affected_population, 10);
        if (!Number.isInteger(estPop) || estPop < 0) {
            const err = new Error('estimated_affected_population must be a non-negative integer');
            err.statusCode = 400;
            throw err;
        }
        if (!popSourceNote) {
            const err = new Error('population_source_note is required whenever estimated_affected_population is recorded');
            err.statusCode = 400;
            throw err;
        }
    }

    const lat = payload.latitude !== undefined && payload.latitude !== '' ? parseCoordinate(payload.latitude, -90, 90) : ev.latitude;
    const lon = payload.longitude !== undefined && payload.longitude !== '' ? parseCoordinate(payload.longitude, -180, 180) : ev.longitude;

    const [ins] = await db.query(
        `INSERT INTO relief_operations (
            event_id, operation_name, affected_districts, affected_locations, severity,
            estimated_affected_population, population_source_note, latitude, longitude, status, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', ?)`,
        [eventId, operationName, affectedDistricts, affectedLocations, severity, estPop, popSourceNote, lat, lon, adminUserId]
    );

    await recordAudit(
        db,
        'relief_operation',
        ins.insertId,
        'operation_created',
        adminUserId,
        `Created operation '${operationName}' from verified Event #${eventId} (${ev.source_name}) | Severity: ${severity} | Districts: ${affectedDistricts}`
    );

    return {
        operation_id: ins.insertId,
        event_id: eventId,
        operation_name: operationName,
        status: 'Active'
    };
}

async function linkRequestToOperation(db, operationId, requestId, adminUserId) {
    const [opRows] = await db.query('SELECT operation_id, operation_name, status FROM relief_operations WHERE operation_id = ?', [operationId]);
    if (opRows.length === 0) {
        const err = new Error('Relief operation not found');
        err.statusCode = 404;
        throw err;
    }
    if (opRows[0].status === 'Closed') {
        const err = new Error('Cannot link emergency requests to a closed operation');
        err.statusCode = 409;
        throw err;
    }

    const [reqRows] = await db.query('SELECT request_id, status FROM requests WHERE request_id = ?', [requestId]);
    if (reqRows.length === 0) {
        const err = new Error('Emergency request not found');
        err.statusCode = 404;
        throw err;
    }

    await db.query('UPDATE requests SET operation_id = ? WHERE request_id = ?', [operationId, requestId]);
    await db.query('UPDATE vehicle_dispatches SET operation_id = ? WHERE request_id = ? AND operation_id IS NULL', [operationId, requestId]);

    try {
        await db.query(
            'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
            [requestId, reqRows[0].status, reqRows[0].status, adminUserId, `Linked to Relief Operation #${operationId} (${opRows[0].operation_name})`]
        );
    } catch (e) {}

    await recordAudit(
        db,
        'relief_operation',
        operationId,
        'request_linked',
        adminUserId,
        `Linked Emergency Request #${requestId} to Operation #${operationId}`
    );

    return { operation_id: Number(operationId), request_id: Number(requestId) };
}

/**
 * ACID transactional stock allocation to a Relief Operation and destination facility/area.
 * Uses SELECT ... FOR UPDATE on existing `resources` table, COMMIT / ROLLBACK, and audit logs.
 */
async function allocateOperationStock(db, operationId, payload, adminUserId) {
    const resourceItemId = parseInt(payload.resource_item_id, 10);
    const quantity = parseInt(payload.quantity, 10);
    const requestId = payload.request_id ? parseInt(payload.request_id, 10) : null;
    const destType = ['Hospital', 'Shelter', 'Relief Centre', 'Affected Area'].includes(payload.destination_type)
        ? payload.destination_type
        : 'Affected Area';
    const destHospitalId = payload.destination_hospital_id ? parseInt(payload.destination_hospital_id, 10) : null;
    const destShelterId = payload.destination_shelter_id ? parseInt(payload.destination_shelter_id, 10) : null;
    const destCenterId = payload.destination_center_id ? parseInt(payload.destination_center_id, 10) : null;
    const destLabel = sanitizeText(payload.destination_label, 200);
    const notes = sanitizeText(payload.notes, 255);

    if (!resourceItemId || !Number.isInteger(quantity) || quantity <= 0 || !destLabel) {
        const err = new Error('resource_item_id, positive integer quantity, and destination_label are required');
        err.statusCode = 400;
        throw err;
    }

    let conn;
    try {
        conn = await db.getConnection();
        await conn.beginTransaction();

        const [opRows] = await conn.query(
            'SELECT operation_id, operation_name, status FROM relief_operations WHERE operation_id = ? FOR UPDATE',
            [operationId]
        );
        if (opRows.length === 0) {
            await conn.rollback();
            const err = new Error('Relief operation not found');
            err.statusCode = 404;
            throw err;
        }
        if (opRows[0].status === 'Closed') {
            await conn.rollback();
            const err = new Error('Cannot allocate stock to a closed operation');
            err.statusCode = 409;
            throw err;
        }

        const [resRows] = await conn.query(
            `SELECT r.id, r.resource_id, r.quantity, r.unit, r.location, r.expiry_date, rt.resource_name
             FROM resources r
             JOIN resource_types rt ON r.resource_id = rt.resource_id
             WHERE r.id = ? FOR UPDATE`,
            [resourceItemId]
        );
        if (resRows.length === 0) {
            await conn.rollback();
            const err = new Error('Resource inventory batch not found');
            err.statusCode = 404;
            throw err;
        }
        const batch = resRows[0];

        if (batch.expiry_date) {
            const expiry = new Date(batch.expiry_date);
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            if (!isNaN(expiry.getTime()) && expiry < today) {
                await conn.rollback();
                const err = new Error('Cannot allocate from an expired inventory batch');
                err.statusCode = 400;
                throw err;
            }
        }

        if (batch.quantity < quantity) {
            await conn.rollback();
            const err = new Error(`Insufficient stock in ${batch.location}: available ${batch.quantity} ${batch.unit}, requested ${quantity}`);
            err.statusCode = 409;
            throw err;
        }

        const [deductRes] = await conn.query(
            'UPDATE resources SET quantity = quantity - ? WHERE id = ? AND quantity >= ?',
            [quantity, resourceItemId, quantity]
        );
        if (!deductRes || deductRes.affectedRows !== 1) {
            await conn.rollback();
            const err = new Error('Concurrent inventory conflict; transaction rolled back');
            err.statusCode = 409;
            throw err;
        }

        const [allocRes] = await conn.query(
            `INSERT INTO operation_resource_allocations (
                operation_id, request_id, resource_item_id, quantity_allocated,
                destination_type, destination_hospital_id, destination_shelter_id, destination_center_id,
                destination_label, delivery_status, allocated_by, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Allocated', ?, ?)`,
            [
                operationId, requestId, resourceItemId, quantity,
                destType, destHospitalId, destShelterId, destCenterId,
                destLabel, adminUserId, notes
            ]
        );

        if (requestId) {
            const [rq] = await conn.query('SELECT status FROM requests WHERE request_id = ?', [requestId]);
            if (rq.length > 0) {
                const oldSt = rq[0].status;
                const nextSt = oldSt === 'Pending' ? 'Processing' : oldSt;
                if (nextSt !== oldSt) {
                    await conn.query('UPDATE requests SET status = ? WHERE request_id = ?', [nextSt, requestId]);
                }
                await conn.query(
                    'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                    [requestId, oldSt, nextSt, adminUserId, `Operation #${operationId} allocated ${quantity} ${batch.unit} ${batch.resource_name} -> ${destLabel}`]
                );
            }
        }

        await recordAudit(
            conn,
            'operation_allocation',
            allocRes.insertId,
            'stock_allocated',
            adminUserId,
            `ACID allocated ${quantity} ${batch.unit} of ${batch.resource_name} (Batch #${batch.id}) to Operation #${operationId} -> ${destType}: ${destLabel}`
        );

        await conn.commit();
        return {
            allocation_id: allocRes.insertId,
            operation_id: Number(operationId),
            resource_item_id: resourceItemId,
            quantity_allocated: quantity,
            remaining_stock: batch.quantity - quantity,
            destination_label: destLabel,
            delivery_status: 'Allocated'
        };
    } catch (err) {
        if (conn) {
            try { await conn.rollback(); } catch (e) {}
        }
        throw err;
    } finally {
        if (conn) conn.release();
    }
}

async function updateAllocationDeliveryStatus(db, allocationId, payload, adminUserId) {
    const nextStatus = String(payload.delivery_status || '').trim();
    if (!['Allocated', 'Dispatched', 'Delivered', 'Cancelled'].includes(nextStatus)) {
        const err = new Error('delivery_status must be Allocated, Dispatched, Delivered, or Cancelled');
        err.statusCode = 400;
        throw err;
    }

    let conn;
    try {
        conn = await db.getConnection();
        await conn.beginTransaction();

        const [rows] = await conn.query(
            'SELECT * FROM operation_resource_allocations WHERE allocation_id = ? FOR UPDATE',
            [allocationId]
        );
        if (rows.length === 0) {
            await conn.rollback();
            const err = new Error('Allocation record not found');
            err.statusCode = 404;
            throw err;
        }
        const alloc = rows[0];
        if (alloc.delivery_status === 'Cancelled') {
            await conn.rollback();
            const err = new Error('Cancelled allocation cannot be modified');
            err.statusCode = 409;
            throw err;
        }

        // If cancelling an active allocation, atomically restore stock to inventory!
        if (nextStatus === 'Cancelled' && alloc.delivery_status !== 'Delivered') {
            await conn.query('UPDATE resources SET quantity = quantity + ? WHERE id = ?', [alloc.quantity_allocated, alloc.resource_item_id]);
        }

        await conn.query(
            'UPDATE operation_resource_allocations SET delivery_status = ?, delivered_at = ?, notes = COALESCE(?, notes) WHERE allocation_id = ?',
            [nextStatus, nextStatus === 'Delivered' ? new Date() : alloc.delivered_at, sanitizeText(payload.notes, 255), allocationId]
        );

        if (nextStatus === 'Delivered' && alloc.request_id) {
            const [rq] = await conn.query('SELECT status FROM requests WHERE request_id = ?', [alloc.request_id]);
            if (rq.length > 0) {
                await conn.query('UPDATE requests SET status = ? WHERE request_id = ?', ['Completed', alloc.request_id]);
                await conn.query(
                    'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                    [alloc.request_id, rq[0].status, 'Completed', adminUserId, `Allocation #${allocationId} delivery confirmed at ${alloc.destination_label}`]
                );
                await syncVolunteersForRequest(conn, alloc.request_id);
            }
        }

        await recordAudit(
            conn,
            'operation_allocation',
            allocationId,
            `allocation_${nextStatus.toLowerCase()}`,
            adminUserId,
            `Allocation #${allocationId} (Op #${alloc.operation_id}) marked ${nextStatus}`
        );

        await conn.commit();
        return {
            allocation_id: Number(allocationId),
            delivery_status: nextStatus
        };
    } catch (err) {
        if (conn) {
            try { await conn.rollback(); } catch (e) {}
        }
        throw err;
    } finally {
        if (conn) conn.release();
    }
}

async function assignVolunteerToOperation(db, operationId, volunteerId, roleNote, adminUserId) {
    const [opRows] = await db.query('SELECT operation_id, status FROM relief_operations WHERE operation_id = ?', [operationId]);
    if (opRows.length === 0) {
        const err = new Error('Relief operation not found');
        err.statusCode = 404;
        throw err;
    }
    if (opRows[0].status === 'Closed') {
        const err = new Error('Cannot assign volunteers to a closed operation');
        err.statusCode = 409;
        throw err;
    }
    const [volRows] = await db.query('SELECT volunteer_id FROM volunteers WHERE volunteer_id = ?', [volunteerId]);
    if (volRows.length === 0) {
        const err = new Error('Volunteer not found');
        err.statusCode = 404;
        throw err;
    }
    const [exists] = await db.query(
        'SELECT volunteer_id FROM operation_volunteers WHERE operation_id = ? AND volunteer_id = ?',
        [operationId, volunteerId]
    );
    if (exists.length > 0) {
        const err = new Error('Volunteer is already assigned to this operation');
        err.statusCode = 409;
        throw err;
    }

    await db.query(
        'INSERT INTO operation_volunteers (operation_id, volunteer_id, assigned_by, role_note) VALUES (?, ?, ?, ?)',
        [operationId, volunteerId, adminUserId, sanitizeText(roleNote, 255)]
    );
    await db.query('UPDATE volunteers SET status = ? WHERE volunteer_id = ?', ['Currently on mission', volunteerId]);

    await recordAudit(
        db,
        'relief_operation',
        operationId,
        'volunteer_assigned',
        adminUserId,
        `Volunteer #${volunteerId} assigned to Operation #${operationId}${roleNote ? ' (' + sanitizeText(roleNote, 120) + ')' : ''}`
    );

    return { operation_id: Number(operationId), volunteer_id: Number(volunteerId) };
}

async function closeReliefOperation(db, operationId, closureNotes, adminUserId) {
    const [opRows] = await db.query('SELECT * FROM relief_operations WHERE operation_id = ?', [operationId]);
    if (opRows.length === 0) {
        const err = new Error('Relief operation not found');
        err.statusCode = 404;
        throw err;
    }
    if (opRows[0].status === 'Closed') {
        const err = new Error('Relief operation is already closed');
        err.statusCode = 409;
        throw err;
    }

    await db.query(
        'UPDATE relief_operations SET status = ?, closed_by = ?, closed_at = NOW(), closure_notes = ? WHERE operation_id = ?',
        ['Closed', adminUserId, sanitizeText(closureNotes, 1000) || 'Operation completed and closed by administrator', operationId]
    );

    // Release volunteers assigned to this operation if they have no other active missions
    try {
        const [opVols] = await db.query(
            'SELECT volunteer_id FROM operation_volunteers WHERE operation_id = ?',
            [operationId]
        );
        for (const v of opVols) {
            await syncVolunteerMissionStatus(db, v.volunteer_id);
        }
    } catch (e) {}

    await recordAudit(
        db,
        'relief_operation',
        operationId,
        'operation_closed',
        adminUserId,
        `Closed Operation #${operationId} ('${opRows[0].operation_name}')${closureNotes ? ': ' + sanitizeText(closureNotes, 300) : ''}`
    );

    return { operation_id: Number(operationId), status: 'Closed' };
}

async function updateReliefOperation(db, operationId, payload, adminUserId) {
    const [opRows] = await db.query('SELECT * FROM relief_operations WHERE operation_id = ?', [operationId]);
    if (opRows.length === 0) {
        const err = new Error('Relief operation not found');
        err.statusCode = 404;
        throw err;
    }
    const cur = opRows[0];

    const operationName = payload.operation_name !== undefined ? sanitizeText(payload.operation_name, 180) : cur.operation_name;
    const affectedDistricts = payload.affected_districts !== undefined ? sanitizeText(payload.affected_districts, 255) : cur.affected_districts;
    const affectedLocations = payload.affected_locations !== undefined ? sanitizeText(payload.affected_locations, 255) : cur.affected_locations;
    const severity = payload.severity !== undefined ? String(payload.severity).toUpperCase() : cur.severity;
    const status = payload.status !== undefined ? String(payload.status).trim() : cur.status;

    if (!operationName || !affectedDistricts) {
        const err = new Error('operation_name and affected_districts cannot be empty');
        err.statusCode = 400;
        throw err;
    }
    if (!['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(severity)) {
        const err = new Error('severity must be LOW, MEDIUM, HIGH, or CRITICAL');
        err.statusCode = 400;
        throw err;
    }
    if (!['Active', 'Monitoring', 'Closed'].includes(status)) {
        const err = new Error('status must be Active, Monitoring, or Closed');
        err.statusCode = 400;
        throw err;
    }

    let estPop = cur.estimated_affected_population;
    let popSourceNote = cur.population_source_note;
    if (payload.estimated_affected_population !== undefined) {
        if (payload.estimated_affected_population === '' || payload.estimated_affected_population === null) {
            estPop = null;
        } else {
            estPop = parseInt(payload.estimated_affected_population, 10);
            if (!Number.isInteger(estPop) || estPop < 0) {
                const err = new Error('estimated_affected_population must be a non-negative integer');
                err.statusCode = 400;
                throw err;
            }
        }
    }
    if (payload.population_source_note !== undefined) {
        popSourceNote = sanitizeText(payload.population_source_note, 255);
    }
    if (estPop !== null && !popSourceNote) {
        const err = new Error('population_source_note is required whenever estimated_affected_population is recorded');
        err.statusCode = 400;
        throw err;
    }

    const lat = payload.latitude !== undefined ? parseCoordinate(payload.latitude, -90, 90) : cur.latitude;
    const lon = payload.longitude !== undefined ? parseCoordinate(payload.longitude, -180, 180) : cur.longitude;

    await db.query(
        `UPDATE relief_operations
         SET operation_name = ?, affected_districts = ?, affected_locations = ?, severity = ?,
             estimated_affected_population = ?, population_source_note = ?, latitude = ?, longitude = ?,
             status = ?, closed_at = CASE WHEN ? = 'Closed' AND closed_at IS NULL THEN NOW() WHEN ? <> 'Closed' THEN NULL ELSE closed_at END
         WHERE operation_id = ?`,
        [operationName, affectedDistricts, affectedLocations, severity, estPop, popSourceNote, lat, lon, status, status, status, operationId]
    );

    if (status === 'Closed' && cur.status !== 'Closed') {
        try {
            const [opVols] = await db.query('SELECT volunteer_id FROM operation_volunteers WHERE operation_id = ?', [operationId]);
            for (const v of opVols) {
                await syncVolunteerMissionStatus(db, v.volunteer_id);
            }
        } catch (e) {}
    }

    await recordAudit(
        db,
        'relief_operation',
        operationId,
        'operation_updated',
        adminUserId,
        `Updated Operation #${operationId} ('${operationName}') | Severity: ${severity} | Status: ${status}`
    );

    const [updated] = await db.query('SELECT * FROM relief_operations WHERE operation_id = ?', [operationId]);
    return { operation_id: Number(operationId), record: updated[0] || null };
}

module.exports = {
    syncVolunteerMissionStatus,
    syncVolunteersForRequest,
    recordAudit,
    verifyDisasterEvent,
    createReliefOperation,
    updateReliefOperation,
    linkRequestToOperation,
    allocateOperationStock,
    updateAllocationDeliveryStatus,
    assignVolunteerToOperation,
    closeReliefOperation
};
