/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 4B: READ-ONLY DISASTER IMPACT ANALYSIS CLI
 *
 * Usage:
 *   node scripts/run_disaster_impact_analysis.js
 *
 * Connects to MongoDB Atlas (`reliefx_intelligence`), evaluates operational
 * eligibility, runs read-only provisional geospatial impact assessments across
 * eligible hazard zones, prints per-zone exposure & nearby alternative
 * summaries with provenance and limitations, and closes MongoDB cleanly.
 *
 * Strictly READ-ONLY: NEVER creates, updates, verifies, activates, or deletes
 * any hazard zone or facility record.
 * =============================================================================
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { connectMongo, closeMongo, getMongoDbName } = require('../mongo');
const impactService = require('../services/disasterImpactAnalysisService');
const hazardZoneService = require('../services/hazardZoneService');

async function main() {
    const dbName = getMongoDbName();
    try {
        const mongoDb = await connectMongo(dbName);

        const hzCol = mongoDb.collection(hazardZoneService.HAZARD_ZONES_COLLECTION);
        const facCol = mongoDb.collection(hazardZoneService.FACILITIES_COLLECTION);

        const beforeCounts = {
            geo_hazard_zones: await hzCol.countDocuments(),
            geo_facilities: await facCol.countDocuments(),
            test_fixtures_in_hazard_zones: await hzCol.countDocuments({ isTestFixture: true })
        };

        // 1. Evaluate Operational Mode first (strict Active + Verified + observed_extent criteria)
        const operationalBatch = await impactService.analyzeAllEligibleHazardZones(mongoDb, {
            assessmentMode: 'operational',
            excludeTestFixtures: true
        });

        // 2. Run Provisional Mode for eligible existing zones (Draft / Unverified / forecast / hazard-risk)
        const provisionalBatch = await impactService.analyzeAllEligibleHazardZones(mongoDb, {
            assessmentMode: 'provisional',
            excludeTestFixtures: true
        });

        const afterCounts = {
            geo_hazard_zones: await hzCol.countDocuments(),
            geo_facilities: await facCol.countDocuments(),
            test_fixtures_in_hazard_zones: await hzCol.countDocuments({ isTestFixture: true })
        };

        const operationalReasonBreakdown = {};
        for (const s of operationalBatch.skippedZones) {
            for (const r of s.reasons) {
                operationalReasonBreakdown[r] = (operationalReasonBreakdown[r] || 0) + 1;
            }
        }

        const report = {
            database: dbName,
            readOnlyVerified: JSON.stringify(beforeCounts) === JSON.stringify(afterCounts),
            beforeCounts,
            afterCounts,
            indexesIntact: {
                geo_hazard_zones: (await hzCol.indexes()).map(i => i.name),
                geo_facilities: (await facCol.indexes()).map(i => i.name)
            },
            operationalAssessment: {
                eligibleZonesCount: operationalBatch.summary.zonesAnalyzed,
                skippedZonesCount: operationalBatch.summary.zonesSkipped,
                unavailableReason: operationalBatch.summary.zonesAnalyzed === 0
                    ? 'Operational assessments are unavailable because 0 hazard zones satisfy all three required criteria (status === "Active", verificationStatus === "Verified", geometryClassification === "observed_extent").'
                    : null,
                ineligibilityBreakdown: operationalReasonBreakdown
            },
            provisionalAssessment: {
                summary: provisionalBatch.summary,
                skippedZones: provisionalBatch.skippedZones,
                failedZones: provisionalBatch.failedZones,
                perZoneSummaries: provisionalBatch.zoneReports.map(r => ({
                    assessmentId: r.assessmentId,
                    assessmentMode: r.assessmentMode,
                    exposureClassification: r.exposureClassification,
                    zoneId: r.hazardZone.zoneId,
                    name: r.hazardZone.name,
                    hazardType: r.hazardZone.hazardType,
                    severity: r.hazardZone.severity,
                    status: r.hazardZone.status,
                    verificationStatus: r.hazardZone.verificationStatus,
                    geometryClassification: r.hazardZone.geometryClassification,
                    provenance: {
                        provider: r.hazardZone.source.provider,
                        externalId: r.hazardZone.source.externalId,
                        retrievedAt: r.hazardZone.source.retrievedAt,
                        attribution: r.hazardZone.source.attribution
                    },
                    exposureSummary: r.exposureSummary,
                    exposedFacilities: r.exposedFacilities.map(f => ({
                        facilityName: f.facilityName,
                        facilityType: f.facilityType,
                        sourceRef: `${f.sourceTable}#${f.sourceId}`,
                        classificationBucket: f.classificationBucket,
                        exposureClassification: f.exposureClassification,
                        distanceFromReferenceMeters: f.distanceFromReferenceMeters
                    })),
                    nearbyAlternativesSummary: {
                        status: r.nearbyAlternatives.status,
                        searchRadiiMeters: r.nearbyAlternatives.searchRadiiMeters,
                        matchedWithinMeters: r.nearbyAlternatives.matchedWithinMeters,
                        verifiedOperationalCount: r.nearbyAlternatives.verifiedOperational.length,
                        verifiedExternalCount: r.nearbyAlternatives.verifiedExternal.length,
                        unverifiedExternalCount: r.nearbyAlternatives.unverifiedExternal.length,
                        topVerifiedOperational: r.nearbyAlternatives.verifiedOperational.slice(0, 3).map(a => ({
                            facilityName: a.facilityName,
                            facilityType: a.facilityType,
                            sourceRef: `${a.sourceTable}#${a.sourceId}`,
                            distanceMeters: a.distanceMeters
                        }))
                    },
                    limitations: r.limitations
                }))
            }
        };

        console.log('=== RELIEFX GEOSPATIAL DISASTER IMPACT ANALYSIS REPORT ===');
        console.log(JSON.stringify(report, null, 2));
    } catch (err) {
        const safeMsg = String(err.message || 'Unknown error').replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, '[REDACTED_URI]');
        console.error(`IMPACT_ANALYSIS_ERROR: ${safeMsg}`);
        process.exitCode = 1;
    } finally {
        await closeMongo();
    }
}

main();
