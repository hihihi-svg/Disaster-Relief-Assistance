/**
 * =============================================================================
 * RELIEFX — STATEWIDE KARNATAKA OPENSTREETMAP (OVERPASS API) FACILITY ACQUISITION
 *
 * Acquires genuine OpenStreetMap hospitals, clinics, and community halls/shelters
 * across ALL Karnataka regions (North, South, Coastal, Malnad & Central) with:
 *   - Real `osm_id` (node/way/relation) and ODbL attribution
 *   - Honest capacity (`capacity = 0, current_occupancy = 0` — NEVER invents bed counts)
 *   - Full relational persistence via `facilityDiscoveryService` (`external_facilities`
 *     + promoted operational `hospitals` & `shelters` with deduplication on `osm_id`)
 *   - Synchronization to MongoDB Atlas `geo_facilities` (2dsphere) & local offline cache
 * =============================================================================
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../db');
const { getMongoDb, closeMongo } = require('../mongo');
const facilityService = require('../services/facilityDiscoveryService');
const geoSyncService = require('../services/geoFacilitySyncService');
const offlineGeoService = require('../services/agent/offlineGeospatialService');

const KARNATAKA_HUBS = [
    // North Karnataka
    { name: 'Belagavi', district: 'Belagavi', region: 'North Karnataka', lat: 15.8497, lon: 74.4977, radius: 18000 },
    { name: 'Hubballi-Dharwad', district: 'Dharwad', region: 'North Karnataka', lat: 15.3647, lon: 75.1240, radius: 18000 },
    { name: 'Kalaburagi', district: 'Kalaburagi', region: 'North Karnataka', lat: 17.3297, lon: 76.8343, radius: 18000 },
    { name: 'Vijayapura', district: 'Vijayapura', region: 'North Karnataka', lat: 16.8302, lon: 75.7100, radius: 18000 },
    { name: 'Bagalkote', district: 'Bagalkote', region: 'North Karnataka', lat: 16.1691, lon: 75.6615, radius: 20000 },
    { name: 'Ballari', district: 'Ballari', region: 'North Karnataka', lat: 15.1394, lon: 76.9214, radius: 18000 },
    { name: 'Hosapete', district: 'Vijayanagara', region: 'North Karnataka', lat: 15.2689, lon: 76.3909, radius: 18000 },
    { name: 'Raichur', district: 'Raichur', region: 'North Karnataka', lat: 16.2120, lon: 77.3439, radius: 18000 },
    { name: 'Bidar', district: 'Bidar', region: 'North Karnataka', lat: 17.9104, lon: 77.5199, radius: 18000 },
    { name: 'Gadag', district: 'Gadag', region: 'North Karnataka', lat: 15.4315, lon: 75.6355, radius: 18000 },
    { name: 'Haveri', district: 'Haveri', region: 'North Karnataka', lat: 14.7951, lon: 75.3991, radius: 20000 },
    { name: 'Koppal', district: 'Koppal', region: 'North Karnataka', lat: 15.3505, lon: 76.1553, radius: 20000 },
    { name: 'Karwar', district: 'Uttara Kannada', region: 'North Karnataka', lat: 14.8136, lon: 74.1297, radius: 20000 },
    { name: 'Sirsi', district: 'Uttara Kannada', region: 'North Karnataka', lat: 14.6195, lon: 74.8354, radius: 20000 },
    // South, Malnad & Coastal Karnataka
    { name: 'Madikeri', district: 'Kodagu', region: 'Malnad', lat: 12.4244, lon: 75.7382, radius: 22000 },
    { name: 'Mysuru', district: 'Mysuru', region: 'South Karnataka', lat: 12.2958, lon: 76.6394, radius: 15000 },
    { name: 'Hassan', district: 'Hassan', region: 'South Karnataka', lat: 13.0068, lon: 76.1004, radius: 18000 },
    { name: 'Mangaluru', district: 'Dakshina Kannada', region: 'Coastal Karnataka', lat: 12.9141, lon: 74.8560, radius: 15000 },
    { name: 'Udupi', district: 'Udupi', region: 'Coastal Karnataka', lat: 13.3409, lon: 74.7421, radius: 18000 },
    { name: 'Shivamogga', district: 'Shivamogga', region: 'Malnad', lat: 13.9299, lon: 75.5681, radius: 18000 },
    { name: 'Chikkamagaluru', district: 'Chikkamagaluru', region: 'Malnad', lat: 13.3161, lon: 75.7720, radius: 18000 },
    { name: 'Bengaluru', district: 'Bengaluru Urban', region: 'South Karnataka', lat: 12.9716, lon: 77.5946, radius: 12000 },
    { name: 'Kolar', district: 'Kolar', region: 'South Karnataka', lat: 13.1362, lon: 78.1291, radius: 18000 },
    { name: 'Tumakuru', district: 'Tumakuru', region: 'South Karnataka', lat: 13.3379, lon: 77.1173, radius: 18000 }
];

const OVERPASS_ENDPOINTS = facilityService.getConfiguredOverpassEndpoints();

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function queryOverpassHub(hub) {
    const ql = `[out:json][timeout:22];(
      nwr["amenity"="hospital"](around:${hub.radius},${hub.lat},${hub.lon});
      nwr["amenity"="clinic"](around:${hub.radius},${hub.lat},${hub.lon});
      nwr["amenity"="community_centre"](around:${hub.radius},${hub.lat},${hub.lon});
      nwr["amenity"="shelter"](around:${hub.radius},${hub.lat},${hub.lon});
      nwr["amenity"="townhall"](around:${hub.radius},${hub.lat},${hub.lon});
      nwr["social_facility"="shelter"](around:${hub.radius},${hub.lat},${hub.lon});
    );out center 70;`;

    for (const ep of OVERPASS_ENDPOINTS) {
        try {
            const res = await fetch(ep, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json',
                    'User-Agent': 'ReliefX-Disaster-Relief-Assistance/1.0 (Karnataka OSM Facility Acquisition)'
                },
                body: 'data=' + encodeURIComponent(ql),
                signal: AbortSignal.timeout(20000)
            });
            if (!res.ok) continue;
            const json = await res.json();
            if (Array.isArray(json.elements)) {
                return { ok: true, endpoint: ep, elements: json.elements };
            }
        } catch (_) {}
    }
    return { ok: false, endpoint: null, elements: [] };
}

function extractPoint(el) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    const chk = geoSyncService.validateCoordinates(lat, lon);
    return chk.valid ? { lat: chk.latitude, lon: chk.longitude } : null;
}

function pickBestHubFacilities(hub, elements, maxHospitals = 4, maxShelters = 3) {
    const hospitals = [];
    const shelters = [];
    const seenNames = new Set();

    for (const el of elements) {
        const tags = el.tags || {};
        const name = String(tags.name || tags['name:en'] || '').trim();
        if (!name || name.length < 3 || name.length > 96) continue;
        const pt = extractPoint(el);
        if (!pt) continue;

        const nameKey = name.toLowerCase();
        if (seenNames.has(nameKey)) continue;

        const amenity = String(tags.amenity || '').toLowerCase();
        const soc = String(tags.social_facility || '').toLowerCase();
        const osmId = `${el.type}/${el.id}`;
        const rawNumericId = String(el.id);
        const rawPhone = String(tags.phone || tags['contact:phone'] || '').trim().slice(0, 20);
        const addrParts = [tags['addr:street'], tags['addr:suburb'], tags['addr:city'] || hub.name, hub.district, 'Karnataka'].filter(Boolean);
        const address = Array.from(new Set(addrParts)).join(', ').slice(0, 145);

        if (amenity === 'hospital' || amenity === 'clinic') {
            seenNames.add(nameKey);
            hospitals.push({
                id: rawNumericId,
                osm_id: osmId,
                osm_type: el.type,
                facility_name: name,
                facility_type: amenity === 'hospital' ? 'hospital' : 'clinic',
                latitude: pt.lat,
                longitude: pt.lon,
                address,
                locality: `${hub.name}, ${hub.district}`,
                phone: rawPhone || 'OSM Unlisted',
                isHospitalPriority: amenity === 'hospital' ? 1 : 0,
                tags
            });
        } else if (amenity === 'community_centre' || amenity === 'shelter' || amenity === 'townhall' || soc === 'shelter') {
            seenNames.add(nameKey);
            shelters.push({
                id: rawNumericId,
                osm_id: osmId,
                osm_type: el.type,
                facility_name: name,
                facility_type: 'shelter',
                latitude: pt.lat,
                longitude: pt.lon,
                address,
                locality: `${hub.name}, ${hub.district}`,
                phone: rawPhone || 'OSM Unlisted',
                isHospitalPriority: amenity === 'shelter' || soc === 'shelter' ? 1 : 0,
                tags
            });
        }
    }

    // Prefer true hospitals over clinics, and true shelters/community halls cleanly
    hospitals.sort((a, b) => b.isHospitalPriority - a.isHospitalPriority);
    shelters.sort((a, b) => b.isHospitalPriority - a.isHospitalPriority);

    return {
        hospitals: hospitals.slice(0, maxHospitals),
        shelters: shelters.slice(0, maxShelters)
    };
}

async function run() {
    const report = {
        hubsQueried: 0,
        hubsSucceeded: 0,
        hospitalsPromoted: 0,
        sheltersPromoted: 0,
        duplicatesSkipped: 0,
        byDistrict: {},
        failedHubs: []
    };

    const [adminRows] = await db.query("SELECT user_id FROM users WHERE role = 'Admin' ORDER BY user_id ASC LIMIT 1");
    const adminUserId = adminRows[0]?.user_id || 1;

    // Pre-fetch existing osm_ids in hospitals & shelters to avoid any duplicate promotions
    const [exHosp] = await db.query('SELECT osm_id FROM hospitals WHERE osm_id IS NOT NULL');
    const [exShel] = await db.query('SELECT osm_id FROM shelters WHERE osm_id IS NOT NULL');
    const existingHospOsm = new Set(exHosp.map(r => r.osm_id));
    const existingShelOsm = new Set(exShel.map(r => r.osm_id));

    const onlyArg = process.argv.find(a => a.startsWith('--only='));
    const onlySet = onlyArg ? new Set(onlyArg.slice(7).split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) : null;
    const targetHubs = onlySet ? KARNATAKA_HUBS.filter(h => onlySet.has(h.name.toLowerCase())) : KARNATAKA_HUBS;

    for (const hub of targetHubs) {
        report.hubsQueried++;
        const q = await queryOverpassHub(hub);
        if (!q.ok) {
            report.failedHubs.push(hub.name);
            await sleep(700);
            continue;
        }
        report.hubsSucceeded++;
        const picked = pickBestHubFacilities(hub, q.elements, 4, 3);
        const allPicked = [...picked.hospitals, ...picked.shelters];

        if (!report.byDistrict[hub.district]) {
            report.byDistrict[hub.district] = { region: hub.region, hospitals: 0, shelters: 0 };
        }

        if (allPicked.length > 0) {
            await facilityService.importManualFacilities(db, {
                format: 'json',
                content: allPicked,
                source_name: 'OpenStreetMap (Overpass API)',
                source_license: 'ODbL — © OpenStreetMap contributors',
                triggeredBy: adminUserId
            });

            for (const item of allPicked) {
                const target = item.facility_type === 'shelter' ? 'shelter' : 'hospital';
                if (target === 'hospital' && existingHospOsm.has(item.osm_id)) {
                    report.duplicatesSkipped++;
                    continue;
                }
                if (target === 'shelter' && existingShelOsm.has(item.osm_id)) {
                    report.duplicatesSkipped++;
                    continue;
                }

                const [extRows] = await db.query(
                    'SELECT ext_facility_id, promoted_hospital_id, promoted_shelter_id FROM external_facilities WHERE osm_id = ? LIMIT 1',
                    [item.osm_id]
                );
                if (!extRows[0]) continue;
                if (extRows[0].promoted_hospital_id || extRows[0].promoted_shelter_id) {
                    report.duplicatesSkipped++;
                    continue;
                }

                // Promote with capacity = 0, current_occupancy = 0 (NEVER inventing live bed counts!)
                await facilityService.verifyAndPromoteFacility(db, extRows[0].ext_facility_id, {
                    verification_status: 'Verified',
                    promote_to: target,
                    capacity: 0,
                    current_occupancy: 0,
                    phone: item.phone,
                    contact_person: 'OpenStreetMap Source'
                }, adminUserId);

                if (target === 'hospital') {
                    existingHospOsm.add(item.osm_id);
                    report.hospitalsPromoted++;
                    report.byDistrict[hub.district].hospitals++;
                } else {
                    existingShelOsm.add(item.osm_id);
                    report.sheltersPromoted++;
                    report.byDistrict[hub.district].shelters++;
                }
            }
        }

        // Polite pause between Overpass API requests to avoid 429 rate-limiting
        await sleep(1600);
    }

    // Sync everything to MongoDB Atlas `geo_facilities` & MySQL local offline geospatial cache
    let mongoSync = null;
    let offlineSync = null;
    try {
        const mdb = await getMongoDb();
        mongoSync = await geoSyncService.syncFacilitiesToMongo(db, mdb);
        offlineSync = await offlineGeoService.syncAtlasToLocalCache(db, mdb);
    } catch (err) {
        mongoSync = { error: err.message };
    }

    console.log(JSON.stringify({
        report,
        mongoSync: mongoSync ? {
            synchronizedCount: mongoSync.synchronizedCount,
            summaryByTable: mongoSync.summaryByTable
        } : null,
        offlineSync
    }, null, 2));

    await closeMongo().catch(() => {});
    await db.end();
}

run().catch(err => {
    console.error('Karnataka OSM acquisition failed:', err);
    process.exit(1);
});
