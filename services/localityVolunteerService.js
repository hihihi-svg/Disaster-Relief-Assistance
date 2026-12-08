/**
 * =============================================================================
 * RELIEFX — LOCALITY-AWARE VOLUNTEER MANAGEMENT & RESOURCE MATCHING SERVICE
 *
 * Reuses existing relational tables (`users`, `volunteers`, `skills`,
 * `volunteer_skills`, `volunteer_request_assignment`, `operation_volunteers`,
 * `organizations`, `operation_audit_logs`) with MySQL as the sole operational
 * source of truth, and RFC 7946 GeoJSON Point compatibility + optional MongoDB
 * Atlas 2dsphere mirroring (`geo_volunteers`).
 *
 * Matching Priority:
 *   Tier 1: Same locality / village
 *   Tier 2: Same taluk
 *   Tier 3: Same district
 *   Tier 4: Nearby districts within configurable geographic radius (default 120 km)
 *   Tier 5: Wider regional availability
 *
 * Strict Eligibility Safeguards:
 *   - Never selects Inactive, Unavailable (`is_available = 0`), Suspended,
 *     Currently on mission, or over-assigned (`active >= max_concurrent_assignments`)
 *     volunteers.
 *   - Never assumes a volunteer is available merely because a profile exists.
 *   - Clearly separates DEMO / SIMULATED records from real registered profiles.
 *   - Never auto-dispatches volunteers without administrator approval.
 * =============================================================================
 */

const bcrypt = require('bcrypt');
const geoSyncService = require('./geoFacilitySyncService');
const impactService = require('./disasterImpactAnalysisService');

const VALID_AVAILABILITY = ['Full-time', 'Part-time', 'Weekends only', 'On-call'];
const VALID_STATUS = ['Active', 'Inactive', 'Currently on mission'];
const VALID_VERIFICATION = ['Unverified', 'Verified', 'Suspended'];
const VALID_CERT_STATUS = ['None', 'Pending', 'Verified', 'Expired'];
const VALID_LOCATION_ACCURACY = [
    'approximate_locality',
    'taluk_centroid',
    'district_centroid',
    'admin_verified_point',
    'unverified_text'
];

/**
 * Known Karnataka locality/taluk/district reference metadata (approximate
 * locality-level centroids — NEVER represented as exact home addresses).
 */
