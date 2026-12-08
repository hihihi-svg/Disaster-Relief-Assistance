/**
 * =============================================================================
 * RELIEFX PHASE 3 — RESPONSE PLAN APPROVAL, TRANSACTIONAL EXECUTION & TRACKING
 *
 * Bridges AI-generated Response Plans (`response_plans` + `response_plan_actions`)
 * with existing Phase 2 operational tables (`requests`, `volunteer_request_assignment`,
 * `vehicles`, `vehicle_dispatches`, `resources`, `drivers`, `dispatch_notifications`).
 *
 * Guarantees:
 *   - Zero autonomous execution: every operational write requires explicit
 *     administrator approval (`Approved`).
 *   - ACID MySQL transactions with `SELECT ... FOR UPDATE` row locks prevent
 *     concurrent over-allocation and double-dispatch of vehicles/drivers.
 *   - Explicit distinction between Assigned vs Acknowledged vs En_Route vs Arrived vs Completed.
 *   - Offline-honest notification queueing (`Queued_Offline`) until confirmed.
 * =============================================================================
 */

const { syncVolunteerMissionStatus, syncVolunteersForRequest } = require('../operationsService');
const localityVolunteerService = require('../localityVolunteerService');

const VALID_ACTION_LIFECYCLE = Object.freeze([
    'Proposed', 'Awaiting_Approval', 'Approved', 'Assigned',
    'Acknowledged', 'En_Route', 'Arrived', 'Completed',
    'Cancelled', 'Rejected', 'Failed'
]);

function safeParseJson(val, fallback = null) {
    if (val === null || val === undefined) return fallback;
    if (typeof val === 'object') return val;
    try { return JSON.parse(val); } catch (_) { return fallback; }
}

/**
 * Retrieves full response plan dossier with actions, notifications, tool audit logs, and audio records.
 */
async function getReportAgentDossier(mysqlDb, reportId) {
    const [reports] = await mysqlDb.query('SELECT * FROM emergency_reports WHERE report_id = ?', [reportId]);
    if (reports.length === 0) {
        const err = new Error(`Emergency report #${reportId} not found`);
        err.statusCode = 404;
        throw err;
    }
    const report = reports[0];

    const [sessions] = await mysqlDb.query(
        'SELECT * FROM agent_sessions WHERE report_id = ? ORDER BY session_id DESC LIMIT 1',
        [reportId]
    );
    const [plans] = await mysqlDb.query(
        `SELECT rp.*, COALESCE(u.fname, '') AS approved_by_name
         FROM response_plans rp
         LEFT JOIN users u ON rp.approved_by = u.user_id
         WHERE rp.report_id = ?
         ORDER BY rp.plan_id DESC LIMIT 1`,
        [reportId]
    );
    const [audioFiles] = await mysqlDb.query(
        'SELECT * FROM emergency_report_audio WHERE report_id = ? ORDER BY audio_id DESC',
        [reportId]
    );
    const [toolLogs] = await mysqlDb.query(
        'SELECT * FROM agent_tool_audit_logs WHERE report_id = ? ORDER BY tool_log_id DESC LIMIT 40',
        [reportId]
    );
    const [auditLogs] = await mysqlDb.query(
        `SELECT a.*, COALESCE(u.fname, 'System') AS actor_name
         FROM ai_processing_audit_logs a
         LEFT JOIN users u ON a.actor_user_id = u.user_id
         WHERE a.report_id = ?
         ORDER BY a.audit_id DESC LIMIT 50`,
        [reportId]
    );

    const latestPlan = plans[0] || null;
    let actions = [];
    let notifications = [];
    if (latestPlan) {
        const [actRows] = await mysqlDb.query(
            `SELECT rpa.*, COALESCE(u.fname, '') AS approved_by_name
             FROM response_plan_actions rpa
             LEFT JOIN users u ON rpa.approved_by = u.user_id
             WHERE rpa.plan_id = ?
             ORDER BY rpa.action_id ASC`,
            [latestPlan.plan_id]
        );
        actions = actRows.map(a => ({ ...a, details: safeParseJson(a.details_json, {}) }));

        const [notifRows] = await mysqlDb.query(
            'SELECT * FROM dispatch_notifications WHERE plan_id = ? ORDER BY notification_id DESC',
            [latestPlan.plan_id]
        );
        notifications = notifRows;
    }

    let linkedRequest = null;
    if (report.linked_request_id) {
        const [reqRows] = await mysqlDb.query(
            `SELECT r.*, rt.resource_name
             FROM requests r JOIN resource_types rt ON r.resource_id = rt.resource_id
             WHERE r.request_id = ?`,
            [report.linked_request_id]
        );
        linkedRequest = reqRows[0] || null;
    }

    const latestSession = sessions[0] || null;
    const planReportedNeeds = latestPlan ? safeParseJson(latestPlan.reported_needs_json, {}) : {};
    const inferredSkills = [];
    const reqObj = planReportedNeeds?.requirements || {};
    const disType = String(latestPlan?.disaster_type || '').toLowerCase();
    if (disType === 'flood' || reqObj.rescue?.needed) inferredSkills.push('Water Rescue', 'Search & Rescue', 'Flood Relief');
    if (disType === 'landslide') inferredSkills.push('Landslide Rescue', 'Search & Rescue', 'Chainsaw');
    if (reqObj.medical?.needed) inferredSkills.push('First Aid', 'Medical', 'Paramedic');
    if (reqObj.food?.needed || reqObj.water?.needed) inferredSkills.push('Logistics', 'Food');
    if (reqObj.shelter?.needed) inferredSkills.push('Shelter');

    const planGeoFindings = latestPlan ? safeParseJson(latestPlan.geospatial_findings_json, null) : null;
    const effLat = report.reported_latitude ?? planGeoFindings?.resolvedCoordinates?.latitude ?? null;
    const effLon = report.reported_longitude ?? planGeoFindings?.resolvedCoordinates?.longitude ?? null;

    const localityVolunteerMatch = await localityVolunteerService.matchVolunteersForEmergency(mysqlDb, {
        locationText: latestPlan?.location_text || report.reported_location_text || null,
        latitude: effLat,
        longitude: effLon,
        requiredSkills: inferredSkills,
        nearbyRadiusKm: 120,
        limit: 120
    }).catch(() => null);

    return {
        report,
        audioFiles,
        linkedRequest,
        localityVolunteerMatch,
        session: latestSession ? {
            sessionId: latestSession.session_id,
            modelName: latestSession.model_name,
            agentMode: latestSession.agent_mode,
            sessionStatus: latestSession.session_status,
            messages: safeParseJson(latestSession.messages_json, []),
            structuredReport: safeParseJson(latestSession.structured_report_json, null),
            clarificationQuestions: safeParseJson(latestSession.clarification_questions_json, []),
            updatedAt: latestSession.updated_at
        } : null,
        plan: latestPlan ? {
            planId: latestPlan.plan_id,
            reportId: latestPlan.report_id,
            emergencyTitle: latestPlan.emergency_title,
            disasterType: latestPlan.disaster_type,
            locationText: latestPlan.location_text,
            priority: latestPlan.priority,
            emergencySummary: latestPlan.emergency_summary,
            reportedNeeds: safeParseJson(latestPlan.reported_needs_json, {}),
            geospatialFindings: safeParseJson(latestPlan.geospatial_findings_json, null),
            resourceAnalysis: safeParseJson(latestPlan.resource_analysis_json, {}),
            gaps: safeParseJson(latestPlan.gaps_json, []),
            planStatus: latestPlan.plan_status,
            approvedBy: latestPlan.approved_by,
            approvedByName: latestPlan.approved_by_name || null,
            approvedAt: latestPlan.approved_at,
            approvalNotes: latestPlan.approval_notes,
            createdAt: latestPlan.created_at,
            updatedAt: latestPlan.updated_at,
            actions
        } : null,
        notifications,
        toolLogs: toolLogs.map(t => ({
            ...t,
            arguments: safeParseJson(t.arguments_json, {}),
            resultSummary: safeParseJson(t.result_summary_json, {})
        })),
        auditLogs: auditLogs.map(a => ({
            ...a,
            details: safeParseJson(a.details_json, {})
        }))
    };
}

