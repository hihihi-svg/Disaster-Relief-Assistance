/**
 * =============================================================================
 * RELIEFX PHASE 3 — AGENTIC EMERGENCY RESPONSE & DISPATCH MANAGEMENT ROUTES
 *
 * Replaces the retired legacy classification-first AI routes.
 * Mounted under:
 *   - `/api/emergency-reports` (offline-first channel-agnostic text/audio intake)
 *   - `/dashboard/agent` (Admin RBAC protected via `isAdmin`)
 * =============================================================================
 */

const express = require('express');
const bcrypt = require('bcrypt');
const agentEngine = require('../services/agent/emergencyResponseAgent');
const executionService = require('../services/agent/responseExecutionService');
const offlineGeoService = require('../services/agent/offlineGeospatialService');
const localAudioService = require('../services/agent/localAudioTranscriptionService');
const geoSyncService = require('../services/geoFacilitySyncService');
const hazardZoneService = require('../services/hazardZoneService');
const impactService = require('../services/disasterImpactAnalysisService');
const localityVolunteerService = require('../services/localityVolunteerService');
const { getMongoDb } = require('../mongo');

async function resolveMongoSafely(options = {}) {
    if (options.mongoDb !== undefined) return options.mongoDb;
    if (!process.env.MONGODB_URI) return null;
    try {
        return await getMongoDb();
    } catch (_) {
        return null;
    }
}

async function checkOllamaOnline(cfg, fetchImpl = global.fetch) {
    try {
        const res = await fetchImpl(`${cfg.baseUrl}/api/tags`, { signal: AbortSignal.timeout(1800) });
        if (!res.ok) return { reachable: false, models: [] };
        const json = await res.json();
        return {
            reachable: true,
            models: Array.isArray(json.models) ? json.models.map(m => m.name) : []
        };
    } catch (_) {
        return { reachable: false, models: [] };
    }
}

async function insertRawEmergencyReport(mysqlDb, body, actorUserId = null) {
    const rawMessage = String(body?.rawMessage ?? body?.message ?? body?.text ?? body?.raw_message ?? '').trim();
    if (!rawMessage) {
        const err = new Error('Emergency description text is required');
        err.statusCode = 400;
        throw err;
    }

    const validChannels = ['web', 'sms', 'whatsapp', 'voice', 'phone_call', 'api'];
    const rawCh = String(body?.channel || 'web').trim().toLowerCase();
    const channel = validChannels.includes(rawCh) ? rawCh : 'web';

    let lat = null;
    let lon = null;
    const rawLat = body?.latitude ?? body?.reported_latitude;
    const rawLon = body?.longitude ?? body?.reported_longitude;
    if (rawLat !== undefined && rawLat !== null && rawLat !== '' && rawLon !== undefined && rawLon !== null && rawLon !== '') {
        const chk = geoSyncService.validateCoordinates(rawLat, rawLon);
        if (!chk.valid) {
            const err = new Error(`Invalid coordinates: ${chk.reason}`);
            err.statusCode = 400;
            throw err;
        }
        lat = chk.latitude;
        lon = chk.longitude;
    }

    const reportedAtRaw = body?.reportedAt || body?.reported_at || body?.timestamp;
    const parsedDate = reportedAtRaw ? new Date(reportedAtRaw) : new Date();
    const reportedAt = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

    const [ins] = await mysqlDb.query(
        `INSERT INTO emergency_reports (
            channel, channel_message_id, submitted_by_user_id, reporter_name, reporter_contact,
            raw_message, reported_location_text, reported_latitude, reported_longitude,
            reported_at, ai_processing_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')`,
        [
            channel,
            body?.channelMessageId || null,
            actorUserId || null,
            body?.reporterName || body?.reporter_name || null,
            body?.reporterContact || body?.reporter_contact || null,
            rawMessage,
            body?.location || body?.reportedLocationText || body?.reported_location_text || null,
            lat,
            lon,
            reportedAt
        ]
    );
    const reportId = ins.insertId;

    await mysqlDb.query(
        `INSERT INTO ai_processing_audit_logs (report_id, action, actor_user_id, details_json)
         VALUES (?, 'report_submitted', ?, ?)`,
        [reportId, actorUserId || null, JSON.stringify({ channel, hasCoordinates: lat !== null })]
    );

    return { reportId, channel, reportedAt: reportedAt.toISOString(), aiProcessingStatus: 'Pending' };
}