const KARNATAKA_LOCALITY_CATALOG = Object.freeze([
    // Kodagu District
    { locality: 'Madikeri', taluk: 'Madikeri', district: 'Kodagu', state: 'Karnataka', pinCode: '571201', lat: 12.4244, lon: 75.7382 },
    { locality: 'Bhagamandala', taluk: 'Madikeri', district: 'Kodagu', state: 'Karnataka', pinCode: '571247', lat: 12.3886, lon: 75.5338 },
    { locality: 'Napoklu', taluk: 'Madikeri', district: 'Kodagu', state: 'Karnataka', pinCode: '571214', lat: 12.3137, lon: 75.6914 },
    { locality: 'Murnad', taluk: 'Madikeri', district: 'Kodagu', state: 'Karnataka', pinCode: '571252', lat: 12.3490, lon: 75.7568 },
    { locality: 'Virajpet', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571218', lat: 12.1955, lon: 75.8040 },
    { locality: 'Gonikoppal', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571213', lat: 12.1856, lon: 75.9296 },
    { locality: 'Ponnampet', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571216', lat: 12.1476, lon: 75.9390 },
    { locality: 'Pollibetta', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571215', lat: 12.2442, lon: 75.9154 },
    { locality: 'Siddapura', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571253', lat: 12.2869, lon: 75.8624 },
    { locality: 'Somwarpet', taluk: 'Somwarpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571236', lat: 12.5966, lon: 75.8495 },
    { locality: 'Kushalnagar', taluk: 'Somwarpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571234', lat: 12.4596, lon: 75.9598 },
    { locality: 'Suntikoppa', taluk: 'Somwarpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571237', lat: 12.4567, lon: 75.8339 },
    { locality: 'Shanivarasanthe', taluk: 'Somwarpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571235', lat: 12.7243, lon: 75.9082 },
    // Mysuru District
    { locality: 'Mysuru City', taluk: 'Mysuru', district: 'Mysuru', state: 'Karnataka', pinCode: '570001', lat: 12.2958, lon: 76.6394 },
    { locality: 'Hunsur', taluk: 'Hunsur', district: 'Mysuru', state: 'Karnataka', pinCode: '571105', lat: 12.3067, lon: 76.2877 },
    { locality: 'Periyapatna', taluk: 'Periyapatna', district: 'Mysuru', state: 'Karnataka', pinCode: '571107', lat: 12.3372, lon: 76.0987 },
    { locality: 'Nanjangud', taluk: 'Nanjangud', district: 'Mysuru', state: 'Karnataka', pinCode: '571301', lat: 12.1197, lon: 76.6821 },
    { locality: 'K.R. Nagar', taluk: 'Krishnarajanagara', district: 'Mysuru', state: 'Karnataka', pinCode: '571602', lat: 12.4393, lon: 76.3827 },
    // Hassan District
    { locality: 'Hassan City', taluk: 'Hassan', district: 'Hassan', state: 'Karnataka', pinCode: '573201', lat: 13.0068, lon: 76.1004 },
    { locality: 'Sakleshpur', taluk: 'Sakleshpur', district: 'Hassan', state: 'Karnataka', pinCode: '573134', lat: 12.9442, lon: 75.7866 },
    { locality: 'Arkalgud', taluk: 'Arkalgud', district: 'Hassan', state: 'Karnataka', pinCode: '573102', lat: 12.7623, lon: 76.0581 },
    { locality: 'Belur', taluk: 'Belur', district: 'Hassan', state: 'Karnataka', pinCode: '573115', lat: 13.1623, lon: 75.8648 },
    { locality: 'Channarayapatna', taluk: 'Channarayapatna', district: 'Hassan', state: 'Karnataka', pinCode: '573116', lat: 12.9056, lon: 76.3901 },
    // Dakshina Kannada (Mangaluru)
    { locality: 'Mangaluru', taluk: 'Mangaluru', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '575001', lat: 12.9141, lon: 74.8560 },
    { locality: 'Sullia', taluk: 'Sullia', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '574239', lat: 12.5621, lon: 75.3887 },
    { locality: 'Puttur', taluk: 'Puttur', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '574201', lat: 12.7685, lon: 75.2071 },
    { locality: 'Bantwal', taluk: 'Bantwal', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '574211', lat: 12.8906, lon: 75.0347 },
    { locality: 'Belthangady', taluk: 'Belthangady', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '574214', lat: 12.9881, lon: 75.2747 },
    // Bengaluru Urban
    { locality: 'Koramangala', taluk: 'Bengaluru South', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560034', lat: 12.9352, lon: 77.6245 },
    { locality: 'Jayanagar', taluk: 'Bengaluru South', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560041', lat: 12.9299, lon: 77.5824 },
    { locality: 'Whitefield', taluk: 'Bengaluru East', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560066', lat: 12.9698, lon: 77.7500 },
    { locality: 'Malleshwaram', taluk: 'Bengaluru North', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560003', lat: 13.0068, lon: 77.5693 },
    { locality: 'Yelahanka', taluk: 'Yelahanka', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560064', lat: 13.1007, lon: 77.5963 },
    // Other Karnataka Districts
    { locality: 'Chikkamagaluru Town', taluk: 'Chikkamagaluru', district: 'Chikkamagaluru', state: 'Karnataka', pinCode: '577101', lat: 13.3161, lon: 75.7720 },
    { locality: 'Mudigere', taluk: 'Mudigere', district: 'Chikkamagaluru', state: 'Karnataka', pinCode: '577132', lat: 13.1337, lon: 75.6391 },
    { locality: 'Mandya Town', taluk: 'Mandya', district: 'Mandya', state: 'Karnataka', pinCode: '571401', lat: 12.5218, lon: 76.8951 },
    { locality: 'Srirangapatna', taluk: 'Srirangapatna', district: 'Mandya', state: 'Karnataka', pinCode: '571438', lat: 12.4237, lon: 76.6829 },
    { locality: 'Udupi Town', taluk: 'Udupi', district: 'Udupi', state: 'Karnataka', pinCode: '576101', lat: 13.3409, lon: 74.7421 },
    { locality: 'Karkala', taluk: 'Karkala', district: 'Udupi', state: 'Karnataka', pinCode: '574104', lat: 13.2151, lon: 74.9962 },
    { locality: 'Shivamogga City', taluk: 'Shivamogga', district: 'Shivamogga', state: 'Karnataka', pinCode: '577201', lat: 13.9299, lon: 75.5681 },
    { locality: 'Tumakuru City', taluk: 'Tumakuru', district: 'Tumakuru', state: 'Karnataka', pinCode: '572101', lat: 13.3379, lon: 77.1173 },
    { locality: 'Chamarajanagar Town', taluk: 'Chamarajanagar', district: 'Chamarajanagar', state: 'Karnataka', pinCode: '571313', lat: 11.9261, lon: 76.9437 },
    // North Karnataka — Belagavi District
    { locality: 'Belagavi City', taluk: 'Belagavi', district: 'Belagavi', state: 'Karnataka', pinCode: '590001', lat: 15.8497, lon: 74.4977 },
    { locality: 'Gokak', taluk: 'Gokak', district: 'Belagavi', state: 'Karnataka', pinCode: '591307', lat: 16.1691, lon: 74.8239 },
    { locality: 'Chikkodi', taluk: 'Chikkodi', district: 'Belagavi', state: 'Karnataka', pinCode: '591201', lat: 16.4294, lon: 74.5835 },
    { locality: 'Athani', taluk: 'Athani', district: 'Belagavi', state: 'Karnataka', pinCode: '591304', lat: 16.7261, lon: 75.0641 },
    { locality: 'Khanapur', taluk: 'Khanapur', district: 'Belagavi', state: 'Karnataka', pinCode: '591302', lat: 15.6356, lon: 74.5082 },
    // North Karnataka — Dharwad District (Hubballi-Dharwad)
    { locality: 'Hubballi', taluk: 'Hubballi', district: 'Dharwad', state: 'Karnataka', pinCode: '580020', lat: 15.3647, lon: 75.1240 },
    { locality: 'Dharwad City', taluk: 'Dharwad', district: 'Dharwad', state: 'Karnataka', pinCode: '580001', lat: 15.4589, lon: 75.0078 },
    { locality: 'Navalgund', taluk: 'Navalgund', district: 'Dharwad', state: 'Karnataka', pinCode: '582208', lat: 15.5586, lon: 75.3596 },
    // North Karnataka — Kalaburagi (Gulbarga) District
    { locality: 'Kalaburagi City', taluk: 'Kalaburagi', district: 'Kalaburagi', state: 'Karnataka', pinCode: '585101', lat: 17.3297, lon: 76.8343 },
    { locality: 'Sedam', taluk: 'Sedam', district: 'Kalaburagi', state: 'Karnataka', pinCode: '585222', lat: 17.1782, lon: 77.2869 },
    { locality: 'Chittapur', taluk: 'Chittapur', district: 'Kalaburagi', state: 'Karnataka', pinCode: '585211', lat: 17.1167, lon: 77.0819 },
    // North Karnataka — Vijayapura (Bijapur) District
    { locality: 'Vijayapura City', taluk: 'Vijayapura', district: 'Vijayapura', state: 'Karnataka', pinCode: '586101', lat: 16.8302, lon: 75.7100 },
    { locality: 'Indi', taluk: 'Indi', district: 'Vijayapura', state: 'Karnataka', pinCode: '586209', lat: 17.1755, lon: 75.9616 },
    { locality: 'Basavana Bagewadi', taluk: 'Basavana Bagewadi', district: 'Vijayapura', state: 'Karnataka', pinCode: '586203', lat: 16.5761, lon: 75.9708 },
    // North Karnataka — Bagalkote District
    { locality: 'Bagalkote Town', taluk: 'Bagalkote', district: 'Bagalkote', state: 'Karnataka', pinCode: '587101', lat: 16.1691, lon: 75.6615 },
    { locality: 'Jamkhandi', taluk: 'Jamkhandi', district: 'Bagalkote', state: 'Karnataka', pinCode: '587301', lat: 16.5048, lon: 75.2914 },
    { locality: 'Badami', taluk: 'Badami', district: 'Bagalkote', state: 'Karnataka', pinCode: '587201', lat: 15.9189, lon: 75.6767 },
    // North Karnataka — Ballari & Vijayanagara
    { locality: 'Ballari City', taluk: 'Ballari', district: 'Ballari', state: 'Karnataka', pinCode: '583101', lat: 15.1394, lon: 76.9214 },
    { locality: 'Siruguppa', taluk: 'Siruguppa', district: 'Ballari', state: 'Karnataka', pinCode: '583121', lat: 15.6352, lon: 76.8920 },
    { locality: 'Hosapete', taluk: 'Hosapete', district: 'Vijayanagara', state: 'Karnataka', pinCode: '583201', lat: 15.2689, lon: 76.3909 },
    // North Karnataka — Raichur, Bidar, Yadgir
    { locality: 'Raichur City', taluk: 'Raichur', district: 'Raichur', state: 'Karnataka', pinCode: '584101', lat: 16.2120, lon: 77.3439 },
    { locality: 'Sindhanur', taluk: 'Sindhanur', district: 'Raichur', state: 'Karnataka', pinCode: '584128', lat: 15.7689, lon: 76.7549 },
    { locality: 'Bidar City', taluk: 'Bidar', district: 'Bidar', state: 'Karnataka', pinCode: '585401', lat: 17.9104, lon: 77.5199 },
    { locality: 'Basavakalyan', taluk: 'Basavakalyan', district: 'Bidar', state: 'Karnataka', pinCode: '585327', lat: 17.8742, lon: 76.9499 },
    { locality: 'Yadgir Town', taluk: 'Yadgir', district: 'Yadgir', state: 'Karnataka', pinCode: '585201', lat: 16.7700, lon: 77.1376 },
    // North Karnataka — Gadag, Haveri, Koppal, Uttara Kannada
    { locality: 'Gadag-Betageri', taluk: 'Gadag', district: 'Gadag', state: 'Karnataka', pinCode: '582101', lat: 15.4315, lon: 75.6355 },
    { locality: 'Haveri Town', taluk: 'Haveri', district: 'Haveri', state: 'Karnataka', pinCode: '581110', lat: 14.7951, lon: 75.3991 },
    { locality: 'Ranebennur', taluk: 'Ranebennur', district: 'Haveri', state: 'Karnataka', pinCode: '581115', lat: 14.6203, lon: 75.6223 },
    { locality: 'Koppal Town', taluk: 'Koppal', district: 'Koppal', state: 'Karnataka', pinCode: '583231', lat: 15.3505, lon: 76.1553 },
    { locality: 'Gangavathi', taluk: 'Gangavathi', district: 'Koppal', state: 'Karnataka', pinCode: '583227', lat: 15.4319, lon: 76.5281 },
    { locality: 'Karwar', taluk: 'Karwar', district: 'Uttara Kannada', state: 'Karnataka', pinCode: '581301', lat: 14.8136, lon: 74.1297 },
    { locality: 'Sirsi', taluk: 'Sirsi', district: 'Uttara Kannada', state: 'Karnataka', pinCode: '581401', lat: 14.6195, lon: 74.8354 }
]);

const DISTRICT_ADJACENCY = Object.freeze({
    kodagu: ['mysuru', 'hassan', 'dakshina kannada'],
    mysuru: ['kodagu', 'mandya', 'hassan', 'chamarajanagar'],
    hassan: ['kodagu', 'mysuru', 'chikkamagaluru', 'mandya', 'dakshina kannada', 'tumakuru'],
    'dakshina kannada': ['kodagu', 'hassan', 'udupi', 'chikkamagaluru'],
    'bengaluru urban': ['tumakuru', 'mandya'],
    chikkamagaluru: ['hassan', 'dakshina kannada', 'udupi', 'shivamogga'],
    mandya: ['mysuru', 'hassan', 'tumakuru', 'bengaluru urban', 'chamarajanagar'],
    udupi: ['dakshina kannada', 'chikkamagaluru', 'shivamogga', 'uttara kannada'],
    shivamogga: ['chikkamagaluru', 'udupi', 'uttara kannada', 'haveri'],
    tumakuru: ['hassan', 'mandya', 'bengaluru urban'],
    chamarajanagar: ['mysuru', 'mandya'],
    belagavi: ['dharwad', 'bagalkote', 'vijayapura', 'uttara kannada', 'gadag'],
    dharwad: ['belagavi', 'gadag', 'haveri', 'uttara kannada', 'bagalkote'],
    kalaburagi: ['bidar', 'yadgir', 'vijayapura'],
    vijayapura: ['bagalkote', 'belagavi', 'kalaburagi', 'yadgir', 'raichur'],
    bagalkote: ['belagavi', 'vijayapura', 'gadag', 'koppal', 'raichur', 'dharwad'],
    ballari: ['vijayanagara', 'koppal', 'raichur'],
    vijayanagara: ['ballari', 'koppal', 'gadag', 'haveri'],
    raichur: ['yadgir', 'kalaburagi', 'koppal', 'ballari', 'bagalkote', 'vijayapura'],
    bidar: ['kalaburagi'],
    yadgir: ['kalaburagi', 'raichur', 'vijayapura'],
    gadag: ['dharwad', 'bagalkote', 'koppal', 'haveri', 'vijayanagara', 'belagavi'],
    haveri: ['dharwad', 'gadag', 'uttara kannada', 'shivamogga', 'vijayanagara'],
    koppal: ['gadag', 'bagalkote', 'raichur', 'ballari', 'vijayanagara'],
    'uttara kannada': ['belagavi', 'dharwad', 'haveri', 'shivamogga', 'udupi']
});

function normText(s) {
    return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function cleanStr(val, maxLen = 120) {
    if (val === null || val === undefined) return null;
    const s = String(val).trim();
    return s ? s.slice(0, maxLen) : null;
}

/**
 * Extracts known locality / taluk / district hints from explicit fields or
 * free-text location descriptions (e.g., "Madikeri, Kodagu", "Virajpet, Coorg").
 */
function resolveLocationContext({ locality = null, taluk = null, district = null, state = null, locationText = null, latitude = null, longitude = null } = {}) {
    let resLocality = cleanStr(locality, 120);
    let resTaluk = cleanStr(taluk, 100);
    let resDistrict = cleanStr(district, 100);
    let resState = cleanStr(state, 80);

    const combinedText = `${locality || ''} ${taluk || ''} ${district || ''} ${locationText || ''}`.toLowerCase();

    // Common alias: Coorg -> Kodagu; Mangalore -> Mangaluru; Mysore -> Mysuru; Bangalore -> Bengaluru Urban; Belgaum -> Belagavi; Hubli -> Hubballi; Gulbarga -> Kalaburagi; Bijapur -> Vijayapura; Bellary -> Ballari
    const normalizedText = combinedText
        .replace(/\bcoorg\b/g, 'kodagu')
        .replace(/\bmangalore\b/g, 'mangaluru')
        .replace(/\bmysore\b/g, 'mysuru')
        .replace(/\bbangalore\b/g, 'bengaluru urban')
        .replace(/\bbelgaum\b/g, 'belagavi')
        .replace(/\bhubli\b/g, 'hubballi')
        .replace(/\bgulbarga\b/g, 'kalaburagi')
        .replace(/\bbijapur\b/g, 'vijayapura')
        .replace(/\bbellary\b/g, 'ballari')
        .replace(/\bhospet\b/g, 'hosapete');

    if (resDistrict && normText(resDistrict) === 'coorg') resDistrict = 'Kodagu';
    if (resDistrict && normText(resDistrict) === 'mysore') resDistrict = 'Mysuru';
    if (resDistrict && normText(resDistrict) === 'mangalore') resDistrict = 'Dakshina Kannada';
    if (resDistrict && normText(resDistrict) === 'bangalore') resDistrict = 'Bengaluru Urban';

    // Match against known locality catalog when structured fields are incomplete
    for (const entry of KARNATAKA_LOCALITY_CATALOG) {
        if (normalizedText.includes(entry.locality.toLowerCase())) {
            if (!resLocality) resLocality = entry.locality;
            if (!resTaluk) resTaluk = entry.taluk;
            if (!resDistrict) resDistrict = entry.district;
            if (!resState) resState = entry.state;
            break;
        }
    }

    // Fallback: match taluk or district name directly
    if (!resDistrict) {
        for (const entry of KARNATAKA_LOCALITY_CATALOG) {
            if (normalizedText.includes(entry.district.toLowerCase())) {
                resDistrict = entry.district;
                if (!resState) resState = entry.state;
                break;
            }
            if (normalizedText.includes(entry.taluk.toLowerCase())) {
                if (!resTaluk) resTaluk = entry.taluk;
                resDistrict = entry.district;
                if (!resState) resState = entry.state;
                break;
            }
        }
    }

    // Validate supplied coordinates (never fabricate incident coordinates!)
    let validCoords = null;
    if (latitude !== null && latitude !== undefined && latitude !== '' && longitude !== null && longitude !== undefined && longitude !== '') {
        const chk = geoSyncService.validateCoordinates(latitude, longitude);
        if (chk.valid) {
            validCoords = { latitude: chk.latitude, longitude: chk.longitude };
        }
    }

    return {
        locality: resLocality,
        taluk: resTaluk,
        district: resDistrict,
        state: resState,
        locationText: cleanStr(locationText, 255),
        coordinates: validCoords
    };
}

/**
 * Formats a joined DB volunteer row into a consistent, GeoJSON-compatible DTO.
 */
function formatVolunteerRow(row) {
    const lat = row.current_latitude !== null && row.current_latitude !== undefined ? Number(row.current_latitude) : null;
    const lon = row.current_longitude !== null && row.current_longitude !== undefined ? Number(row.current_longitude) : null;
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0);
    const activeAssignments = Number(row.active_request_assignments || 0)
        + Number(row.active_operation_assignments || 0)
        + Number(row.active_plan_assignments || 0);
    const maxConc = Number(row.max_concurrent_assignments || 2);
    const isAvailable = Boolean(Number(row.is_available ?? 1));
    const isDemo = Boolean(Number(row.is_demo || 0));

    let eligibilityReason = 'Eligible';
    let isEligible = true;
    if (row.status === 'Inactive') {
        isEligible = false;
        eligibilityReason = 'Inactive profile';
    } else if (row.status === 'Currently on mission') {
        isEligible = false;
        eligibilityReason = 'Currently on active mission';
    } else if (!isAvailable) {
        isEligible = false;
        eligibilityReason = 'Marked unavailable';
    } else if (row.verification_status === 'Suspended') {
        isEligible = false;
        eligibilityReason = 'Suspended';
    } else if (activeAssignments >= maxConc) {
        isEligible = false;
        eligibilityReason = `Over-assigned (${activeAssignments}/${maxConc})`;
    }

    return {
        volunteerId: Number(row.volunteer_id),
        userId: Number(row.user_id),
        fullName: row.full_name,
        email: row.email,
        phone: row.phone || null,
        organizationId: row.organization_id ? Number(row.organization_id) : null,
        organization: row.organization_name || row.vol_org || 'Independent',
        skills: row.skills ? String(row.skills).split(',').map(s => s.trim()).filter(Boolean) : [],
        certifications: row.certifications || null,
        certificationStatus: row.certification_status || 'None',
        specialization: row.specialization || null,
        availability: row.availability,
        isAvailable,
        status: row.status,
        verificationStatus: row.verification_status,
        isDemo,
        demoLabel: isDemo ? (row.demo_label || 'DEMO / SIMULATED') : null,
        area: row.vol_area || null,
        locality: row.locality || null,
        taluk: row.taluk || null,
        district: row.district || null,
        state: row.state || 'Karnataka',
        country: row.country || 'India',
        pinCode: row.pin_code || null,
        coordinates: hasCoords ? { latitude: lat, longitude: lon } : null,
        geoJsonLocation: hasCoords ? geoSyncService.toGeoJsonPoint(lat, lon) : null,
        locationAccuracy: row.location_accuracy || 'approximate_locality',
        locationSource: row.location_source || 'admin_entry',
        emgName: row.emg_name || null,
        emgNumber: row.emg_number || null,
        activeAssignments,
        maxConcurrentAssignments: maxConc,
        totalAssignmentHistory: Number(row.assignment_history_count || 0),
        isEligible,
        eligibilityReason,
        registeredAt: row.registered_at
    };
}

async function fetchAllVolunteersDetailed(mysqlDb, filters = {}) {
    let sql = `
        SELECT v.*, u.fname AS full_name, u.email,
               COALESCE(o.organization_name, v.vol_org, 'Independent') AS organization_name,
               COALESCE(GROUP_CONCAT(DISTINCT s.skill_name ORDER BY s.skill_name SEPARATOR ', '), '') AS skills,
               (SELECT COUNT(*) FROM volunteer_request_assignment vra
                JOIN requests req ON vra.request_id = req.request_id
                WHERE vra.volunteer_id = v.volunteer_id AND req.status <> 'Completed') AS active_request_assignments,
               (SELECT COUNT(*) FROM operation_volunteers ov
                JOIN relief_operations ro ON ov.operation_id = ro.operation_id
                WHERE ov.volunteer_id = v.volunteer_id AND ro.status IN ('Active', 'Monitoring')) AS active_operation_assignments,
               (SELECT COUNT(*) FROM response_plan_actions rpa
                WHERE rpa.action_type = 'volunteer_assignment'
                  AND rpa.target_entity_id = v.volunteer_id
                  AND rpa.action_status IN ('Assigned', 'Acknowledged', 'En_Route', 'Arrived')) AS active_plan_assignments,
               (SELECT COUNT(*) FROM volunteer_request_assignment vra2
                WHERE vra2.volunteer_id = v.volunteer_id) AS assignment_history_count
        FROM volunteers v
        JOIN users u ON v.user_id = u.user_id
        LEFT JOIN organizations o ON v.organization_id = o.organization_id
        LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
        LEFT JOIN skills s ON vs.skill_id = s.skill_id
        WHERE 1=1
    `;
    const params = [];

    if (filters.district) {
        sql += ' AND LOWER(v.district) = LOWER(?)';
        params.push(String(filters.district).trim());
    }
    if (filters.taluk) {
        sql += ' AND LOWER(v.taluk) = LOWER(?)';
        params.push(String(filters.taluk).trim());
    }
    if (filters.locality) {
        sql += ' AND (LOWER(v.locality) LIKE LOWER(?) OR LOWER(v.vol_area) LIKE LOWER(?))';
        const like = `%${String(filters.locality).trim()}%`;
        params.push(like, like);
    }
    if (filters.status) {
        sql += ' AND v.status = ?';
        params.push(String(filters.status).trim());
    }
    if (filters.availability) {
        sql += ' AND v.availability = ?';
        params.push(String(filters.availability).trim());
    }
    if (filters.isAvailable !== undefined && filters.isAvailable !== null && filters.isAvailable !== '') {
        const wantAvail = String(filters.isAvailable) === 'true' || String(filters.isAvailable) === '1' ? 1 : 0;
        sql += ' AND v.is_available = ?';
        params.push(wantAvail);
    }
    if (filters.verificationStatus) {
        sql += ' AND v.verification_status = ?';
        params.push(String(filters.verificationStatus).trim());
    }
    if (filters.isDemo !== undefined && filters.isDemo !== null && filters.isDemo !== '') {
        const wantDemo = String(filters.isDemo) === 'true' || String(filters.isDemo) === '1' ? 1 : 0;
        sql += ' AND v.is_demo = ?';
        params.push(wantDemo);
    }
    if (filters.search) {
        const like = `%${String(filters.search).trim()}%`;
        sql += ` AND (u.fname LIKE ? OR u.email LIKE ? OR v.locality LIKE ? OR v.taluk LIKE ? OR v.district LIKE ? OR v.vol_area LIKE ? OR v.specialization LIKE ? OR v.certifications LIKE ? OR v.vol_org LIKE ?)`;
        params.push(like, like, like, like, like, like, like, like, like);
    }

    sql += `
        GROUP BY v.volunteer_id
        ORDER BY v.is_demo ASC, FIELD(v.verification_status, 'Verified', 'Unverified', 'Suspended'), v.district ASC, v.locality ASC, v.volunteer_id DESC
    `;

    const [rows] = await mysqlDb.query(sql, params);
    let list = rows.map(formatVolunteerRow);

    if (filters.skill) {
        const skNorm = normText(filters.skill);
        list = list.filter(v =>
            v.skills.some(s => normText(s).includes(skNorm)) ||
            normText(v.specialization).includes(skNorm) ||
            normText(v.certifications).includes(skNorm)
        );
    }

    return list;
}

/**
 * Dashboard KPI summary, district distribution, locality breakdown, and filtered list.
 */
async function getVolunteerManagementDashboard(mysqlDb, filters = {}) {
    const [allVolunteers, filteredVolunteers, [skillsRows], [orgRows]] = await Promise.all([
        fetchAllVolunteersDetailed(mysqlDb, {}),
        fetchAllVolunteersDetailed(mysqlDb, filters),
        mysqlDb.query('SELECT skill_id, skill_name FROM skills ORDER BY skill_name ASC'),
        mysqlDb.query('SELECT organization_id, organization_name FROM organizations ORDER BY organization_name ASC')
    ]);

    const summary = {
        totalRegistered: allVolunteers.length,
        availableCount: allVolunteers.filter(v => v.isEligible).length,
        unavailableCount: allVolunteers.filter(v => !v.isEligible).length,
        verifiedCount: allVolunteers.filter(v => v.verificationStatus === 'Verified').length,
        demoCount: allVolunteers.filter(v => v.isDemo).length,
        realRegisteredCount: allVolunteers.filter(v => !v.isDemo).length,
        onMissionCount: allVolunteers.filter(v => v.status === 'Currently on mission').length,
        inactiveCount: allVolunteers.filter(v => v.status === 'Inactive').length
    };

    const districtMap = new Map();
    const localityMap = new Map();
    for (const v of allVolunteers) {
        const dist = v.district || 'Unspecified';
        if (!districtMap.has(dist)) {
            districtMap.set(dist, { district: dist, total: 0, available: 0, verified: 0, demo: 0 });
        }
        const dRec = districtMap.get(dist);
        dRec.total++;
        if (v.isEligible) dRec.available++;
        if (v.verificationStatus === 'Verified') dRec.verified++;
        if (v.isDemo) dRec.demo++;

        const locKey = `${v.locality || v.area || 'Unspecified'}|${dist}`;
        if (!localityMap.has(locKey)) {
            localityMap.set(locKey, { locality: v.locality || v.area || 'Unspecified', taluk: v.taluk || null, district: dist, total: 0, available: 0 });
        }
        const lRec = localityMap.get(locKey);
        lRec.total++;
        if (v.isEligible) lRec.available++;
    }

    const districtDistribution = Array.from(districtMap.values()).sort((a, b) => b.total - a.total || a.district.localeCompare(b.district));
    const localityDistribution = Array.from(localityMap.values()).sort((a, b) => b.total - a.total || a.locality.localeCompare(b.locality));

    return {
        summary,
        districtDistribution,
        localityDistribution,
        skillsCatalog: skillsRows,
        organizationsCatalog: orgRows,
        localityReference: KARNATAKA_LOCALITY_CATALOG,
        volunteers: filteredVolunteers
    };
}

/**
 * Detailed volunteer profile + assignment history across requests & operations.
 */
async function getVolunteerDetail(mysqlDb, volunteerId) {
    const id = parseInt(volunteerId, 10);
    if (!Number.isInteger(id) || id <= 0) {
        const err = new Error('Valid volunteerId is required');
        err.statusCode = 400;
        throw err;
    }
    const all = await fetchAllVolunteersDetailed(mysqlDb, {});
    const found = all.find(v => v.volunteerId === id);
    if (!found) {
        const err = new Error(`Volunteer #${id} not found`);
        err.statusCode = 404;
        throw err;
    }

    const [[reqAssigns], [opAssigns], [planAssigns]] = await Promise.all([
        mysqlDb.query(
            `SELECT vra.request_id, vra.assigned_at, vra.notes, r.status, r.priority, r.location, rt.resource_name
             FROM volunteer_request_assignment vra
             JOIN requests r ON vra.request_id = r.request_id
             JOIN resource_types rt ON r.resource_id = rt.resource_id
             WHERE vra.volunteer_id = ?
             ORDER BY vra.assigned_at DESC LIMIT 20`,
            [id]
        ),
        mysqlDb.query(
            `SELECT ov.operation_id, ov.role_note, ov.assigned_at, ro.operation_name, ro.status
             FROM operation_volunteers ov
             JOIN relief_operations ro ON ov.operation_id = ro.operation_id
             WHERE ov.volunteer_id = ?
             ORDER BY ov.assigned_at DESC LIMIT 20`,
            [id]
        ),
        mysqlDb.query(
            `SELECT rpa.action_id, rpa.plan_id, rpa.report_id, rpa.title, rpa.action_status, rpa.created_at, rp.emergency_title
             FROM response_plan_actions rpa
             JOIN response_plans rp ON rpa.plan_id = rp.plan_id
             WHERE rpa.action_type = 'volunteer_assignment' AND rpa.target_entity_id = ?
             ORDER BY rpa.created_at DESC LIMIT 20`,
            [id]
        )
    ]);

    return {
        ...found,
        assignments: {
            requests: reqAssigns,
            operations: opAssigns,
            responsePlans: planAssigns
        }
    };
}

async function recordVolunteerAudit(connOrDb, volunteerId, action, actorUserId, details) {
    try {
        await connOrDb.query(
            `INSERT INTO operation_audit_logs (entity_type, entity_id, action, actor_user_id, details)
             VALUES ('volunteer', ?, ?, ?, ?)`,
            [volunteerId, action, actorUserId || null, String(details || '').slice(0, 950)]
        );
    } catch (_) {}
}

function validateVolunteerInput(item = {}, { requireCore = true } = {}) {
    const fullName = cleanStr(item.full_name ?? item.fullName ?? item.name, 100);
    const email = cleanStr(item.email, 100)?.toLowerCase() || null;
    const emgName = cleanStr(item.emg_name ?? item.emgName, 100);
    const emgNumber = cleanStr(item.emg_number ?? item.emgNumber, 20);

    if (requireCore) {
        if (!fullName || !email || !emgName || !emgNumber) {
            const err = new Error('full_name, email, emg_name, and emg_number are required');
            err.statusCode = 400;
            throw err;
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            const err = new Error(`Invalid email format: ${email}`);
            err.statusCode = 400;
            throw err;
        }
    }

    // Coordinates validation (optional, but must be valid if provided)
    const rawLat = item.latitude ?? item.current_latitude;
    const rawLon = item.longitude ?? item.current_longitude;
    let latitude = null;
    let longitude = null;
    if ((rawLat !== undefined && rawLat !== null && rawLat !== '') || (rawLon !== undefined && rawLon !== null && rawLon !== '')) {
        const chk = geoSyncService.validateCoordinates(rawLat, rawLon);
        if (!chk.valid) {
            const err = new Error(`Invalid volunteer coordinates: ${chk.reason}`);
            err.statusCode = 400;
            throw err;
        }
        latitude = chk.latitude;
        longitude = chk.longitude;
    }

    const locality = cleanStr(item.locality, 120);
    const taluk = cleanStr(item.taluk, 100);
    const district = cleanStr(item.district, 100);
    const state = cleanStr(item.state, 80) || 'Karnataka';
    const country = cleanStr(item.country, 80) || 'India';
    const pinCode = cleanStr(item.pin_code ?? item.pinCode, 12);
    const volArea = cleanStr(item.vol_area ?? item.area, 100) || [locality, district].filter(Boolean).join(', ').slice(0, 100) || null;

    const availability = VALID_AVAILABILITY.includes(item.availability) ? item.availability : 'On-call';
    const status = VALID_STATUS.includes(item.status) ? item.status : 'Active';
    const verificationStatus = VALID_VERIFICATION.includes(item.verification_status ?? item.verificationStatus)
        ? (item.verification_status ?? item.verificationStatus)
        : 'Unverified';
    const certificationStatus = VALID_CERT_STATUS.includes(item.certification_status ?? item.certificationStatus)
        ? (item.certification_status ?? item.certificationStatus)
        : (item.certifications ? 'Pending' : 'None');

    const isDemo = Boolean(item.is_demo ?? item.isDemo);
    const demoLabel = isDemo ? (cleanStr(item.demo_label ?? item.demoLabel, 80) || 'DEMO / SIMULATED') : null;

    const rawAvailFlag = item.is_available ?? item.isAvailable;
    const isAvailable = rawAvailFlag === undefined || rawAvailFlag === null
        ? (status === 'Active' ? 1 : 0)
        : (rawAvailFlag === true || rawAvailFlag === 1 || rawAvailFlag === '1' || rawAvailFlag === 'true' ? 1 : 0);

    const maxConcRaw = parseInt(item.max_concurrent_assignments ?? item.maxConcurrentAssignments, 10);
    const maxConcurrentAssignments = Number.isInteger(maxConcRaw) && maxConcRaw >= 1 && maxConcRaw <= 10 ? maxConcRaw : 2;

    const locationAccuracy = VALID_LOCATION_ACCURACY.includes(item.location_accuracy ?? item.locationAccuracy)
        ? (item.location_accuracy ?? item.locationAccuracy)
        : (latitude !== null ? 'approximate_locality' : 'unverified_text');

    const locationSource = cleanStr(item.location_source ?? item.locationSource, 80)
        || (isDemo ? 'demo_locality_centroid' : 'admin_entry');

    const rawSkills = item.skills;
    const skills = (Array.isArray(rawSkills) ? rawSkills : String(rawSkills || '').split(','))
        .map(s => String(s).trim().slice(0, 100))
        .filter(Boolean);

    return {
        fullName,
        email,
        phone: cleanStr(item.phone, 30),
        organization: cleanStr(item.organization ?? item.vol_org, 100) || 'Independent',
        organizationId: item.organization_id ? parseInt(item.organization_id, 10) : null,
        availability,
        isAvailable,
        maxConcurrentAssignments,
        volArea,
        locality,
        taluk,
        district,
        state,
        country,
        pinCode,
        latitude,
        longitude,
        locationAccuracy,
        locationSource,
        certifications: cleanStr(item.certifications, 500),
        certificationStatus,
        specialization: cleanStr(item.specialization, 120),
        verificationStatus,
        isDemo: isDemo ? 1 : 0,
        demoLabel,
        status,
        emgName,
        emgNumber,
        password: item.password || 'ReliefX@Temp2026',
        skills
    };
}

/**
 * Transactional single volunteer creation (users + volunteers + skills + volunteer_skills + audit).
 */
async function createVolunteerTransactional(mysqlDb, payload, actorUserId = null, precomputedHash = null) {
    const v = validateVolunteerInput(payload, { requireCore: true });
    const conn = await mysqlDb.getConnection();
    try {
        await conn.beginTransaction();

        // Duplicate prevention: check email -> existing volunteer profile
        const [existingUsers] = await conn.query('SELECT user_id FROM users WHERE email = ?', [v.email]);
        let userId;
        if (existingUsers.length > 0) {
            userId = existingUsers[0].user_id;
            const [existingVol] = await conn.query('SELECT volunteer_id FROM volunteers WHERE user_id = ?', [userId]);
            if (existingVol.length > 0) {
                const dupErr = new Error(`Volunteer profile already exists for email ${v.email}`);
                dupErr.statusCode = 409;
                dupErr.code = 'DUPLICATE_VOLUNTEER';
                throw dupErr;
            }
        } else {
            const pwdHash = precomputedHash || await bcrypt.hash(String(v.password), 10);
            const baseUname = v.email.split('@')[0].replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 60) || 'vol';
            const uname = `${baseUname}_${Math.floor(Math.random() * 90000 + 10000)}`;
            const [uIns] = await conn.query(
                "INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, 'Volunteer')",
                [v.fullName, v.email, uname, pwdHash]
            );
            userId = uIns.insertId;
        }

        const [vIns] = await conn.query(
            `INSERT INTO volunteers (
                user_id, vol_org, organization_id, availability, is_available, max_concurrent_assignments,
                vol_area, locality, taluk, district, state, country, pin_code,
                phone, certifications, certification_status, specialization,
                verification_status, is_demo, demo_label,
                current_latitude, current_longitude, location_accuracy, location_source,
                last_location_updated_at, status, emg_name, emg_number
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                userId,
                v.organization,
                v.organizationId || null,
                v.availability,
                v.isAvailable,
                v.maxConcurrentAssignments,
                v.volArea,
                v.locality,
                v.taluk,
                v.district,
                v.state,
                v.country,
                v.pinCode,
                v.phone,
                v.certifications,
                v.certificationStatus,
                v.specialization,
                v.verificationStatus,
                v.isDemo,
                v.demoLabel,
                v.latitude,
                v.longitude,
                v.locationAccuracy,
                v.locationSource,
                v.latitude !== null ? new Date() : null,
                v.status,
                v.emgName,
                v.emgNumber
            ]
        );
        const volunteerId = vIns.insertId;

        for (const sk of v.skills) {
            await conn.query('INSERT IGNORE INTO skills (skill_name) VALUES (?)', [sk]);
            const [skRow] = await conn.query('SELECT skill_id FROM skills WHERE skill_name = ?', [sk]);
            if (skRow[0]) {
                await conn.query('INSERT IGNORE INTO volunteer_skills (volunteer_id, skill_id) VALUES (?, ?)', [volunteerId, skRow[0].skill_id]);
            }
        }

        await recordVolunteerAudit(
            conn,
            volunteerId,
            v.isDemo ? 'demo_volunteer_created' : 'volunteer_created',
            actorUserId,
            `${v.fullName} (${v.locality || 'N/A'}, ${v.district || 'N/A'}) | demo=${Boolean(v.isDemo)} | verif=${v.verificationStatus} | skills=[${v.skills.join(', ')}]`
        );

        await conn.commit();
        return { volunteerId, userId, email: v.email, fullName: v.fullName, locality: v.locality, district: v.district, isDemo: Boolean(v.isDemo) };
    } catch (err) {
        try { await conn.rollback(); } catch (_) {}
        throw err;
    } finally {
        conn.release();
    }
}

/**
 * Transactional update of an existing volunteer profile (including locality, skills, availability, verification).
 */
async function updateVolunteerTransactional(mysqlDb, volunteerId, payload = {}, actorUserId = null) {
    const id = parseInt(volunteerId, 10);
    if (!Number.isInteger(id) || id <= 0) {
        const err = new Error('Valid volunteerId is required');
        err.statusCode = 400;
        throw err;
    }

    const conn = await mysqlDb.getConnection();
    try {
        await conn.beginTransaction();
        const [rows] = await conn.query(
            'SELECT v.*, u.fname, u.email FROM volunteers v JOIN users u ON v.user_id = u.user_id WHERE v.volunteer_id = ? FOR UPDATE',
            [id]
        );
        if (rows.length === 0) {
            const err = new Error(`Volunteer #${id} not found`);
            err.statusCode = 404;
            throw err;
        }
        const cur = rows[0];

        const nextName = payload.full_name !== undefined || payload.fullName !== undefined
            ? cleanStr(payload.full_name ?? payload.fullName, 100)
            : cur.fname;
        if (nextName && nextName !== cur.fname) {
            await conn.query('UPDATE users SET fname = ? WHERE user_id = ?', [nextName, cur.user_id]);
        }

        const rawLat = payload.latitude !== undefined ? payload.latitude : payload.current_latitude;
        const rawLon = payload.longitude !== undefined ? payload.longitude : payload.current_longitude;
        let nextLat = cur.current_latitude;
        let nextLon = cur.current_longitude;
        let coordsChanged = false;
        if (rawLat !== undefined || rawLon !== undefined) {
            if (rawLat === null || rawLat === '' || rawLon === null || rawLon === '') {
                nextLat = null;
                nextLon = null;
                coordsChanged = true;
            } else {
                const chk = geoSyncService.validateCoordinates(rawLat, rawLon);
                if (!chk.valid) {
                    const err = new Error(`Invalid coordinates: ${chk.reason}`);
                    err.statusCode = 400;
                    throw err;
                }
                nextLat = chk.latitude;
                nextLon = chk.longitude;
                coordsChanged = true;
            }
        }

        const nextLocality = payload.locality !== undefined ? cleanStr(payload.locality, 120) : cur.locality;
        const nextTaluk = payload.taluk !== undefined ? cleanStr(payload.taluk, 100) : cur.taluk;
        const nextDistrict = payload.district !== undefined ? cleanStr(payload.district, 100) : cur.district;
        const nextState = payload.state !== undefined ? (cleanStr(payload.state, 80) || 'Karnataka') : cur.state;
        const nextCountry = payload.country !== undefined ? (cleanStr(payload.country, 80) || 'India') : cur.country;
        const nextPin = (payload.pin_code !== undefined || payload.pinCode !== undefined)
            ? cleanStr(payload.pin_code ?? payload.pinCode, 12)
            : cur.pin_code;
        const nextArea = (payload.vol_area !== undefined || payload.area !== undefined)
            ? cleanStr(payload.vol_area ?? payload.area, 100)
            : ([nextLocality, nextDistrict].filter(Boolean).join(', ').slice(0, 100) || cur.vol_area);

        const nextAvailability = payload.availability && VALID_AVAILABILITY.includes(payload.availability)
            ? payload.availability
            : cur.availability;
        const nextStatus = payload.status && VALID_STATUS.includes(payload.status)
            ? payload.status
            : cur.status;
        const nextVerif = (payload.verification_status || payload.verificationStatus) && VALID_VERIFICATION.includes(payload.verification_status || payload.verificationStatus)
            ? (payload.verification_status || payload.verificationStatus)
            : cur.verification_status;
        const nextCertStatus = (payload.certification_status || payload.certificationStatus) && VALID_CERT_STATUS.includes(payload.certification_status || payload.certificationStatus)
            ? (payload.certification_status || payload.certificationStatus)
            : cur.certification_status;

        let nextIsAvail = cur.is_available;
        if (payload.is_available !== undefined || payload.isAvailable !== undefined) {
            const rawFlag = payload.is_available ?? payload.isAvailable;
            nextIsAvail = (rawFlag === true || rawFlag === 1 || rawFlag === '1' || rawFlag === 'true') ? 1 : 0;
        } else if (nextStatus === 'Inactive') {
            nextIsAvail = 0;
        }

        const nextMaxConc = (payload.max_concurrent_assignments !== undefined || payload.maxConcurrentAssignments !== undefined)
            ? Math.min(Math.max(parseInt(payload.max_concurrent_assignments ?? payload.maxConcurrentAssignments, 10) || 2, 1), 10)
            : cur.max_concurrent_assignments;

        const nextLocAcc = (payload.location_accuracy || payload.locationAccuracy) && VALID_LOCATION_ACCURACY.includes(payload.location_accuracy || payload.locationAccuracy)
            ? (payload.location_accuracy || payload.locationAccuracy)
            : cur.location_accuracy;
        const nextLocSrc = (payload.location_source !== undefined || payload.locationSource !== undefined)
            ? (cleanStr(payload.location_source ?? payload.locationSource, 80) || cur.location_source)
            : cur.location_source;

        await conn.query(
            `UPDATE volunteers
             SET vol_org = ?, availability = ?, is_available = ?, max_concurrent_assignments = ?,
                 vol_area = ?, locality = ?, taluk = ?, district = ?, state = ?, country = ?, pin_code = ?,
                 phone = ?, certifications = ?, certification_status = ?, specialization = ?,
                 verification_status = ?, status = ?,
                 current_latitude = ?, current_longitude = ?, location_accuracy = ?, location_source = ?,
                 last_location_updated_at = IF(?, NOW(), last_location_updated_at),
                 emg_name = ?, emg_number = ?
             WHERE volunteer_id = ?`,
            [
                payload.organization !== undefined || payload.vol_org !== undefined ? (cleanStr(payload.organization ?? payload.vol_org, 100) || cur.vol_org) : cur.vol_org,
                nextAvailability,
                nextIsAvail,
                nextMaxConc,
                nextArea,
                nextLocality,
                nextTaluk,
                nextDistrict,
                nextState,
                nextCountry,
                nextPin,
                payload.phone !== undefined ? cleanStr(payload.phone, 30) : cur.phone,
                payload.certifications !== undefined ? cleanStr(payload.certifications, 500) : cur.certifications,
                nextCertStatus,
                payload.specialization !== undefined ? cleanStr(payload.specialization, 120) : cur.specialization,
                nextVerif,
                nextStatus,
                nextLat,
                nextLon,
                nextLocAcc,
                nextLocSrc,
                coordsChanged ? 1 : 0,
                payload.emg_name !== undefined || payload.emgName !== undefined ? (cleanStr(payload.emg_name ?? payload.emgName, 100) || cur.emg_name) : cur.emg_name,
                payload.emg_number !== undefined || payload.emgNumber !== undefined ? (cleanStr(payload.emg_number ?? payload.emgNumber, 20) || cur.emg_number) : cur.emg_number,
                id
            ]
        );

        if (Array.isArray(payload.skills) || typeof payload.skills === 'string') {
            const skillList = (Array.isArray(payload.skills) ? payload.skills : payload.skills.split(','))
                .map(s => String(s).trim().slice(0, 100)).filter(Boolean);
            await conn.query('DELETE FROM volunteer_skills WHERE volunteer_id = ?', [id]);
            for (const sk of skillList) {
                await conn.query('INSERT IGNORE INTO skills (skill_name) VALUES (?)', [sk]);
                const [skRow] = await conn.query('SELECT skill_id FROM skills WHERE skill_name = ?', [sk]);
                if (skRow[0]) {
                    await conn.query('INSERT IGNORE INTO volunteer_skills (volunteer_id, skill_id) VALUES (?, ?)', [id, skRow[0].skill_id]);
                }
            }
        }

        await recordVolunteerAudit(
            conn,
            id,
            'volunteer_updated',
            actorUserId,
            `Updated ${nextName}: status=${nextStatus}, isAvailable=${Boolean(nextIsAvail)}, verif=${nextVerif}, certStatus=${nextCertStatus}, loc=${nextLocality || ''}/${nextDistrict || ''}`
        );

        await conn.commit();
        return { volunteerId: id, status: nextStatus, isAvailable: Boolean(nextIsAvail), verification_status: nextVerif, certification_status: nextCertStatus };
    } catch (err) {
        try { await conn.rollback(); } catch (_) {}
        throw err;
    } finally {
        conn.release();
    }
}

/**
 * Transactional bulk volunteer creation (supports ~100-150 profiles cleanly in one
 * frontend->backend API submission, skipping duplicates safely with full reporting).
 */
async function bulkCreateVolunteersTransactional(mysqlDb, list, actorUserId = null) {
    if (!Array.isArray(list) || list.length === 0 || list.length > 200) {
        const err = new Error('Provide a non-empty volunteers array (1 to 200 records per batch)');
        err.statusCode = 400;
        throw err;
    }

    // Pre-hash default demo password once for fast transactional execution (bcrypt cost 10)
    const defaultBatchHash = await bcrypt.hash('ReliefX@Demo2026', 10);

    let imported = 0;
    let duplicatesSkipped = 0;
    const errors = [];
    const createdIds = [];

    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        try {
            const useSharedHash = !item.password || item.password === 'ReliefX@Demo2026';
            const res = await createVolunteerTransactional(mysqlDb, item, actorUserId, useSharedHash ? defaultBatchHash : null);
            imported++;
            createdIds.push(res.volunteerId);
        } catch (err) {
            if (err.code === 'DUPLICATE_VOLUNTEER' || err.statusCode === 409) {
                duplicatesSkipped++;
            } else {
                errors.push({ index: i, email: item?.email || null, error: err.message });
            }
        }
    }

    await recordVolunteerAudit(
        mysqlDb,
        createdIds[0] || 0,
        'volunteers_bulk_imported',
        actorUserId,
        `Bulk import submitted=${list.length}, imported=${imported}, duplicatesSkipped=${duplicatesSkipped}, failed=${errors.length}`
    );

    return {
        submitted: list.length,
        imported,
        duplicatesSkipped,
        failed: errors.length,
        createdIds,
        errors
    };
}

/**
 * 5-Tier Locality-Aware Volunteer Matching Engine with Geospatial Distance & Ranking.
 */
async function matchVolunteersForEmergency(mysqlDb, {
    locality = null,
    taluk = null,
    district = null,
    state = null,
    locationText = null,
    latitude = null,
    longitude = null,
    requiredSkills = [],
    nearbyRadiusKm = 120,
    includeDemo = true,
    verifiedOnly = false,
    limit = 100
} = {}) {
    const loc = resolveLocationContext({ locality, taluk, district, state, locationText, latitude, longitude });
    const radiusKm = Math.min(Math.max(Number(nearbyRadiusKm) || 120, 10), 1000);
    const skillKeywords = (Array.isArray(requiredSkills) ? requiredSkills : String(requiredSkills || '').split(','))
        .map(s => String(s).trim())
        .filter(Boolean);

    const allVolunteers = await fetchAllVolunteersDetailed(mysqlDb, {});

    const ineligibleSummary = {
        totalExcluded: 0,
        inactive: 0,
        onMission: 0,
        unavailable: 0,
        suspended: 0,
        overAssigned: 0,
        unverifiedFiltered: 0,
        demoFiltered: 0
    };

    const targetLocality = normText(loc.locality);
    const targetTaluk = normText(loc.taluk);
    const targetDistrict = normText(loc.district);
    const adjacentDistricts = targetDistrict ? (DISTRICT_ADJACENCY[targetDistrict] || []) : [];

    const availScoreMap = { 'Full-time': 10, 'On-call': 8, 'Part-time': 5, 'Weekends only': 3 };
    const ranked = [];

    for (const v of allVolunteers) {
        if (!v.isEligible) {
            ineligibleSummary.totalExcluded++;
            if (v.status === 'Inactive') ineligibleSummary.inactive++;
            else if (v.status === 'Currently on mission') ineligibleSummary.onMission++;
            else if (!v.isAvailable) ineligibleSummary.unavailable++;
            else if (v.verificationStatus === 'Suspended') ineligibleSummary.suspended++;
            else ineligibleSummary.overAssigned++;
            continue;
        }
        if (verifiedOnly && v.verificationStatus !== 'Verified') {
            ineligibleSummary.totalExcluded++;
            ineligibleSummary.unverifiedFiltered++;
            continue;
        }
        if (!includeDemo && v.isDemo) {
            ineligibleSummary.totalExcluded++;
            ineligibleSummary.demoFiltered++;
            continue;
        }

        // Compute exact spherical Haversine distance whenever both coordinates exist
        let distanceMeters = null;
        let distanceKm = null;
        if (loc.coordinates && v.coordinates) {
            distanceMeters = Math.round(
                impactService.computeSphericalDistanceMeters(
                    loc.coordinates.longitude,
                    loc.coordinates.latitude,
                    v.coordinates.longitude,
                    v.coordinates.latitude
                )
            );
            distanceKm = Number((distanceMeters / 1000).toFixed(2));
        }

        const vLocality = normText(v.locality);
        const vTaluk = normText(v.taluk);
        const vDistrict = normText(v.district);

        // Determine 5-tier geographic priority
        let matchTier = 5;
        let matchTierKey = 'wider_region';
        let matchTierLabel = 'Outside Immediate Region';

        const sameDistrict = Boolean(targetDistrict && vDistrict && vDistrict === targetDistrict);
        const sameTaluk = Boolean(targetTaluk && vTaluk && vTaluk === targetTaluk && (!targetDistrict || !vDistrict || sameDistrict));
        const sameLocality = Boolean(
            (targetLocality && vLocality && vLocality === targetLocality && (!targetDistrict || !vDistrict || sameDistrict)) ||
            (distanceKm !== null && distanceKm <= 12 && (!targetDistrict || !vDistrict || sameDistrict))
        );

        if (sameLocality) {
            matchTier = 1;
            matchTierKey = 'same_locality';
            matchTierLabel = 'Affected Locality';
        } else if (sameTaluk) {
            matchTier = 2;
            matchTierKey = 'same_taluk';
            matchTierLabel = 'Same Taluk (Same District)';
        } else if (sameDistrict) {
            matchTier = 3;
            matchTierKey = 'same_district';
            matchTierLabel = 'Same District';
        } else if (
            (distanceKm !== null && distanceKm <= radiusKm) ||
            (vDistrict && adjacentDistricts.includes(vDistrict))
        ) {
            matchTier = 4;
            matchTierKey = 'nearby_district';
            matchTierLabel = `Nearby District (≤ ${radiusKm} km)`;
        }

        // Skill matching
        const haystack = `${v.skills.join(' ')} ${v.specialization || ''} ${v.certifications || ''}`.toLowerCase();
        const matchedSkills = skillKeywords.filter(k => haystack.includes(k.toLowerCase()));
        const skillRatio = skillKeywords.length > 0 ? matchedSkills.length / skillKeywords.length : 0;
        const skillPoints = Math.round(skillRatio * 35);

        const certPoints = v.certificationStatus === 'Verified' ? 12 : (v.certificationStatus === 'Pending' ? 3 : 0);
        const verifPoints = v.verificationStatus === 'Verified' ? 12 : 2;
        const availPoints = availScoreMap[v.availability] || 4;
        const workloadPenalty = v.activeAssignments * 8;
        const proximityPoints = distanceKm !== null
            ? Math.max(0, Math.round(30 - Math.min(distanceKm, 300) * 0.1))
            : (matchTier === 1 ? 28 : matchTier === 2 ? 22 : matchTier === 3 ? 18 : matchTier === 4 ? 10 : 2);

        const rankingScore = Number((proximityPoints + skillPoints + certPoints + verifPoints + availPoints - workloadPenalty).toFixed(1));

        ranked.push({
            ...v,
            distanceMeters,
            distanceKm,
            matchTier,
            matchTierKey,
            matchTierLabel,
            matchedSkills,
            rankingScore,
            rankingBreakdown: {
                proximityPoints,
                skillPoints,
                certPoints,
                verifPoints,
                availPoints,
                workloadPenalty
            }
        });
    }

    // Strict locality priority first (Tier 1 -> Tier 2 -> Tier 3 -> Tier 4 -> Tier 5),
    // then composite ranking score, then closer distance, then lower workload
    ranked.sort((a, b) => {
        if (a.matchTier !== b.matchTier) return a.matchTier - b.matchTier;
        if (b.rankingScore !== a.rankingScore) return b.rankingScore - a.rankingScore;
        if (a.distanceKm !== null && b.distanceKm !== null && a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
        if (a.activeAssignments !== b.activeAssignments) return a.activeAssignments - b.activeAssignments;
        return a.volunteerId - b.volunteerId;
    });

    const limited = ranked.slice(0, Math.min(Math.max(Number(limit) || 100, 1), 200));

    const buckets = {
        affectedLocality: limited.filter(v => v.matchTier === 1),
        sameDistrict: limited.filter(v => v.matchTier === 2 || v.matchTier === 3),
        nearbyDistricts: limited.filter(v => v.matchTier === 4),
        widerRegion: limited.filter(v => v.matchTier === 5)
    };

    return {
        evaluatedAt: new Date().toISOString(),
        matchingCriteria: {
            resolvedLocality: loc.locality,
            resolvedTaluk: loc.taluk,
            resolvedDistrict: loc.district,
            resolvedState: loc.state,
            locationText: loc.locationText,
            coordinates: loc.coordinates,
            nearbyRadiusKm: radiusKm,
            requiredSkills: skillKeywords,
            distanceBasis: 'spherical_haversine_straight_line_km',
            includeDemo,
            verifiedOnly
        },
        counts: {
            totalEligible: ranked.length,
            affectedLocality: buckets.affectedLocality.length,
            sameDistrict: buckets.sameDistrict.length,
            nearbyDistricts: buckets.nearbyDistricts.length,
            widerRegion: buckets.widerRegion.length,
            excludedIneligible: ineligibleSummary.totalExcluded
        },
        ineligibleSummary,
        buckets,
        rankedEligible: limited
    };
}

/**
 * Mirrors non-sensitive volunteer GeoJSON locations from MySQL into MongoDB Atlas
 * `geo_volunteers` (2dsphere index) when online; MySQL remains source of truth.
 */
async function syncVolunteerLocationsToMongo(mysqlDb, mongoDb) {
    if (!mongoDb) return { synced: 0, mongoAvailable: false };
    const col = mongoDb.collection('geo_volunteers');
    await col.createIndex({ geometry: '2dsphere' }, { name: 'idx_geo_volunteers_2dsphere' });
    await col.createIndex({ volunteerId: 1 }, { unique: true, name: 'idx_geo_volunteers_unique_id' });

    const all = await fetchAllVolunteersDetailed(mysqlDb, {});
    const withCoords = all.filter(v => v.geoJsonLocation);
    let synced = 0;

    for (const v of withCoords) {
        await col.updateOne(
            { volunteerId: v.volunteerId },
            {
                $set: {
                    volunteerId: v.volunteerId,
                    locality: v.locality,
                    taluk: v.taluk,
                    district: v.district,
                    state: v.state,
                    country: v.country,
                    pinCode: v.pinCode,
                    locationAccuracy: v.locationAccuracy,
                    locationSource: v.locationSource,
                    skills: v.skills,
                    availability: v.availability,
                    isAvailable: v.isAvailable,
                    status: v.status,
                    verificationStatus: v.verificationStatus,
                    certificationStatus: v.certificationStatus,
                    isDemo: v.isDemo,
                    demoLabel: v.demoLabel,
                    geometry: v.geoJsonLocation,
                    syncedAt: new Date()
                }
            },
            { upsert: true }
        );
        synced++;
    }

    return { synced, mongoAvailable: true };
}

module.exports = {
    KARNATAKA_LOCALITY_CATALOG,
    DISTRICT_ADJACENCY,
    VALID_AVAILABILITY,
    VALID_STATUS,
    VALID_VERIFICATION,
    VALID_CERT_STATUS,
    resolveLocationContext,
    formatVolunteerRow,
    fetchAllVolunteersDetailed,
    getVolunteerManagementDashboard,
    getVolunteerDetail,
    createVolunteerTransactional,
    updateVolunteerTransactional,
    bulkCreateVolunteersTransactional,
    matchVolunteersForEmergency,
    syncVolunteerLocationsToMongo
};