async function recalculatePlanStatus(mysqlDb, planId) {
    const [actions] = await mysqlDb.query(
        'SELECT action_status FROM response_plan_actions WHERE plan_id = ?',
        [planId]
    );
    if (actions.length === 0) return;

    const statuses = actions.map(a => a.action_status);
    let nextStatus = 'Awaiting_Approval';

    if (statuses.every(s => s === 'Rejected')) {
        nextStatus = 'Rejected';
    } else if (statuses.every(s => s === 'Cancelled')) {
        nextStatus = 'Cancelled';
    } else if (statuses.some(s => ['Assigned', 'Acknowledged', 'En_Route', 'Arrived'].includes(s))) {
        nextStatus = 'Executing';
    } else if (statuses.some(s => s === 'Completed') && statuses.every(s => ['Completed', 'Rejected', 'Cancelled'].includes(s))) {
        nextStatus = 'Completed';
    } else if (statuses.every(s => s === 'Approved')) {
        nextStatus = 'Approved';
    } else if (statuses.some(s => s === 'Approved')) {
        nextStatus = 'Partially_Approved';
    }

    await mysqlDb.query('UPDATE response_plans SET plan_status = ? WHERE plan_id = ?', [nextStatus, planId]);
    return nextStatus;
}

/**
 * Administrator approves, rejects, or modifies an individual proposed action.
 */