function createEmergencyReportIntakeRouter(db, options = {}) {
    const router = express.Router();

    router.post('/', async (req, res) => {
        try {
            const sessUser = (req.session && req.session.user) || null;
            let actorUserId = (sessUser && sessUser.user_id) || null;
            const rawContact = String(req.body?.reporterContact || req.body?.reporter_contact || '').trim();
            const rawName = String(req.body?.reporterName || req.body?.reporter_name || '').trim();
            const effectiveContact = rawContact || (sessUser && sessUser.email) || null;
            const effectiveName = rawName || (sessUser && sessUser.name) || null;

            // Link to existing user account when reporter provides their registered email
            if (!actorUserId && effectiveContact && effectiveContact.includes('@')) {
                const [uMatch] = await db.query('SELECT user_id FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1', [effectiveContact]).catch(() => [[]]);
                if (uMatch && uMatch[0]) actorUserId = uMatch[0].user_id;
            }

            const hasAudio = Boolean(req.body && req.body.audioBase64);
            let savedAudio = null;
            let sttResult = null;
            let textToStore = String(req.body?.rawMessage ?? req.body?.message ?? req.body?.text ?? req.body?.raw_message ?? '').trim();

            if (hasAudio) {
                savedAudio = localAudioService.saveUploadedAudio({
                    audioBase64: req.body.audioBase64,
                    originalFilename: req.body.audioFilename || 'emergency_audio.wav',
                    mimeType: req.body.audioMimeType || 'audio/wav'
                });
                sttResult = await localAudioService.transcribeLocalAudioFile(savedAudio.fullPath, {
                    disableEngines: Boolean(req.body.disableSttForTest)
                });
                if (sttResult.ok && sttResult.transcript) {
                    textToStore = textToStore ? `${textToStore}\n[Audio Transcript]: ${sttResult.transcript}` : sttResult.transcript;
                } else if (!textToStore) {
                    textToStore = `[Audio uploaded: ${savedAudio.originalFilename}; local transcription failed: ${sttResult.error}]`;
                }
            }

            if (!textToStore) {
                return res.status(400).json({ error: 'Please describe your emergency / relief needs or attach an audio recording.' });
            }

            const created = await insertRawEmergencyReport(db, {
                ...req.body,
                reporterName: effectiveName,
                reporterContact: effectiveContact,
                channel: hasAudio ? 'voice' : (req.body?.channel || 'web'),
                rawMessage: textToStore
            }, actorUserId);

            let audioRecord = null;
            if (savedAudio && sttResult) {
                audioRecord = await localAudioService.recordAudioAttachment(db, created.reportId, savedAudio, sttResult);
            }

            // Optional automatic AI intake analysis & response plan booking (always Awaiting_Approval — never auto-dispatches!)
            if (req.body?.runAgent === true) {
                try {
                    const agentResult = await agentEngine.runEmergencyResponseAgent(db, created.reportId, {
                        mongoDb: options.mongoDb,
                        actorUserId,
                        forceOffline: Boolean(req.body?.forceOffline),
                        enableGeocoding: req.body?.enableGeocoding !== false,
                        ollamaOptions: {
                            disableOllama: Boolean(req.body?.disableOllama),
                            ollamaModel: req.body?.ollamaModel
                        },
                        fetchImpl: options.fetchImpl || global.fetch
                    });
                    return res.status(201).json({
                        message: 'Emergency request submitted and response plan queued for coordinator approval',
                        ...created,
                        planId: agentResult.planId,
                        planStatus: 'Awaiting_Approval',
                        priority: agentResult.plan?.priority || 'Medium',
                        disasterType: agentResult.plan?.disasterType || 'unknown',
                        locationText: agentResult.plan?.locationText || null,
                        emergencySummary: agentResult.plan?.emergencySummary || null,
                        clarificationQuestions: agentResult.clarificationQuestions || [],
                        proposedActionsCount: (agentResult.plan?.actions || []).length,
                        audio: audioRecord ? {
                            audioId: audioRecord.audioId,
                            originalFilename: audioRecord.originalFilename,
                            transcriptionStatus: audioRecord.transcriptionStatus,
                            transcript: audioRecord.transcript,
                            error: audioRecord.error
                        } : null
                    });
                } catch (agentErr) {
                    // Preserve the stored emergency report even if AI planning encounters an error
                    return res.status(201).json({
                        message: 'Emergency report stored locally; coordinator review pending',
                        ...created,
                        planStatus: 'Pending',
                        audio: audioRecord ? {
                            audioId: audioRecord.audioId,
                            originalFilename: audioRecord.originalFilename,
                            transcriptionStatus: audioRecord.transcriptionStatus,
                            transcript: audioRecord.transcript,
                            error: audioRecord.error
                        } : null
                    });
                }
            }

            res.status(201).json({
                message: 'Emergency report stored locally in MySQL',
                ...created,
                audio: audioRecord ? {
                    audioId: audioRecord.audioId,
                    originalFilename: audioRecord.originalFilename,
                    transcriptionStatus: audioRecord.transcriptionStatus,
                    transcript: audioRecord.transcript,
                    error: audioRecord.error
                } : null
            });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to store emergency report' });
        }
    });

    return router;
}