async function reviewPlanAction(mysqlDb, actionId, payload = {}, adminUserId = null) {
    const [rows] = await mysqlDb.query('SELECT * FROM response_plan_actions WHERE action_id = ?', [actionId]);
    if (rows.length === 0) {
        const err = new Error(`Response plan action #${actionId} not found`);
        err.statusCode = 404;
        throw err;
    }
    const act = rows[0];
    if (['Assigned', 'Acknowledged', 'En_Route', 'Arrived', 'Completed'].includes(act.action_status)) {
        const err = new Error(`Action #${actionId} has already been executed (${act.action_status}); use lifecycle status update instead`);
        err.statusCode = 409;
        throw err;
    }

    const decision = String(payload.decision || payload.actionStatus || '').trim();
    if (!['Approved', 'Rejected'].includes(decision)) {
        const err = new Error('decision must be Approved or Rejected');
        err.statusCode = 400;
        throw err;
    }

    let approvedQty = act.proposed_qty;
    if (payload.approvedQty !== undefined && payload.approvedQty !== null && payload.approvedQty !== '') {
        const q = parseInt(payload.approvedQty, 10);
        if (!Number.isInteger(q) || q <= 0) {
            const err = new Error('approvedQty must be a positive integer');
            err.statusCode = 400;
            throw err;
        }
        if (act.available_qty !== null && q > act.available_qty) {
            const err = new Error(`approvedQty (${q}) cannot exceed available quantity (${act.available_qty})`);
            err.statusCode = 400;
            throw err;
        }
        approvedQty = q;
    }

    const nextTargetId = (payload.targetEntityId !== undefined && payload.targetEntityId !== null && payload.targetEntityId !== '')
        ? parseInt(payload.targetEntityId, 10)
        : act.target_entity_id;
    const nextSecondaryId = (payload.secondaryEntityId !== undefined && payload.secondaryEntityId !== null && payload.secondaryEntityId !== '')
        ? parseInt(payload.secondaryEntityId, 10)
        : act.secondary_entity_id;
    const notes = payload.notes ? String(payload.notes).trim().slice(0, 500) : null;

    await mysqlDb.query(
        `UPDATE response_plan_actions
         SET action_status = ?, approved_qty = ?, target_entity_id = ?, secondary_entity_id = ?,
             approved_by = ?, approved_at = NOW(), status_notes = ?
         WHERE action_id = ?`,
        [decision, decision === 'Approved' ? approvedQty : 0, nextTargetId, nextSecondaryId, adminUserId || null, notes, actionId]
    );

    const planStatus = await recalculatePlanStatus(mysqlDb, act.plan_id);

    await mysqlDb.query(
        `INSERT INTO ai_processing_audit_logs (report_id, action, actor_user_id, details_json)
         VALUES (?, ?, ?, ?)`,
        [
            act.report_id,
            `plan_action_${decision.toLowerCase()}`,
            adminUserId || null,
            JSON.stringify({ planId: act.plan_id, actionId: Number(actionId), actionType: act.action_type, approvedQty, notes })
        ]
    );

    return { actionId: Number(actionId), planId: act.plan_id, actionStatus: decision, approvedQty, planStatus };
}

/**
 * Administrator approves or rejects the entire response plan (without auto-executing until Execute is clicked).
 */
async function approveOrRejectPlan(mysqlDb, planId, { decision, notes = null }, adminUserId = null) {
    const cleanDecision = String(decision || '').trim();
    if (!['Approved', 'Rejected'].includes(cleanDecision)) {
        const err = new Error('decision must be Approved or Rejected');
        err.statusCode = 400;
        throw err;
    }

    const [plans] = await mysqlDb.query('SELECT * FROM response_plans WHERE plan_id = ?', [planId]);
    if (plans.length === 0) {
        const err = new Error(`Response plan #${planId} not found`);
        err.statusCode = 404;
        throw err;
    }
    const plan = plans[0];

    await mysqlDb.query(
        `UPDATE response_plans
         SET plan_status = ?, approved_by = ?, approved_at = NOW(), approval_notes = ?
         WHERE plan_id = ?`,
        [cleanDecision, adminUserId || null, notes ? String(notes).trim().slice(0, 500) : null, planId]
    );

    if (cleanDecision === 'Approved') {
        await mysqlDb.query(
            `UPDATE response_plan_actions
             SET action_status = 'Approved', approved_qty = COALESCE(approved_qty, proposed_qty),
                 approved_by = ?, approved_at = NOW()
             WHERE plan_id = ? AND action_status IN ('Proposed', 'Awaiting_Approval')`,
            [adminUserId || null, planId]
        );
    } else {
        await mysqlDb.query(
            `UPDATE response_plan_actions
             SET action_status = 'Rejected', approved_qty = 0, approved_by = ?, approved_at = NOW()
             WHERE plan_id = ? AND action_status IN ('Proposed', 'Awaiting_Approval', 'Approved')`,
            [adminUserId || null, planId]
        );
    }

    await mysqlDb.query(
        `INSERT INTO ai_processing_audit_logs (report_id, action, actor_user_id, details_json)
         VALUES (?, ?, ?, ?)`,
        [
            plan.report_id,
            `response_plan_${cleanDecision.toLowerCase()}`,
            adminUserId || null,
            JSON.stringify({ planId: Number(planId), decision: cleanDecision, notes, executedAutomatically: false })
        ]
    );

    return { planId: Number(planId), reportId: plan.report_id, planStatus: cleanDecision, executedAutomatically: false };
}

/**
 * Executes ONLY explicitly Approved actions in a Response Plan using ACID MySQL
 * transactions, row locks (`FOR UPDATE`), duplicate guards, and offline notification queueing.
 */
async function executeApprovedPlan(mysqlDb, planId, adminUserId) {
    if (!adminUserId) {
        const err = new Error('Authenticated administrator user ID is required to execute approved plans');
        err.statusCode = 401;
        throw err;
    }

    const [plans] = await mysqlDb.query('SELECT * FROM response_plans WHERE plan_id = ?', [planId]);
    if (plans.length === 0) {
        const err = new Error(`Response plan #${planId} not found`);
        err.statusCode = 404;
        throw err;
    }
    const plan = plans[0];

    const [approvedActions] = await mysqlDb.query(
        "SELECT * FROM response_plan_actions WHERE plan_id = ? AND action_status = 'Approved' ORDER BY action_id ASC",
        [planId]
    );
    if (approvedActions.length === 0) {
        const err = new Error('No Approved actions found to execute. Approve the plan or individual actions first.');
        err.statusCode = 409;
        throw err;
    }

    // 1. Ensure a single linked operational MySQL `requests` record exists (reusing Phase 2 schema)
    const [repRows] = await mysqlDb.query('SELECT * FROM emergency_reports WHERE report_id = ?', [plan.report_id]);
    const report = repRows[0];
    let linkedRequestId = report.linked_request_id;

    if (!linkedRequestId) {
        const [rtRows] = await mysqlDb.query('SELECT resource_id FROM resource_types ORDER BY resource_id ASC LIMIT 1');
        const defaultResourceId = rtRows[0]?.resource_id || 1;
        const mappedPriority = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(String(plan.priority).toUpperCase())
            ? String(plan.priority).toUpperCase()
            : 'HIGH';
        const ownerUserId = report.submitted_by_user_id || adminUserId;

        const [reqIns] = await mysqlDb.query(
            `INSERT INTO requests (user_id, victim_name, resource_id, quantity, priority, location, additional_notes, status)
             VALUES (?, ?, ?, 1, ?, ?, ?, 'Processing')`,
            [
                ownerUserId,
                report.reporter_name || `Emergency Report #${report.report_id}`,
                defaultResourceId,
                mappedPriority,
                plan.location_text || report.reported_location_text || 'Location pending verification',
                `Approved Response Plan #${planId}: ${plan.emergency_summary.slice(0, 350)}`
            ]
        );
        linkedRequestId = reqIns.insertId;
        await mysqlDb.query('UPDATE emergency_reports SET linked_request_id = ? WHERE report_id = ?', [linkedRequestId, report.report_id]);
        await mysqlDb.query(
            'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, NULL, ?, ?, ?)',
            [linkedRequestId, 'Processing', adminUserId, `Initiated from approved Response Plan #${planId}`]
        ).catch(() => {});
    }

    const executed = [];
    const failed = [];

    for (const act of approvedActions) {
        const details = safeParseJson(act.details_json, {});
        let conn;
        try {
            conn = await mysqlDb.getConnection();
            await conn.beginTransaction();

            // Re-lock action row to prevent concurrent duplicate execution
            const [lockedActs] = await conn.query(
                'SELECT * FROM response_plan_actions WHERE action_id = ? FOR UPDATE',
                [act.action_id]
            );
            if (!lockedActs[0] || lockedActs[0].action_status !== 'Approved') {
                await conn.rollback();
                continue;
            }

            if (act.action_type === 'volunteer_assignment') {
                const volId = act.target_entity_id;
                const [volRows] = await conn.query(
                    `SELECT v.volunteer_id, v.status, v.is_available, v.verification_status, v.phone, u.fname, u.email
                     FROM volunteers v JOIN users u ON v.user_id = u.user_id
                     WHERE v.volunteer_id = ? FOR UPDATE`,
                    [volId]
                );
                if (volRows.length === 0) throw new Error(`Volunteer #${volId} not found`);
                const vol = volRows[0];
                if (vol.status === 'Inactive') throw new Error(`Volunteer #${volId} (${vol.fname}) is Inactive and cannot be dispatched`);
                if (vol.verification_status === 'Suspended') throw new Error(`Volunteer #${volId} (${vol.fname}) is Suspended`);
                if (!Boolean(Number(vol.is_available ?? 1))) throw new Error(`Volunteer #${volId} (${vol.fname}) is marked Unavailable`);

                const [dupCheck] = await conn.query(
                    'SELECT 1 FROM volunteer_request_assignment WHERE volunteer_id = ? AND request_id = ?',
                    [volId, linkedRequestId]
                );
                if (dupCheck.length > 0) throw new Error(`Volunteer #${volId} is already assigned to Request #${linkedRequestId}`);

                await conn.query(
                    'INSERT INTO volunteer_request_assignment (volunteer_id, request_id, assigned_by, notes) VALUES (?, ?, ?, ?)',
                    [volId, linkedRequestId, adminUserId, `Response Plan #${planId}: ${details.proposedRole || 'Field support'}`]
                );
                await conn.query("UPDATE volunteers SET status = 'Currently on mission' WHERE volunteer_id = ?", [volId]);
                await conn.query(
                    `UPDATE response_plan_actions
                     SET action_status = 'Assigned', linked_request_id = ?, dispatched_qty = 1, executed_at = NOW(),
                         status_notes = 'Assigned via operational workflow; awaiting volunteer acknowledgement'
                     WHERE action_id = ?`,
                    [linkedRequestId, act.action_id]
                );
                await conn.query(
                    `INSERT INTO dispatch_notifications (
                        plan_id, action_id, recipient_type, recipient_id, recipient_name, recipient_contact,
                        channel, message_text, delivery_status
                    ) VALUES (?, ?, 'volunteer', ?, ?, ?, 'portal', ?, 'Queued_Offline')`,
                    [
                        planId,
                        act.action_id,
                        volId,
                        vol.fname,
                        vol.phone || vol.email || null,
                        `Assignment Request (Plan #${planId}): ${plan.emergency_title}. Role: ${details.proposedRole || 'Field Response'}. Please acknowledge.`
                    ]
                );
                await conn.commit();
                executed.push({ actionId: act.action_id, actionType: act.action_type, status: 'Assigned', linkedRequestId });
            } else if (act.action_type === 'vehicle_dispatch') {
                const vehicleId = act.target_entity_id;
                const driverId = act.secondary_entity_id || null;

                const [vehRows] = await conn.query(
                    'SELECT * FROM vehicles WHERE vehicle_id = ? FOR UPDATE',
                    [vehicleId]
                );
                if (vehRows.length === 0) throw new Error(`Vehicle #${vehicleId} not found`);
                const veh = vehRows[0];
                if (veh.veh_status !== 'available') throw new Error(`Vehicle #${vehicleId} is currently '${veh.veh_status}'`);
                if (veh.readiness_status !== 'Ready') throw new Error(`Vehicle #${vehicleId} readiness is '${veh.readiness_status}'`);

                let driverName = veh.driver_name || 'Assigned Driver';
                let driverContact = veh.driver_contact || null;
                if (driverId) {
                    const [drvRows] = await conn.query('SELECT * FROM drivers WHERE driver_id = ? FOR UPDATE', [driverId]);
                    if (drvRows.length === 0) throw new Error(`Driver #${driverId} not found`);
                    if (drvRows[0].availability_status !== 'Available') {
                        throw new Error(`Driver #${driverId} (${drvRows[0].full_name}) is not Available (${drvRows[0].availability_status})`);
                    }
                    driverName = drvRows[0].full_name;
                    driverContact = drvRows[0].phone;
                    await conn.query("UPDATE drivers SET availability_status = 'Assigned' WHERE driver_id = ?", [driverId]);
                }

                const [dispIns] = await conn.query(
                    `INSERT INTO vehicle_dispatches (request_id, vehicle_id, dispatched_by, dispatch_status, notes)
                     VALUES (?, ?, ?, 'Dispatched', ?)`,
                    [linkedRequestId, vehicleId, adminUserId, `Response Plan #${planId}: ${details.purpose || 'Emergency dispatch'}`]
                );
                await conn.query("UPDATE vehicles SET veh_status = 'in-use' WHERE vehicle_id = ?", [vehicleId]);
                await conn.query(
                    `UPDATE response_plan_actions
                     SET action_status = 'Assigned', linked_request_id = ?, linked_dispatch_id = ?, dispatched_qty = 1,
                         executed_at = NOW(), status_notes = 'Vehicle dispatch recorded; awaiting driver acknowledgement before physical departure'
                     WHERE action_id = ?`,
                    [linkedRequestId, dispIns.insertId, act.action_id]
                );
                await conn.query(
                    `INSERT INTO dispatch_notifications (
                        plan_id, action_id, recipient_type, recipient_id, recipient_name, recipient_contact,
                        channel, message_text, delivery_status
                    ) VALUES (?, ?, 'driver', ?, ?, ?, 'sms_queue', ?, 'Queued_Offline')`,
                    [
                        planId,
                        act.action_id,
                        driverId,
                        driverName,
                        driverContact,
                        `Dispatch Order #${dispIns.insertId}: ${veh.vehicle_type.toUpperCase()} ${veh.registration_number} for ${plan.emergency_title}. Confirm readiness & departure.`
                    ]
                );
                await conn.commit();
                executed.push({ actionId: act.action_id, actionType: act.action_type, status: 'Assigned', linkedDispatchId: dispIns.insertId });
            } else if (act.action_type === 'resource_allocation') {
                const batchId = act.target_entity_id;
                const qtyToAllocate = Number(act.approved_qty || act.proposed_qty || 0);
                if (qtyToAllocate <= 0) throw new Error('Approved allocation quantity must be greater than zero');

                const [resRows] = await conn.query(
                    `SELECT r.id, r.quantity, r.unit, r.expiry_date, r.location, rt.resource_name
                     FROM resources r JOIN resource_types rt ON r.resource_id = rt.resource_id
                     WHERE r.id = ? FOR UPDATE`,
                    [batchId]
                );
                if (resRows.length === 0) throw new Error(`Inventory batch #${batchId} not found`);
                const batch = resRows[0];
                if (batch.expiry_date && new Date(batch.expiry_date) < new Date(new Date().toDateString())) {
                    throw new Error(`Inventory batch #${batchId} (${batch.resource_name}) is expired`);
                }
                if (Number(batch.quantity) < qtyToAllocate) {
                    throw new Error(`Insufficient stock in batch #${batchId}: requested ${qtyToAllocate}, available ${batch.quantity}`);
                }

                const remaining = Number(batch.quantity) - qtyToAllocate;
                await conn.query('UPDATE resources SET quantity = ? WHERE id = ?', [remaining, batchId]);
                await conn.query(
                    'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                    [linkedRequestId, 'Processing', 'Processing', adminUserId, `ACID allocated ${qtyToAllocate} ${batch.unit} of ${batch.resource_name} from Batch #${batchId} (remaining: ${remaining})`]
                ).catch(() => {});
                await conn.query(
                    `UPDATE response_plan_actions
                     SET action_status = 'Assigned', linked_request_id = ?, dispatched_qty = ?,
                         executed_at = NOW(), status_notes = ?
                     WHERE action_id = ?`,
                    [linkedRequestId, qtyToAllocate, `ACID stock deducted (${qtyToAllocate} ${batch.unit}); remaining batch stock: ${remaining}`, act.action_id]
                );
                await conn.commit();
                executed.push({ actionId: act.action_id, actionType: act.action_type, status: 'Assigned', allocatedQty: qtyToAllocate, remainingStock: remaining });
            } else {
                // facility_coordination / operational_request
                await conn.query(
                    `UPDATE response_plan_actions
                     SET action_status = 'Assigned', linked_request_id = ?, executed_at = NOW(),
                         status_notes = 'Coordinator notification queued for manual facility verification'
                     WHERE action_id = ?`,
                    [linkedRequestId, act.action_id]
                );
                await conn.query(
                    `INSERT INTO dispatch_notifications (
                        plan_id, action_id, recipient_type, recipient_id, recipient_name, recipient_contact,
                        channel, message_text, delivery_status
                    ) VALUES (?, ?, 'coordinator', ?, ?, NULL, 'in_app', ?, 'Queued_Offline')`,
                    [planId, act.action_id, adminUserId, 'Operations Coordinator', `${act.title} — confirm live capacity before field referral.`]
                );
                await conn.commit();
                executed.push({ actionId: act.action_id, actionType: act.action_type, status: 'Assigned' });
            }
        } catch (execErr) {
            if (conn) {
                try { await conn.rollback(); } catch (_) {}
            }
            await mysqlDb.query(
                `UPDATE response_plan_actions SET action_status = 'Failed', status_notes = ? WHERE action_id = ?`,
                [String(execErr.message || 'Execution failed').slice(0, 480), act.action_id]
            ).catch(() => {});
            failed.push({ actionId: act.action_id, actionType: act.action_type, error: execErr.message });
        } finally {
            if (conn) conn.release();
        }
    }

    const planStatus = await recalculatePlanStatus(mysqlDb, planId);
    await mysqlDb.query(
        `UPDATE agent_sessions SET session_status = 'Executed' WHERE session_id = ?`,
        [plan.session_id]
    ).catch(() => {});

    await mysqlDb.query(
        `INSERT INTO ai_processing_audit_logs (report_id, action, actor_user_id, details_json)
         VALUES (?, 'response_plan_executed', ?, ?)`,
        [
            plan.report_id,
            adminUserId,
            JSON.stringify({ planId: Number(planId), linkedRequestId, executedCount: executed.length, failedCount: failed.length, planStatus })
        ]
    );

    return {
        planId: Number(planId),
        linkedRequestId,
        planStatus,
        executed,
        failed
    };
}