function createAgenticResponseAdminRouter(db, options = {}) {
    const router = express.Router();

    // -------------------------------------------------------------------------
    // 1. COMMAND CENTRE OVERVIEW & LIVE SYSTEM STATUS (ZERO SECRETS)
    // -------------------------------------------------------------------------
    router.get('/overview', async (req, res) => {
        try {
            const cfg = agentEngine.getOllamaConfig();
            const [
                ollamaStatus,
                [reportCounts],
                [planCounts],
                [actionCounts],
                [driverCounts],
                [notifCounts],
                [localGeoCounts],
                [priorityRows],
                [categoryRows],
                [timelineRows],
                [reqPriorityRows],
                [reqStatusRows],
                [resourceRows]
            ] = await Promise.all([
                checkOllamaOnline(cfg, options.fetchImpl || global.fetch),
                db.query('SELECT COUNT(*) AS total_reports FROM emergency_reports'),
                db.query(`
                    SELECT
                        COUNT(*) AS total_plans,
                        SUM(CASE WHEN plan_status IN ('Proposed','Awaiting_Approval') THEN 1 ELSE 0 END) AS awaiting_approval,
                        SUM(CASE WHEN plan_status IN ('Approved','Partially_Approved','Executing') THEN 1 ELSE 0 END) AS active_plans,
                        SUM(CASE WHEN plan_status = 'Completed' THEN 1 ELSE 0 END) AS completed_plans,
                        SUM(CASE WHEN priority = 'Critical' THEN 1 ELSE 0 END) AS critical_plans,
                        SUM(CASE WHEN priority = 'High' THEN 1 ELSE 0 END) AS high_plans
                    FROM response_plans
                `),
                db.query(`
                    SELECT
                        SUM(CASE WHEN action_status IN ('Assigned','Acknowledged','En_Route','Arrived') THEN 1 ELSE 0 END) AS active_deployments,
                        SUM(CASE WHEN action_status = 'Completed' THEN 1 ELSE 0 END) AS completed_deployments,
                        SUM(CASE WHEN action_status = 'Failed' THEN 1 ELSE 0 END) AS failed_actions
                    FROM response_plan_actions
                `),
                db.query(`
                    SELECT COUNT(*) AS total_drivers,
                           SUM(CASE WHEN availability_status = 'Available' THEN 1 ELSE 0 END) AS available_drivers
                    FROM drivers
                `),
                db.query(`
                    SELECT SUM(CASE WHEN delivery_status = 'Queued_Offline' THEN 1 ELSE 0 END) AS queued_notifications,
                           SUM(CASE WHEN delivery_status = 'Acknowledged' THEN 1 ELSE 0 END) AS acknowledged_notifications
                    FROM dispatch_notifications
                `),
                db.query(`
                    SELECT (SELECT COUNT(*) FROM local_geo_hazard_zones) AS cached_zones,
                           (SELECT COUNT(*) FROM local_geo_facilities) AS cached_facilities
                `),
                db.query('SELECT priority, COUNT(*) AS count FROM response_plans GROUP BY priority'),
                db.query('SELECT disaster_type AS category, COUNT(*) AS count FROM response_plans GROUP BY disaster_type ORDER BY count DESC'),
                db.query(`
                    SELECT DATE_FORMAT(reported_at, '%Y-%m-%d') AS day, COUNT(*) AS count
                    FROM emergency_reports
                    WHERE reported_at >= DATE_SUB(CURDATE(), INTERVAL 13 DAY)
                    GROUP BY day ORDER BY day ASC
                `),
                db.query('SELECT priority, COUNT(*) AS count FROM requests GROUP BY priority'),
                db.query('SELECT status, COUNT(*) AS count FROM requests GROUP BY status'),
                db.query(`
                    SELECT rt.resource_name, SUM(r.quantity) AS total_qty, COUNT(*) AS batches,
                           SUM(CASE WHEN r.quantity <= 10 THEN 1 ELSE 0 END) AS low_stock_batches
                    FROM resources r
                    JOIN resource_types rt ON r.resource_id = rt.resource_id
                    GROUP BY rt.resource_id, rt.resource_name
                    ORDER BY total_qty DESC
                `)
            ]);

            const mongoDb = await resolveMongoSafely(options);
            let geoStatus = {
                connected: false,
                mode: 'local_mysql_offline_cache',
                cachedZones: Number(localGeoCounts[0]?.cached_zones || 0),
                cachedFacilities: Number(localGeoCounts[0]?.cached_facilities || 0),
                hazardZones: { total: Number(localGeoCounts[0]?.cached_zones || 0), verifiedActive: 0, draftOrUnverified: Number(localGeoCounts[0]?.cached_zones || 0) },
                geoFacilities: { total: Number(localGeoCounts[0]?.cached_facilities || 0), verifiedOperational: 0, verifiedExternal: 0, unverifiedExternal: 0 }
            };

            if (mongoDb) {
                try {
                    const [hzList, gfList] = await Promise.all([
                        mongoDb.collection('geo_hazard_zones').find({ isTestFixture: { $ne: true } }, { projection: { status: 1, verificationStatus: 1 } }).toArray(),
                        mongoDb.collection('geo_facilities').find({}, { projection: { isOperational: 1, verificationStatus: 1 } }).toArray()
                    ]);
                    const verifiedActive = hzList.filter(z => z.status === 'Active' && z.verificationStatus === 'Verified').length;
                    const verOp = gfList.filter(f => f.isOperational && f.verificationStatus === 'Verified').length;
                    const verExt = gfList.filter(f => !f.isOperational && f.verificationStatus === 'Verified').length;
                    geoStatus = {
                        connected: true,
                        mode: 'mongodb_atlas_online',
                        cachedZones: Number(localGeoCounts[0]?.cached_zones || 0),
                        cachedFacilities: Number(localGeoCounts[0]?.cached_facilities || 0),
                        hazardZones: { total: hzList.length, verifiedActive, draftOrUnverified: hzList.length - verifiedActive },
                        geoFacilities: { total: gfList.length, verifiedOperational: verOp, verifiedExternal: verExt, unverifiedExternal: gfList.length - verOp - verExt }
                    };
                } catch (_) {}
            }

            const pSum = planCounts[0] || {};
            const aSum = actionCounts[0] || {};
            const nSum = notifCounts[0] || {};
            const notifications = [];
            if (Number(pSum.awaiting_approval || 0) > 0) {
                notifications.push({ level: 'critical', tab: 'ai-intelligence', message: `${pSum.awaiting_approval} AI Response Plan(s) awaiting administrator approval.` });
            }
            if (Number(nSum.queued_notifications || 0) > 0) {
                notifications.push({ level: 'medium', tab: 'live-response', message: `${nSum.queued_notifications} volunteer/driver dispatch notification(s) queued awaiting acknowledgement.` });
            }
            const lowStockTotal = resourceRows.reduce((acc, r) => acc + Number(r.low_stock_batches || 0), 0);
            if (lowStockTotal > 0) {
                notifications.push({ level: 'high', tab: 'resources', message: `${lowStockTotal} inventory batch(es) at or below low-stock threshold.` });
            }

            res.json({
                generatedAt: new Date().toISOString(),
                connectivity: {
                    mysql: { connected: true, database: 'reliefx_db' },
                    mongodb: { connected: geoStatus.connected, mode: geoStatus.mode, cachedZones: geoStatus.cachedZones, cachedFacilities: geoStatus.cachedFacilities },
                    ollama: { reachable: ollamaStatus.reachable, configuredModel: cfg.model, installedModels: ollamaStatus.models }
                },
                intelligence: {
                    totalReports: Number(reportCounts[0]?.total_reports || 0),
                    totalPlans: Number(pSum.total_plans || 0),
                    awaitingApprovalPlans: Number(pSum.awaiting_approval || 0),
                    activePlans: Number(pSum.active_plans || 0),
                    completedPlans: Number(pSum.completed_plans || 0),
                    criticalCount: Number(pSum.critical_plans || 0),
                    highCount: Number(pSum.high_plans || 0),
                    activeDeployments: Number(aSum.active_deployments || 0),
                    completedDeployments: Number(aSum.completed_deployments || 0),
                    failedActions: Number(aSum.failed_actions || 0),
                    queuedNotifications: Number(nSum.queued_notifications || 0),
                    totalDrivers: Number(driverCounts[0]?.total_drivers || 0),
                    availableDrivers: Number(driverCounts[0]?.available_drivers || 0),
                    priorityDistribution: priorityRows.map(r => ({ priority: r.priority, count: Number(r.count) })),
                    categoryDistribution: categoryRows.map(r => ({ category: r.category || 'unknown', count: Number(r.count) })),
                    timeline14d: timelineRows.map(r => ({ day: r.day, count: Number(r.count) }))
                },
                operations: {
                    requestPriorityDistribution: reqPriorityRows.map(r => ({ priority: r.priority, count: Number(r.count) })),
                    requestStatusDistribution: reqStatusRows.map(r => ({ status: r.status, count: Number(r.count) })),
                    resourceInventoryByType: resourceRows.map(r => ({
                        resourceName: r.resource_name,
                        totalQuantity: Number(r.total_qty || 0),
                        batches: Number(r.batches || 0),
                        lowStockBatches: Number(r.low_stock_batches || 0)
                    }))
                },
                geospatial: geoStatus,
                notifications
            });
        } catch (err) {
            console.error('Error building EOC overview:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // -------------------------------------------------------------------------
    // 2. UNIFIED EMERGENCY INTAKE (TEXT + LOCAL AUDIO STT) & AGENT EXECUTION
    // -------------------------------------------------------------------------
    router.get('/reports', async (req, res) => {
        try {
            const { priority, status, search } = req.query;
            let sql = `
                SELECT r.*,
                       rp.plan_id AS latest_plan_id,
                       rp.disaster_type AS latest_disaster_type,
                       rp.priority AS latest_priority,
                       rp.plan_status AS latest_plan_status,
                       rp.emergency_summary AS latest_summary,
                       (SELECT COUNT(*) FROM response_plan_actions rpa WHERE rpa.plan_id = rp.plan_id) AS actions_count,
                       (SELECT COUNT(*) FROM emergency_report_audio era WHERE era.report_id = r.report_id) AS audio_count
                FROM emergency_reports r
                LEFT JOIN response_plans rp ON rp.plan_id = (
                    SELECT MAX(p2.plan_id) FROM response_plans p2 WHERE p2.report_id = r.report_id
                )
                WHERE 1=1
            `;
            const params = [];
            if (priority) {
                sql += ' AND rp.priority = ?';
                params.push(priority);
            }
            if (status) {
                sql += ' AND rp.plan_status = ?';
                params.push(status);
            }
            if (search) {
                sql += ' AND (r.raw_message LIKE ? OR r.reported_location_text LIKE ? OR rp.emergency_title LIKE ? OR CAST(r.report_id AS CHAR) LIKE ?)';
                const like = `%${search}%`;
                params.push(like, like, like, like);
            }
            sql += ' ORDER BY r.reported_at DESC, r.report_id DESC LIMIT 120';
            const [rows] = await db.query(sql, params);
            res.json(rows);
        } catch (err) {
            console.error('Error listing reports:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // Unified Text + Local Audio Intake + Optional immediate Local Agentic AI planning
    router.post('/reports/intake', async (req, res) => {
        try {
            const actorUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const hasAudio = Boolean(req.body && req.body.audioBase64);
            let savedAudio = null;
            let sttResult = null;
            let textToStore = String(req.body?.rawMessage || req.body?.text || '').trim();

            if (hasAudio) {
                savedAudio = localAudioService.saveUploadedAudio({
                    audioBase64: req.body.audioBase64,
                    originalFilename: req.body.audioFilename || 'emergency_audio.wav',
                    mimeType: req.body.audioMimeType || 'audio/wav'
                });
                sttResult = await localAudioService.transcribeLocalAudioFile(savedAudio.fullPath, {
                    disableEngines: Boolean(req.body.disableSttForTest)
                });
                if (sttResult.ok && sttResult.transcript) {
                    textToStore = textToStore ? `${textToStore}\n[Audio Transcript]: ${sttResult.transcript}` : sttResult.transcript;
                } else if (!textToStore) {
                    textToStore = `[Audio uploaded: ${savedAudio.originalFilename}; local transcription failed: ${sttResult.error}]`;
                }
            }

            if (!textToStore) {
                return res.status(400).json({ error: 'Provide either emergency description text or an audio recording.' });
            }

            const created = await insertRawEmergencyReport(db, {
                ...req.body,
                channel: hasAudio ? 'voice' : (req.body?.channel || 'web'),
                rawMessage: textToStore
            }, actorUserId);

            let audioRecord = null;
            if (savedAudio && sttResult) {
                audioRecord = await localAudioService.recordAudioAttachment(db, created.reportId, savedAudio, sttResult);
            }

            if (req.body?.runAgent === false) {
                return res.status(201).json({
                    message: 'Emergency report stored locally',
                    reportId: created.reportId,
                    audio: audioRecord
                });
            }

            const agentResult = await agentEngine.runEmergencyResponseAgent(db, created.reportId, {
                mongoDb: options.mongoDb,
                actorUserId,
                forceOffline: Boolean(req.body?.forceOffline),
                enableGeocoding: req.body?.enableGeocoding !== false,
                ollamaOptions: {
                    disableOllama: Boolean(req.body?.disableOllama),
                    ollamaModel: req.body?.ollamaModel
                },
                fetchImpl: options.fetchImpl || global.fetch
            });

            res.status(201).json({
                message: 'Emergency report analyzed and response plan generated',
                audio: audioRecord,
                ...agentResult
            });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Emergency intake failed' });
        }
    });

    router.get('/reports/:reportId', async (req, res) => {
        try {
            const dossier = await executionService.getReportAgentDossier(db, req.params.reportId);
            res.json(dossier);
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to load emergency dossier' });
        }
    });

    // Run or continue agentic conversation (supports admin clarifications + verified coordinates!)
    router.post('/reports/:reportId/analyze', async (req, res) => {
        try {
            const actorUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const reportId = req.params.reportId;

            // Optional verified location/coordinates update before re-running agent
            const hasLat = req.body?.latitude !== undefined && req.body?.latitude !== null && req.body?.latitude !== '';
            const hasLon = req.body?.longitude !== undefined && req.body?.longitude !== null && req.body?.longitude !== '';
            if (hasLat || hasLon) {
                if (!hasLat || !hasLon) {
                    return res.status(400).json({ error: 'Provide both latitude and longitude together' });
                }
                const chk = geoSyncService.validateCoordinates(req.body.latitude, req.body.longitude);
                if (!chk.valid) return res.status(400).json({ error: `Invalid coordinates: ${chk.reason}` });
                await db.query(
                    'UPDATE emergency_reports SET reported_latitude = ?, reported_longitude = ?, reported_location_text = COALESCE(?, reported_location_text) WHERE report_id = ?',
                    [chk.latitude, chk.longitude, req.body.locationText ? String(req.body.locationText).trim().slice(0, 255) : null, reportId]
                );
            } else if (req.body?.locationText) {
                if (req.body?.clearCoordinates) {
                    await db.query(
                        'UPDATE emergency_reports SET reported_location_text = ?, reported_latitude = NULL, reported_longitude = NULL WHERE report_id = ?',
                        [String(req.body.locationText).trim().slice(0, 255), reportId]
                    );
                } else {
                    await db.query('UPDATE emergency_reports SET reported_location_text = ? WHERE report_id = ?', [String(req.body.locationText).trim().slice(0, 255), reportId]);
                }
            }

            const result = await agentEngine.runEmergencyResponseAgent(db, reportId, {
                userFollowUpMessage: req.body?.followUpMessage || null,
                mongoDb: options.mongoDb,
                actorUserId,
                forceOffline: Boolean(req.body?.forceOffline),
                enableGeocoding: req.body?.enableGeocoding !== false,
                ollamaOptions: {
                    disableOllama: Boolean(req.body?.disableOllama),
                    ollamaModel: req.body?.ollamaModel
                },
                fetchImpl: options.fetchImpl || global.fetch
            });
            res.json(result);
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Agent execution failed' });
        }
    });

    // -------------------------------------------------------------------------
    // 3. RESPONSE PLANS, HUMAN APPROVAL, EXECUTION & LIVE DISPATCH TRACKING
    // -------------------------------------------------------------------------
    router.get('/plans', async (req, res) => {
        try {
            const { status } = req.query;
            let sql = `
                SELECT rp.*, r.reported_at, r.linked_request_id,
                       COALESCE(u.fname, '') AS approved_by_name,
                       (SELECT COUNT(*) FROM response_plan_actions a WHERE a.plan_id = rp.plan_id) AS total_actions,
                       (SELECT COUNT(*) FROM response_plan_actions a WHERE a.plan_id = rp.plan_id AND a.action_status = 'Approved') AS approved_actions,
                       (SELECT COUNT(*) FROM response_plan_actions a WHERE a.plan_id = rp.plan_id AND a.action_status IN ('Assigned','Acknowledged','En_Route','Arrived')) AS active_actions,
                       (SELECT COUNT(*) FROM response_plan_actions a WHERE a.plan_id = rp.plan_id AND a.action_status = 'Completed') AS completed_actions
                FROM response_plans rp
                JOIN emergency_reports r ON rp.report_id = r.report_id
                LEFT JOIN users u ON rp.approved_by = u.user_id
                WHERE 1=1
            `;
            const params = [];
            if (status) {
                sql += ' AND rp.plan_status = ?';
                params.push(status);
            }
            sql += ' ORDER BY rp.updated_at DESC, rp.plan_id DESC LIMIT 100';
            const [rows] = await db.query(sql, params);
            res.json(rows);
        } catch (err) {
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.put('/plans/:planId/decision', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await executionService.approveOrRejectPlan(db, req.params.planId, {
                decision: req.body?.decision,
                notes: req.body?.notes || null
            }, adminUserId);
            res.json({ message: `Response Plan #${result.planId} marked ${result.planStatus}`, ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Plan decision failed' });
        }
    });

    router.put('/actions/:actionId/review', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await executionService.reviewPlanAction(db, req.params.actionId, req.body || {}, adminUserId);
            res.json({ message: `Action #${result.actionId} updated to ${result.actionStatus}`, ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Action review failed' });
        }
    });

    router.post('/plans/:planId/execute', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await executionService.executeApprovedPlan(db, req.params.planId, adminUserId);
            res.json({ message: `Executed ${result.executed.length} approved action(s) (${result.failed.length} failed)`, ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Plan execution failed' });
        }
    });

    router.put('/actions/:actionId/status', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await executionService.updateActionLifecycleStatus(db, req.params.actionId, req.body || {}, adminUserId);
            res.json({ message: `Action #${result.actionId} moved to ${result.actionStatus}`, ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update action status' });
        }
    });

    router.put('/notifications/:notificationId/status', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await executionService.acknowledgeNotification(db, req.params.notificationId, req.body || {}, adminUserId);
            res.json({ message: `Notification #${result.notificationId} updated to ${result.deliveryStatus}`, ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update notification' });
        }
    });

    router.post('/plans/:planId/actions/volunteers', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const result = await executionService.addVolunteersToPlan(
                db,
                req.params.planId,
                req.body?.volunteerIds || [],
                adminUserId,
                req.body?.roleLabel || 'Locality-Matched Field Support'
            );
            res.status(201).json({
                message: `Added ${result.added.length} volunteer(s) to Response Plan #${result.planId} (Awaiting Approval)`,
                ...result
            });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to add volunteers to plan' });
        }
    });

    // -------------------------------------------------------------------------
    // 4. LOCALITY-AWARE VOLUNTEER MANAGEMENT, REGISTRY, BULK DEMO & MATCHING
    // -------------------------------------------------------------------------
    router.get('/volunteers-management', async (req, res) => {
        try {
            const data = await localityVolunteerService.getVolunteerManagementDashboard(db, {
                search: req.query.search || '',
                district: req.query.district || '',
                taluk: req.query.taluk || '',
                locality: req.query.locality || '',
                skill: req.query.skill || '',
                status: req.query.status || '',
                availability: req.query.availability || '',
                isAvailable: req.query.isAvailable,
                verificationStatus: req.query.verificationStatus || '',
                isDemo: req.query.isDemo
            });
            res.json(data);
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to load volunteer management dashboard' });
        }
    });

    router.post('/volunteers', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const created = await localityVolunteerService.createVolunteerTransactional(db, req.body || {}, adminUserId);
            res.status(201).json({ message: 'Volunteer profile created', ...created });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to create volunteer profile' });
        }
    });

    router.get('/volunteers/:volunteerId', async (req, res) => {
        try {
            const detail = await localityVolunteerService.getVolunteerDetail(db, req.params.volunteerId);
            res.json(detail);
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to fetch volunteer profile' });
        }
    });

    router.put('/volunteers/:volunteerId', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const updated = await localityVolunteerService.updateVolunteerTransactional(db, req.params.volunteerId, req.body || {}, adminUserId);
            res.json({ message: 'Volunteer profile updated', ...updated });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update volunteer profile' });
        }
    });

    router.post('/volunteers/match', async (req, res) => {
        try {
            const body = req.body || {};
            let locality = body.locality || null;
            let taluk = body.taluk || null;
            let district = body.district || null;
            let state = body.state || null;
            let locationText = body.locationText || null;
            let latitude = body.latitude ?? null;
            let longitude = body.longitude ?? null;
            let requiredSkills = body.requiredSkills || [];

            if (body.reportId) {
                const [reps] = await db.query('SELECT * FROM emergency_reports WHERE report_id = ?', [body.reportId]);
                if (reps.length === 0) return res.status(404).json({ error: `Emergency report #${body.reportId} not found` });
                const rep = reps[0];
                const [plans] = await db.query('SELECT location_text, disaster_type FROM response_plans WHERE report_id = ? ORDER BY plan_id DESC LIMIT 1', [body.reportId]);
                locationText = locationText || plans[0]?.location_text || rep.reported_location_text || null;
                if (latitude === null || latitude === '') latitude = rep.reported_latitude;
                if (longitude === null || longitude === '') longitude = rep.reported_longitude;
            }

            const result = await localityVolunteerService.matchVolunteersForEmergency(db, {
                locality,
                taluk,
                district,
                state,
                locationText,
                latitude,
                longitude,
                requiredSkills,
                nearbyRadiusKm: body.nearbyRadiusKm || 120,
                includeDemo: body.includeDemo === undefined ? true : Boolean(body.includeDemo),
                verifiedOnly: Boolean(body.verifiedOnly),
                limit: body.limit || 120
            });
            res.json(result);
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Locality volunteer matching failed' });
        }
    });

    router.post('/volunteers/sync-mongo', async (req, res) => {
        try {
            const mongoDb = await resolveMongoSafely(options);
            const result = await localityVolunteerService.syncVolunteerLocationsToMongo(db, mongoDb);
            res.json({ message: result.mongoAvailable ? `Synchronized ${result.synced} volunteer locations to MongoDB Atlas` : 'MongoDB Atlas offline; MySQL remains operational source of truth', ...result });
        } catch (err) {
            res.status(500).json({ error: err.message || 'Volunteer geospatial sync failed' });
        }
    });

    router.get('/volunteers-registry', async (req, res) => {
        try {
            const [rows] = await db.query(`
                SELECT v.*, u.fname AS full_name, u.email,
                       COALESCE(o.organization_name, v.vol_org, 'Independent') AS organization_name,
                       COALESCE(GROUP_CONCAT(DISTINCT s.skill_name ORDER BY s.skill_name SEPARATOR ', '), '') AS skills,
                       (SELECT COUNT(*) FROM volunteer_request_assignment vra WHERE vra.volunteer_id = v.volunteer_id) AS assignment_history_count
                FROM volunteers v
                JOIN users u ON v.user_id = u.user_id
                LEFT JOIN organizations o ON v.organization_id = o.organization_id
                LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
                LEFT JOIN skills s ON vs.skill_id = s.skill_id
                GROUP BY v.volunteer_id
                ORDER BY v.is_demo ASC, FIELD(v.verification_status, 'Verified', 'Unverified', 'Suspended'), v.volunteer_id DESC
            `);
            res.json(rows);
        } catch (err) {
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.put('/volunteers-registry/:volunteerId', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const updated = await localityVolunteerService.updateVolunteerTransactional(db, req.params.volunteerId, req.body || {}, adminUserId);
            res.json({ message: 'Volunteer profile updated', ...updated });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update volunteer profile' });
        }
    });

    router.post('/volunteers-registry/bulk-import', async (req, res) => {
        try {
            const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
            const list = Array.isArray(req.body?.volunteers) ? req.body.volunteers : null;
            const result = await localityVolunteerService.bulkCreateVolunteersTransactional(db, list, adminUserId);
            res.status(201).json({
                message: `Imported ${result.imported} volunteer(s) (${result.duplicatesSkipped} duplicate(s) skipped, ${result.failed} failed)`,
                ...result
            });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Bulk volunteer import failed' });
        }
    });

    // -------------------------------------------------------------------------
    // 5. DRIVER & VEHICLE READINESS REGISTRY (PART 6)
    // -------------------------------------------------------------------------
    router.get('/drivers', async (req, res) => {
        try {
            const [rows] = await db.query(`
                SELECT d.*, COALESCE(o.organization_name, 'Independent') AS organization_name,
                       (SELECT COUNT(*) FROM vehicles v WHERE v.driver_id = d.driver_id) AS assigned_vehicles_count
                FROM drivers d
                LEFT JOIN organizations o ON d.organization_id = o.organization_id
                ORDER BY d.driver_id DESC
            `);
            res.json(rows);
        } catch (err) {
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.post('/drivers', async (req, res) => {
        try {
            const { full_name, phone, license_number, license_type, availability_status, verification_status, current_location, organization_id, notes } = req.body || {};
            if (!full_name || !phone || !license_number) {
                return res.status(400).json({ error: 'full_name, phone, and license_number are required' });
            }
            const [ins] = await db.query(
                `INSERT INTO drivers (full_name, phone, license_number, license_type, availability_status, verification_status, current_location, organization_id, notes)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    String(full_name).trim(),
                    String(phone).trim(),
                    String(license_number).trim(),
                    license_type || 'Commercial / Emergency',
                    ['Available', 'Assigned', 'On_Mission', 'Off_Duty', 'Unavailable'].includes(availability_status) ? availability_status : 'Available',
                    ['Unverified', 'Verified', 'Suspended'].includes(verification_status) ? verification_status : 'Unverified',
                    current_location || null,
                    organization_id ? Number(organization_id) : null,
                    notes || null
                ]
            );
            res.status(201).json({ message: 'Driver registered', driver_id: ins.insertId });
        } catch (err) {
            if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A driver with this license number already exists' });
            res.status(500).json({ error: err.message || 'Failed to register driver' });
        }
    });

    router.put('/drivers/:driverId', async (req, res) => {
        try {
            const driverId = parseInt(req.params.driverId, 10);
            const [rows] = await db.query('SELECT * FROM drivers WHERE driver_id = ?', [driverId]);
            if (rows.length === 0) return res.status(404).json({ error: 'Driver not found' });
            const cur = rows[0];
            await db.query(
                `UPDATE drivers
                 SET full_name = ?, phone = ?, license_type = ?, availability_status = ?,
                     verification_status = ?, current_location = ?, notes = ?
                 WHERE driver_id = ?`,
                [
                    req.body.full_name || cur.full_name,
                    req.body.phone || cur.phone,
                    req.body.license_type || cur.license_type,
                    req.body.availability_status || cur.availability_status,
                    req.body.verification_status || cur.verification_status,
                    req.body.current_location !== undefined ? req.body.current_location : cur.current_location,
                    req.body.notes !== undefined ? req.body.notes : cur.notes,
                    driverId
                ]
            );
            res.json({ message: 'Driver updated', driver_id: driverId });
        } catch (err) {
            res.status(500).json({ error: err.message || 'Failed to update driver' });
        }
    });

    router.delete('/drivers/:driverId', async (req, res) => {
        try {
            const driverId = parseInt(req.params.driverId, 10);
            const [rows] = await db.query('SELECT availability_status FROM drivers WHERE driver_id = ?', [driverId]);
            if (rows.length === 0) return res.status(404).json({ error: 'Driver not found' });
            if (['Assigned', 'On_Mission'].includes(rows[0].availability_status)) {
                return res.status(409).json({ error: 'Cannot delete a driver who is currently assigned or on a mission' });
            }
            await db.query('DELETE FROM drivers WHERE driver_id = ?', [driverId]);
            res.json({ message: 'Driver removed', driver_id: driverId });
        } catch (err) {
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.put('/vehicles/:vehicleId/readiness', async (req, res) => {
        try {
            const vehicleId = parseInt(req.params.vehicleId, 10);
            const [rows] = await db.query('SELECT * FROM vehicles WHERE vehicle_id = ?', [vehicleId]);
            if (rows.length === 0) return res.status(404).json({ error: 'Vehicle not found' });
            const cur = rows[0];
            const validReady = ['Ready', 'Needs_Inspection', 'Maintenance', 'Out_of_Service'];
            const readiness = req.body.readiness_status && validReady.includes(req.body.readiness_status)
                ? req.body.readiness_status
                : cur.readiness_status;

            await db.query(
                `UPDATE vehicles
                 SET readiness_status = ?, equipment_list = ?, driver_id = ?, last_inspected_at = NOW()
                 WHERE vehicle_id = ?`,
                [
                    readiness,
                    req.body.equipment_list !== undefined ? req.body.equipment_list : cur.equipment_list,
                    req.body.driver_id !== undefined ? (req.body.driver_id ? Number(req.body.driver_id) : null) : cur.driver_id,
                    vehicleId
                ]
            );
            res.json({ message: 'Vehicle readiness updated', vehicle_id: vehicleId, readiness_status: readiness });
        } catch (err) {
            res.status(500).json({ error: err.message || 'Failed to update vehicle readiness' });
        }
    });

    // -------------------------------------------------------------------------
    // 6. GEOSPATIAL EXPLORERS (DUAL ONLINE ATLAS / LOCAL OFFLINE CACHE) & AUDIT
    // -------------------------------------------------------------------------
    router.post('/geospatial/sync-cache', async (req, res) => {
        try {
            const result = await offlineGeoService.syncAtlasToLocalCache(db, options.mongoDb);
            res.json({ message: 'Local offline geospatial cache synchronized', ...result });
        } catch (err) {
            res.status(500).json({ error: err.message || 'Geospatial sync failed' });
        }
    });

    router.get('/hazard-zones', async (req, res) => {
        try {
            const mongoDb = await resolveMongoSafely(options);
            if (mongoDb) {
                const filters = { excludeTestFixtures: true, limit: 200 };
                if (req.query.hazardType) filters.hazardType = req.query.hazardType;
                if (req.query.verificationStatus) filters.verificationStatus = req.query.verificationStatus;
                const zones = await hazardZoneService.getHazardZones(mongoDb, filters);
                return res.json({ mongoAvailable: true, geospatialSource: 'mongodb_atlas', count: zones.length, zones });
            }
            let sql = 'SELECT * FROM local_geo_hazard_zones WHERE 1=1';
            const params = [];
            if (req.query.hazardType) { sql += ' AND hazard_type = ?'; params.push(req.query.hazardType); }
            if (req.query.verificationStatus) { sql += ' AND verification_status = ?'; params.push(req.query.verificationStatus); }
            const [rows] = await db.query(sql + ' LIMIT 200', params);
            res.json({
                mongoAvailable: false,
                geospatialSource: 'local_mysql_geospatial_cache',
                count: rows.length,
                zones: rows.map(r => ({
                    zoneId: r.zone_id, name: r.name, hazardType: r.hazard_type, severity: r.severity,
                    status: r.status, verificationStatus: r.verification_status,
                    geometryClassification: r.geometry_classification,
                    geometry: typeof r.geometry_json === 'string' ? JSON.parse(r.geometry_json) : r.geometry_json,
                    source: typeof r.source_json === 'string' ? JSON.parse(r.source_json) : (r.source_json || {})
                }))
            });
        } catch (err) {
            res.status(500).json({ error: 'Failed to retrieve hazard zones' });
        }
    });

    router.get('/geo-facilities', async (req, res) => {
        try {
            const mongoDb = await resolveMongoSafely(options);
            const search = req.query.search ? String(req.query.search).trim().toLowerCase() : '';
            let docs = [];
            let source = 'local_mysql_geospatial_cache';
            if (mongoDb) {
                source = 'mongodb_atlas';
                const q = {};
                if (req.query.verificationStatus) q.verificationStatus = req.query.verificationStatus;
                docs = await mongoDb.collection('geo_facilities').find(q).sort({ isOperational: -1, name: 1 }).limit(300).toArray();
            } else {
                let sql = 'SELECT * FROM local_geo_facilities WHERE 1=1';
                const params = [];
                if (req.query.verificationStatus) { sql += ' AND verification_status = ?'; params.push(req.query.verificationStatus); }
                const [rows] = await db.query(sql + ' ORDER BY is_operational DESC, name ASC LIMIT 300', params);
                docs = rows.map(r => ({
                    name: r.name, sourceTable: r.source_table, sourceId: r.source_id, sourceType: r.source_type,
                    address: r.address, locality: r.locality, verificationStatus: r.verification_status,
                    isOperational: Boolean(r.is_operational),
                    geometry: { type: 'Point', coordinates: [Number(r.longitude), Number(r.latitude)] },
                    source: typeof r.source_json === 'string' ? JSON.parse(r.source_json) : (r.source_json || {})
                }));
            }
            const filtered = search ? docs.filter(d => `${d.name || ''} ${d.address || ''} ${d.locality || ''} ${d.sourceType || ''}`.toLowerCase().includes(search)) : docs;
            const verifiedOperational = filtered.filter(f => f.isOperational && f.verificationStatus === 'Verified').length;
            const verifiedExternal = filtered.filter(f => !f.isOperational && f.verificationStatus === 'Verified').length;
            res.json({
                mongoAvailable: Boolean(mongoDb),
                geospatialSource: source,
                summary: { total: filtered.length, verifiedOperational, verifiedExternal, unverifiedExternal: filtered.length - verifiedOperational - verifiedExternal },
                facilities: filtered
            });
        } catch (err) {
            res.status(500).json({ error: 'Failed to retrieve geospatial facilities' });
        }
    });

    router.get('/impact-analysis', async (req, res) => {
        try {
            const mongoDb = await resolveMongoSafely(options);
            if (!mongoDb) {
                return res.json({ mongoAvailable: false, message: 'MongoDB Atlas offline; spatial impact analysis requires Atlas connectivity.', summary: null, zoneReports: [] });
            }
            const assessmentMode = req.query.assessmentMode === 'operational' ? 'operational' : 'provisional';
            const result = await impactService.analyzeAllEligibleHazardZones(mongoDb, {
                assessmentMode,
                hazardType: req.query.hazardType || undefined,
                excludeTestFixtures: true,
                limit: 100
            });
            res.json({ mongoAvailable: true, assessmentMode, ...result });
        } catch (err) {
            res.status(err.statusCode || 500).json({ error: err.message || 'Impact analysis failed' });
        }
    });

    router.get('/audit-logs', async (req, res) => {
        try {
            const source = req.query.source || 'all';
            const search = req.query.search ? String(req.query.search).trim().toLowerCase() : '';
            const items = [];

            if (source === 'all' || source === 'ai') {
                const [aiRows] = await db.query(`
                    SELECT a.*, COALESCE(u.fname, 'System') AS actor_name
                    FROM ai_processing_audit_logs a
                    LEFT JOIN users u ON a.actor_user_id = u.user_id
                    ORDER BY a.created_at DESC, a.audit_id DESC LIMIT 100
                `);
                for (const r of aiRows) {
                    const details = typeof r.details_json === 'string' ? (() => { try { return JSON.parse(r.details_json); } catch (_) { return {}; } })() : (r.details_json || {});
                    items.push({
                        source: 'agent_response',
                        id: `AI-${r.audit_id}`,
                        entityRef: `Report #${r.report_id}`,
                        action: r.action,
                        actorName: r.actor_name,
                        summary: details.notes || details.reviewNotes || JSON.stringify(details).slice(0, 160),
                        createdAt: r.created_at
                    });
                }
            }

            if (source === 'all' || source === 'tools') {
                const [toolRows] = await db.query(`
                    SELECT t.*, COALESCE(u.fname, 'Agent') AS actor_name
                    FROM agent_tool_audit_logs t
                    LEFT JOIN users u ON t.actor_user_id = u.user_id
                    ORDER BY t.created_at DESC, t.tool_log_id DESC LIMIT 100
                `);
                for (const r of toolRows) {
                    items.push({
                        source: 'agent_tool',
                        id: `TOOL-${r.tool_log_id}`,
                        entityRef: r.report_id ? `Report #${r.report_id}` : 'Session',
                        action: `${r.tool_name} (${r.execution_status})`,
                        actorName: r.actor_name,
                        summary: `${r.latency_ms} ms · ${typeof r.result_summary_json === 'string' ? r.result_summary_json : JSON.stringify(r.result_summary_json || {})}`.slice(0, 160),
                        createdAt: r.created_at
                    });
                }
            }

            if (source === 'all' || source === 'operations') {
                const [opRows] = await db.query(`
                    SELECT a.*, COALESCE(u.fname, 'System') AS actor_name
                    FROM operation_audit_logs a
                    LEFT JOIN users u ON a.actor_user_id = u.user_id
                    ORDER BY a.created_at DESC, a.audit_id DESC LIMIT 100
                `).catch(() => [[]]);
                for (const r of opRows) {
                    items.push({
                        source: 'operations',
                        id: `OP-${r.audit_id}`,
                        entityRef: `${r.entity_type} #${r.entity_id}`,
                        action: r.action,
                        actorName: r.actor_name,
                        summary: r.details || r.notes || r.action,
                        createdAt: r.created_at
                    });
                }
            }

            items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
            const filtered = search
                ? items.filter(i => `${i.action} ${i.entityRef} ${i.actorName} ${i.summary}`.toLowerCase().includes(search))
                : items;
            res.json(filtered.slice(0, 150));
        } catch (err) {
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    return router;
}

module.exports = {
    createEmergencyReportIntakeRouter,
    createAgenticResponseAdminRouter
};