/**
 * Transitions an executed action across its operational lifecycle:
 *   Assigned -> Acknowledged -> En_Route -> Arrived -> Completed | Cancelled
 * Keeps Phase 2 vehicles, drivers, volunteers, and requests synchronized!
 */
async function updateActionLifecycleStatus(mysqlDb, actionId, { status, notes = null }, actorUserId = null) {
    const nextStatus = String(status || '').trim();
    if (!VALID_ACTION_LIFECYCLE.includes(nextStatus)) {
        const err = new Error(`Invalid action status '${nextStatus}'`);
        err.statusCode = 400;
        throw err;
    }

    const [rows] = await mysqlDb.query('SELECT * FROM response_plan_actions WHERE action_id = ?', [actionId]);
    if (rows.length === 0) {
        const err = new Error(`Action #${actionId} not found`);
        err.statusCode = 404;
        throw err;
    }
    const act = rows[0];

    const completedAtSql = nextStatus === 'Completed' ? ', completed_at = NOW()' : '';
    await mysqlDb.query(
        `UPDATE response_plan_actions SET action_status = ?, status_notes = COALESCE(?, status_notes) ${completedAtSql} WHERE action_id = ?`,
        [nextStatus, notes ? String(notes).trim().slice(0, 500) : null, actionId]
    );

    // Sync Phase 2 operational tables cleanly
    if (act.action_type === 'vehicle_dispatch' && act.linked_dispatch_id) {
        if (nextStatus === 'En_Route') {
            await mysqlDb.query("UPDATE vehicle_dispatches SET dispatch_status = 'En Route' WHERE dispatch_id = ?", [act.linked_dispatch_id]);
            if (act.secondary_entity_id) {
                await mysqlDb.query("UPDATE drivers SET availability_status = 'On_Mission' WHERE driver_id = ?", [act.secondary_entity_id]);
            }
        } else if (nextStatus === 'Completed') {
            await mysqlDb.query("UPDATE vehicle_dispatches SET dispatch_status = 'Delivered', completed_at = NOW() WHERE dispatch_id = ?", [act.linked_dispatch_id]);
            if (act.target_entity_id) await mysqlDb.query("UPDATE vehicles SET veh_status = 'available' WHERE vehicle_id = ?", [act.target_entity_id]);
            if (act.secondary_entity_id) await mysqlDb.query("UPDATE drivers SET availability_status = 'Available' WHERE driver_id = ?", [act.secondary_entity_id]);
        } else if (nextStatus === 'Cancelled') {
            await mysqlDb.query("UPDATE vehicle_dispatches SET dispatch_status = 'Cancelled', completed_at = NOW() WHERE dispatch_id = ?", [act.linked_dispatch_id]);
            if (act.target_entity_id) await mysqlDb.query("UPDATE vehicles SET veh_status = 'available' WHERE vehicle_id = ?", [act.target_entity_id]);
            if (act.secondary_entity_id) await mysqlDb.query("UPDATE drivers SET availability_status = 'Available' WHERE driver_id = ?", [act.secondary_entity_id]);
        }
    }

    if (act.action_type === 'volunteer_assignment' && act.target_entity_id && (nextStatus === 'Completed' || nextStatus === 'Cancelled')) {
        if (nextStatus === 'Cancelled' && act.linked_request_id) {
            await mysqlDb.query('DELETE FROM volunteer_request_assignment WHERE volunteer_id = ? AND request_id = ?', [act.target_entity_id, act.linked_request_id]);
        }
        await syncVolunteerMissionStatus(mysqlDb, act.target_entity_id).catch(() => {});
    }

    const planStatus = await recalculatePlanStatus(mysqlDb, act.plan_id);
    if (planStatus === 'Completed' && act.linked_request_id) {
        await mysqlDb.query("UPDATE requests SET status = 'Completed' WHERE request_id = ?", [act.linked_request_id]);
        await syncVolunteersForRequest(mysqlDb, act.linked_request_id).catch(() => {});
    }

    await mysqlDb.query(
        `INSERT INTO ai_processing_audit_logs (report_id, action, actor_user_id, details_json)
         VALUES (?, 'dispatch_action_status_updated', ?, ?)`,
        [
            act.report_id,
            actorUserId || null,
            JSON.stringify({ planId: act.plan_id, actionId: Number(actionId), from: act.action_status, to: nextStatus, notes })
        ]
    );

    return { actionId: Number(actionId), planId: act.plan_id, actionStatus: nextStatus, planStatus };
}

/**
 * Records explicit volunteer/driver acknowledgement or decline on a queued notification.
 */
async function acknowledgeNotification(mysqlDb, notificationId, { deliveryStatus = 'Acknowledged', notes = null }, actorUserId = null) {
    const clean = String(deliveryStatus || '').trim();
    if (!['Sent', 'Acknowledged', 'Declined', 'Failed'].includes(clean)) {
        const err = new Error('deliveryStatus must be Sent, Acknowledged, Declined, or Failed');
        err.statusCode = 400;
        throw err;
    }

    const [rows] = await mysqlDb.query('SELECT * FROM dispatch_notifications WHERE notification_id = ?', [notificationId]);
    if (rows.length === 0) {
        const err = new Error(`Notification #${notificationId} not found`);
        err.statusCode = 404;
        throw err;
    }
    const notif = rows[0];

    await mysqlDb.query(
        `UPDATE dispatch_notifications
         SET delivery_status = ?, acknowledged_at = IF(? IN ('Acknowledged', 'Declined'), NOW(), acknowledged_at),
             acknowledgement_notes = ?
         WHERE notification_id = ?`,
        [clean, clean, notes ? String(notes).trim().slice(0, 500) : null, notificationId]
    );

    if (clean === 'Acknowledged' && notif.action_id) {
        const [actRows] = await mysqlDb.query('SELECT action_status FROM response_plan_actions WHERE action_id = ?', [notif.action_id]);
        if (actRows[0]?.action_status === 'Assigned') {
            await updateActionLifecycleStatus(mysqlDb, notif.action_id, {
                status: 'Acknowledged',
                notes: `Acknowledged by ${notif.recipient_name}${notes ? `: ${notes}` : ''}`
            }, actorUserId);
        }
    }

    return { notificationId: Number(notificationId), deliveryStatus: clean, actionId: notif.action_id };
}

/**
 * Allows an administrator to add selected eligible volunteers (from locality-aware
 * matching) into a proposed Response Plan as Awaiting_Approval actions.
 * NEVER auto-dispatches volunteers; still requires approval + ACID execution.
 */
async function addVolunteersToPlan(mysqlDb, planId, volunteerIds = [], adminUserId = null, roleLabel = 'Locality-Matched Field Support') {
    const cleanPlanId = parseInt(planId, 10);
    if (!Number.isInteger(cleanPlanId) || cleanPlanId <= 0) {
        const err = new Error('Valid planId is required');
        err.statusCode = 400;
        throw err;
    }
    const ids = Array.from(new Set((Array.isArray(volunteerIds) ? volunteerIds : [volunteerIds]).map(x => parseInt(x, 10)).filter(n => Number.isInteger(n) && n > 0)));
    if (ids.length === 0) {
        const err = new Error('Select at least one eligible volunteer');
        err.statusCode = 400;
        throw err;
    }

    const [plans] = await mysqlDb.query('SELECT * FROM response_plans WHERE plan_id = ?', [cleanPlanId]);
    if (plans.length === 0) {
        const err = new Error(`Response plan #${cleanPlanId} not found`);
        err.statusCode = 404;
        throw err;
    }
    const plan = plans[0];

    const [repRows] = await mysqlDb.query('SELECT reported_location_text, reported_latitude, reported_longitude FROM emergency_reports WHERE report_id = ?', [plan.report_id]);
    const rep = repRows[0] || {};
    const matchRes = await localityVolunteerService.matchVolunteersForEmergency(mysqlDb, {
        locationText: plan.location_text || rep.reported_location_text || null,
        latitude: rep.reported_latitude ?? null,
        longitude: rep.reported_longitude ?? null,
        limit: 200
    });
    const eligibleById = new Map(matchRes.rankedEligible.map(v => [v.volunteerId, v]));

    const added = [];
    const skipped = [];

    for (const volId of ids) {
        const vol = eligibleById.get(volId);
        if (!vol) {
            skipped.push({ volunteerId: volId, reason: 'Volunteer is not eligible (inactive, unavailable, suspended, on mission, or over-assigned)' });
            continue;
        }
        const [dup] = await mysqlDb.query(
            `SELECT action_id FROM response_plan_actions
             WHERE plan_id = ? AND action_type = 'volunteer_assignment' AND target_entity_id = ?
               AND action_status NOT IN ('Rejected', 'Cancelled')`,
            [cleanPlanId, volId]
        );
        if (dup.length > 0) {
            skipped.push({ volunteerId: volId, reason: 'Already proposed or assigned in this Response Plan' });
            continue;
        }

        const locTag = [vol.locality, vol.district].filter(Boolean).join(', ') || vol.area || 'Location unverified';
        const distTag = vol.distanceKm !== null ? ` · ${vol.distanceKm} km` : '';
        const demoTag = vol.isDemo ? ' [DEMO]' : '';
        const title = `Assign Volunteer #${vol.volunteerId}: ${vol.fullName}${demoTag} (${roleLabel} · ${locTag}${distTag})`;
        const details = {
            volunteerId: vol.volunteerId,
            fullName: vol.fullName,
            skills: vol.skills,
            certifications: vol.certifications,
            certificationStatus: vol.certificationStatus,
            availability: vol.availability,
            locality: vol.locality,
            taluk: vol.taluk,
            district: vol.district,
            distanceKm: vol.distanceKm,
            matchTier: vol.matchTier,
            matchTierLabel: vol.matchTierLabel,
            verificationStatus: vol.verificationStatus,
            isDemo: vol.isDemo,
            demoLabel: vol.demoLabel,
            proposedRole: roleLabel
        };

        const [ins] = await mysqlDb.query(
            `INSERT INTO response_plan_actions (
                plan_id, report_id, action_type, target_entity_type, target_entity_id,
                title, details_json, requested_qty, available_qty, proposed_qty, action_status
            ) VALUES (?, ?, 'volunteer_assignment', 'volunteer', ?, ?, ?, 1, 1, 1, 'Awaiting_Approval')`,
            [cleanPlanId, plan.report_id, volId, title, JSON.stringify(details)]
        );
        added.push({ actionId: ins.insertId, volunteerId: volId, fullName: vol.fullName, status: 'Awaiting_Approval' });
    }

    if (added.length > 0) {
        await recalculatePlanStatus(mysqlDb, cleanPlanId);
        await mysqlDb.query(
            `INSERT INTO ai_processing_audit_logs (report_id, action, actor_user_id, details_json)
             VALUES (?, 'plan_volunteers_added', ?, ?)`,
            [plan.report_id, adminUserId || null, JSON.stringify({ planId: cleanPlanId, addedCount: added.length, volunteerIds: added.map(a => a.volunteerId), executedAutomatically: false })]
        );
    }

    return { planId: cleanPlanId, added, skipped, executedAutomatically: false };
}

module.exports = {
    VALID_ACTION_LIFECYCLE,
    getReportAgentDossier,
    reviewPlanAction,
    approveOrRejectPlan,
    executeApprovedPlan,
    updateActionLifecycleStatus,
    acknowledgeNotification,
    addVolunteersToPlan
};
