/**
 * =============================================================================
 * RELIEFX — LOCALITY-AWARE VOLUNTEER MANAGEMENT FRONTEND CONTROLLER
 *
 * Powers the Administrator Volunteer Management Dashboard (`#volunteers` tab):
 *   - KPI summary cards (Total, Available, Unavailable, Verified, Demo)
 *   - Interactive district-wise distribution bar
 *   - Locality-wise & multi-facet filtering
 *   - Add Individual Volunteer modal (full locality, coords, skills, certs)
 *   - View Volunteer Profile modal (with assignment history)
 *   - Edit Volunteer modal (details, locality, skills, availability, verification)
 *   - Quick Verify / Deactivate / Availability toggle buttons
 *   - "Bulk Add Demo Volunteers" generator (~100 fictional Indian DEMO profiles
 *     distributed across Kodagu, Mysuru, Hassan, Dakshina Kannada, Bengaluru,
 *     and other Karnataka districts) submitted through the normal REST API.
 * =============================================================================
 */

(function () {
    'use strict';

    let currentDashboardData = null;
    let activeDistrictFilter = '';

    function esc(v) {
        if (v === null || v === undefined) return '';
        return String(v)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    async function apiFetch(url, opts = {}) {
        const res = await fetch(url, {
            credentials: 'same-origin',
            headers: { Accept: 'application/json', ...(opts.headers || {}) },
            ...opts
        });
        if (res.status === 401) {
            window.location.href = '/login';
            throw new Error('Authentication required');
        }
        return res;
    }

    function notify(msg, type = 'success') {
        if (typeof window.showNotification === 'function') {
            window.showNotification(msg, type);
        } else if (typeof window.showToast === 'function') {
            window.showToast(msg, type);
        } else {
            console.log(`[VolunteerMgmt:${type}] ${msg}`);
        }
    }

    // -------------------------------------------------------------------------
    // DETERMINISTIC SYNTHETIC INDIAN DEMO VOLUNTEER GENERATOR (~100 PROFILES)
    // Strictly fictional identities, placeholder emails (@demo.reliefx.invalid),
    // placeholder phone block (+91-90000-001xx), approximate locality centroids,
    // clearly marked DEMO / SIMULATED, and NEVER fabricating real verification.
    // -------------------------------------------------------------------------
    const DEMO_LOCALITY_ALLOCATION = [
        // Kodagu (32 profiles: Madikeri 12, Virajpet 11, Somwarpet 9)
        { locality: 'Madikeri', taluk: 'Madikeri', district: 'Kodagu', state: 'Karnataka', pinCode: '571201', lat: 12.4244, lon: 75.7382, count: 6 },
        { locality: 'Bhagamandala', taluk: 'Madikeri', district: 'Kodagu', state: 'Karnataka', pinCode: '571247', lat: 12.3886, lon: 75.5338, count: 2 },
        { locality: 'Napoklu', taluk: 'Madikeri', district: 'Kodagu', state: 'Karnataka', pinCode: '571214', lat: 12.3137, lon: 75.6914, count: 2 },
        { locality: 'Murnad', taluk: 'Madikeri', district: 'Kodagu', state: 'Karnataka', pinCode: '571252', lat: 12.3490, lon: 75.7568, count: 2 },
        { locality: 'Virajpet', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571218', lat: 12.1955, lon: 75.8040, count: 4 },
        { locality: 'Gonikoppal', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571213', lat: 12.1856, lon: 75.9296, count: 3 },
        { locality: 'Ponnampet', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571216', lat: 12.1476, lon: 75.9390, count: 2 },
        { locality: 'Pollibetta', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571215', lat: 12.2442, lon: 75.9154, count: 1 },
        { locality: 'Siddapura', taluk: 'Virajpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571253', lat: 12.2869, lon: 75.8624, count: 1 },
        { locality: 'Somwarpet', taluk: 'Somwarpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571236', lat: 12.5966, lon: 75.8495, count: 3 },
        { locality: 'Kushalnagar', taluk: 'Somwarpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571234', lat: 12.4596, lon: 75.9598, count: 3 },
        { locality: 'Suntikoppa', taluk: 'Somwarpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571237', lat: 12.4567, lon: 75.8339, count: 2 },
        { locality: 'Shanivarasanthe', taluk: 'Somwarpet', district: 'Kodagu', state: 'Karnataka', pinCode: '571235', lat: 12.7243, lon: 75.9082, count: 1 },
        // Mysuru (16 profiles)
        { locality: 'Mysuru City', taluk: 'Mysuru', district: 'Mysuru', state: 'Karnataka', pinCode: '570001', lat: 12.2958, lon: 76.6394, count: 7 },
        { locality: 'Hunsur', taluk: 'Hunsur', district: 'Mysuru', state: 'Karnataka', pinCode: '571105', lat: 12.3067, lon: 76.2877, count: 3 },
        { locality: 'Periyapatna', taluk: 'Periyapatna', district: 'Mysuru', state: 'Karnataka', pinCode: '571107', lat: 12.3372, lon: 76.0987, count: 3 },
        { locality: 'Nanjangud', taluk: 'Nanjangud', district: 'Mysuru', state: 'Karnataka', pinCode: '571301', lat: 12.1197, lon: 76.6821, count: 2 },
        { locality: 'K.R. Nagar', taluk: 'Krishnarajanagara', district: 'Mysuru', state: 'Karnataka', pinCode: '571602', lat: 12.4393, lon: 76.3827, count: 1 },
        // Hassan (14 profiles)
        { locality: 'Hassan City', taluk: 'Hassan', district: 'Hassan', state: 'Karnataka', pinCode: '573201', lat: 13.0068, lon: 76.1004, count: 5 },
        { locality: 'Sakleshpur', taluk: 'Sakleshpur', district: 'Hassan', state: 'Karnataka', pinCode: '573134', lat: 12.9442, lon: 75.7866, count: 4 },
        { locality: 'Arkalgud', taluk: 'Arkalgud', district: 'Hassan', state: 'Karnataka', pinCode: '573102', lat: 12.7623, lon: 76.0581, count: 2 },
        { locality: 'Belur', taluk: 'Belur', district: 'Hassan', state: 'Karnataka', pinCode: '573115', lat: 13.1623, lon: 75.8648, count: 2 },
        { locality: 'Channarayapatna', taluk: 'Channarayapatna', district: 'Hassan', state: 'Karnataka', pinCode: '573116', lat: 12.9056, lon: 76.3901, count: 1 },
        // Dakshina Kannada / Mangaluru (14 profiles)
        { locality: 'Mangaluru', taluk: 'Mangaluru', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '575001', lat: 12.9141, lon: 74.8560, count: 6 },
        { locality: 'Sullia', taluk: 'Sullia', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '574239', lat: 12.5621, lon: 75.3887, count: 3 },
        { locality: 'Puttur', taluk: 'Puttur', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '574201', lat: 12.7685, lon: 75.2071, count: 2 },
        { locality: 'Bantwal', taluk: 'Bantwal', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '574211', lat: 12.8906, lon: 75.0347, count: 2 },
        { locality: 'Belthangady', taluk: 'Belthangady', district: 'Dakshina Kannada', state: 'Karnataka', pinCode: '574214', lat: 12.9881, lon: 75.2747, count: 1 },
        // Bengaluru Urban (12 profiles)
        { locality: 'Koramangala', taluk: 'Bengaluru South', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560034', lat: 12.9352, lon: 77.6245, count: 3 },
        { locality: 'Jayanagar', taluk: 'Bengaluru South', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560041', lat: 12.9299, lon: 77.5824, count: 3 },
        { locality: 'Whitefield', taluk: 'Bengaluru East', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560066', lat: 12.9698, lon: 77.7500, count: 2 },
        { locality: 'Malleshwaram', taluk: 'Bengaluru North', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560003', lat: 13.0068, lon: 77.5693, count: 2 },
        { locality: 'Yelahanka', taluk: 'Yelahanka', district: 'Bengaluru Urban', state: 'Karnataka', pinCode: '560064', lat: 13.1007, lon: 77.5963, count: 2 },
        // Other Karnataka Districts (12 profiles)
        { locality: 'Chikkamagaluru Town', taluk: 'Chikkamagaluru', district: 'Chikkamagaluru', state: 'Karnataka', pinCode: '577101', lat: 13.3161, lon: 75.7720, count: 2 },
        { locality: 'Mudigere', taluk: 'Mudigere', district: 'Chikkamagaluru', state: 'Karnataka', pinCode: '577132', lat: 13.1337, lon: 75.6391, count: 1 },
        { locality: 'Mandya Town', taluk: 'Mandya', district: 'Mandya', state: 'Karnataka', pinCode: '571401', lat: 12.5218, lon: 76.8951, count: 2 },
        { locality: 'Srirangapatna', taluk: 'Srirangapatna', district: 'Mandya', state: 'Karnataka', pinCode: '571438', lat: 12.4237, lon: 76.6829, count: 1 },
        { locality: 'Udupi Town', taluk: 'Udupi', district: 'Udupi', state: 'Karnataka', pinCode: '576101', lat: 13.3409, lon: 74.7421, count: 1 },
        { locality: 'Karkala', taluk: 'Karkala', district: 'Udupi', state: 'Karnataka', pinCode: '574104', lat: 13.2151, lon: 74.9962, count: 1 },
        { locality: 'Shivamogga City', taluk: 'Shivamogga', district: 'Shivamogga', state: 'Karnataka', pinCode: '577201', lat: 13.9299, lon: 75.5681, count: 2 },
        { locality: 'Tumakuru City', taluk: 'Tumakuru', district: 'Tumakuru', state: 'Karnataka', pinCode: '572101', lat: 13.3379, lon: 77.1173, count: 1 },
        { locality: 'Chamarajanagar Town', taluk: 'Chamarajanagar', district: 'Chamarajanagar', state: 'Karnataka', pinCode: '571313', lat: 11.9261, lon: 76.9437, count: 1 },
        // North Karnataka (48 profiles across 14 districts)
        { locality: 'Belagavi City', taluk: 'Belagavi', district: 'Belagavi', state: 'Karnataka', pinCode: '590001', lat: 15.8497, lon: 74.4977, count: 3 },
        { locality: 'Gokak', taluk: 'Gokak', district: 'Belagavi', state: 'Karnataka', pinCode: '591307', lat: 16.1691, lon: 74.8239, count: 2 },
        { locality: 'Chikkodi', taluk: 'Chikkodi', district: 'Belagavi', state: 'Karnataka', pinCode: '591201', lat: 16.4294, lon: 74.5835, count: 1 },
        { locality: 'Athani', taluk: 'Athani', district: 'Belagavi', state: 'Karnataka', pinCode: '591304', lat: 16.7261, lon: 75.0641, count: 1 },
        { locality: 'Khanapur', taluk: 'Khanapur', district: 'Belagavi', state: 'Karnataka', pinCode: '591302', lat: 15.6356, lon: 74.5082, count: 1 },
        { locality: 'Hubballi', taluk: 'Hubballi', district: 'Dharwad', state: 'Karnataka', pinCode: '580020', lat: 15.3647, lon: 75.1240, count: 3 },
        { locality: 'Dharwad City', taluk: 'Dharwad', district: 'Dharwad', state: 'Karnataka', pinCode: '580001', lat: 15.4589, lon: 75.0078, count: 2 },
        { locality: 'Navalgund', taluk: 'Navalgund', district: 'Dharwad', state: 'Karnataka', pinCode: '582208', lat: 15.5586, lon: 75.3596, count: 1 },
        { locality: 'Kalaburagi City', taluk: 'Kalaburagi', district: 'Kalaburagi', state: 'Karnataka', pinCode: '585101', lat: 17.3297, lon: 76.8343, count: 3 },
        { locality: 'Sedam', taluk: 'Sedam', district: 'Kalaburagi', state: 'Karnataka', pinCode: '585222', lat: 17.1782, lon: 77.2869, count: 1 },
        { locality: 'Chittapur', taluk: 'Chittapur', district: 'Kalaburagi', state: 'Karnataka', pinCode: '585211', lat: 17.1167, lon: 77.0819, count: 1 },
        { locality: 'Vijayapura City', taluk: 'Vijayapura', district: 'Vijayapura', state: 'Karnataka', pinCode: '586101', lat: 16.8302, lon: 75.7100, count: 2 },
        { locality: 'Indi', taluk: 'Indi', district: 'Vijayapura', state: 'Karnataka', pinCode: '586209', lat: 17.1755, lon: 75.9616, count: 1 },
        { locality: 'Basavana Bagewadi', taluk: 'Basavana Bagewadi', district: 'Vijayapura', state: 'Karnataka', pinCode: '586203', lat: 16.5761, lon: 75.9708, count: 1 },
        { locality: 'Bagalkote Town', taluk: 'Bagalkote', district: 'Bagalkote', state: 'Karnataka', pinCode: '587101', lat: 16.1691, lon: 75.6615, count: 2 },
        { locality: 'Jamkhandi', taluk: 'Jamkhandi', district: 'Bagalkote', state: 'Karnataka', pinCode: '587301', lat: 16.5048, lon: 75.2914, count: 1 },
        { locality: 'Badami', taluk: 'Badami', district: 'Bagalkote', state: 'Karnataka', pinCode: '587201', lat: 15.9189, lon: 75.6767, count: 1 },
        { locality: 'Ballari City', taluk: 'Ballari', district: 'Ballari', state: 'Karnataka', pinCode: '583101', lat: 15.1394, lon: 76.9214, count: 2 },
        { locality: 'Siruguppa', taluk: 'Siruguppa', district: 'Ballari', state: 'Karnataka', pinCode: '583121', lat: 15.6352, lon: 76.8920, count: 1 },
        { locality: 'Hosapete', taluk: 'Hosapete', district: 'Vijayanagara', state: 'Karnataka', pinCode: '583201', lat: 15.2689, lon: 76.3909, count: 2 },
        { locality: 'Raichur City', taluk: 'Raichur', district: 'Raichur', state: 'Karnataka', pinCode: '584101', lat: 16.2120, lon: 77.3439, count: 2 },
        { locality: 'Sindhanur', taluk: 'Sindhanur', district: 'Raichur', state: 'Karnataka', pinCode: '584128', lat: 15.7689, lon: 76.7549, count: 1 },
        { locality: 'Bidar City', taluk: 'Bidar', district: 'Bidar', state: 'Karnataka', pinCode: '585401', lat: 17.9104, lon: 77.5199, count: 2 },
        { locality: 'Basavakalyan', taluk: 'Basavakalyan', district: 'Bidar', state: 'Karnataka', pinCode: '585327', lat: 17.8742, lon: 76.9499, count: 1 },
        { locality: 'Yadgir Town', taluk: 'Yadgir', district: 'Yadgir', state: 'Karnataka', pinCode: '585201', lat: 16.7700, lon: 77.1376, count: 2 },
        { locality: 'Gadag-Betageri', taluk: 'Gadag', district: 'Gadag', state: 'Karnataka', pinCode: '582101', lat: 15.4315, lon: 75.6355, count: 2 },
        { locality: 'Haveri Town', taluk: 'Haveri', district: 'Haveri', state: 'Karnataka', pinCode: '581110', lat: 14.7951, lon: 75.3991, count: 1 },
        { locality: 'Ranebennur', taluk: 'Ranebennur', district: 'Haveri', state: 'Karnataka', pinCode: '581115', lat: 14.6203, lon: 75.6223, count: 1 },
        { locality: 'Koppal Town', taluk: 'Koppal', district: 'Koppal', state: 'Karnataka', pinCode: '583231', lat: 15.3505, lon: 76.1553, count: 1 },
        { locality: 'Gangavathi', taluk: 'Gangavathi', district: 'Koppal', state: 'Karnataka', pinCode: '583227', lat: 15.4319, lon: 76.5281, count: 1 },
        { locality: 'Karwar', taluk: 'Karwar', district: 'Uttara Kannada', state: 'Karnataka', pinCode: '581301', lat: 14.8136, lon: 74.1297, count: 1 },
        { locality: 'Sirsi', taluk: 'Sirsi', district: 'Uttara Kannada', state: 'Karnataka', pinCode: '581401', lat: 14.6195, lon: 74.8354, count: 1 }
    ];

    const FIRST_NAMES = [
        'Aarav', 'Karthik', 'Nikhil', 'Pranav', 'Rohan', 'Sandeep', 'Varun', 'Harish', 'Mahesh', 'Naveen',
        'Ananya', 'Kavya', 'Deepika', 'Meghana', 'Nandini', 'Shreya', 'Priya', 'Divya', 'Spoorthi', 'Sahana',
        'Chethan', 'Darshan', 'Girish', 'Kiran', 'Manoj', 'Pavan', 'Rakesh', 'Suresh', 'Vinay', 'Yashwanth',
        'Aishwarya', 'Bhavana', 'Chaitra', 'Deeksha', 'Gowri', 'Harshitha', 'Keerthana', 'Lavanya', 'Monika', 'Nethra',
        'Bopanna', 'Cariappa', 'Devaiah', 'Machaiah', 'Pemmaiah', 'Poovaiah', 'Thimmaiah', 'Uthappa', 'Kaveri', 'Ponnamma'
    ];

    const LAST_NAMES = [
        'Bopanna', 'Kaverappa', 'Nanjappa', 'Ponnappa', 'Mandanna', 'Gowda', 'Shetty', 'Hegde', 'Bhat', 'Rao',
        'Kulkarni', 'Deshpande', 'Naik', 'Poojary', 'Alva', 'Kamath', 'Pai', 'Shenoy', 'Prasad', 'Murthy',
        'Urs', 'Swamy', 'Patil', 'Joshi', 'Acharya', 'Rai', 'Karanth', 'Shastry', 'Menon', 'Nair'
    ];

    const ROLE_PROFILES = [
        {
            specialization: 'Flood & Water Rescue',
            skills: ['Water Rescue', 'Flood Relief', 'Boat Operation', 'Search & Rescue'],
            certifications: 'Simulated SDRF Basic Water Safety Certificate (DEMO)',
            certStatus: 'Pending'
        },
        {
            specialization: 'Landslide & Slope Rescue',
            skills: ['Landslide Rescue', 'Search & Rescue', 'Chainsaw & Road Clearance', 'First Aid & CPR'],
            certifications: 'Simulated Hill Terrain Rescue Training (DEMO)',
            certStatus: 'Pending'
        },
        {
            specialization: 'Emergency Medical & First Aid',
            skills: ['First Aid & CPR', 'Emergency Medical Assistance', 'Paramedic & Trauma Care'],
            certifications: 'Simulated Community Paramedic / Red Cross First Aid (DEMO)',
            certStatus: 'Pending'
        },
        {
            specialization: 'Relief Logistics & Distribution',
            skills: ['Logistics & Inventory Distribution', 'Community Food Preparation & Relief', 'Flood Relief'],
            certifications: 'Simulated Relief Supply Chain Orientation (DEMO)',
            certStatus: 'None'
        },
        {
            specialization: 'Shelter & Community Support',
            skills: ['Shelter Operations Management', 'Community Counseling & Translation', 'First Aid & CPR'],
            certifications: 'Simulated Relief Camp Coordination Course (DEMO)',
            certStatus: 'Pending'
        },
        {
            specialization: 'Emergency Transport & Comms',
            skills: ['Heavy Vehicle Driving & Transport', 'Emergency Radio & Telecommunications', 'Logistics & Inventory Distribution'],
            certifications: 'Simulated Amateur Radio / Emergency Transport Permit (DEMO)',
            certStatus: 'None'
        }
    ];

    const DEMO_ORGS = [
        'Kodagu Relief Volunteers Network (DEMO)',
        'Karnataka Civil Defence Corps (DEMO)',
        'Malnad Rapid Response Team (DEMO)',
        'Coastal Aid Collective (DEMO)',
        'Mysuru Community Responders (DEMO)',
        'Independent'
    ];

    const AVAIL_SCHEDULES = ['Full-time', 'On-call', 'Part-time', 'Weekends only'];

    function generateDemoKarnatakaVolunteers() {
        const list = [];
        let seq = 1;

        for (const loc of DEMO_LOCALITY_ALLOCATION) {
            for (let j = 0; j < loc.count; j++) {
                const idx = seq - 1;
                const firstName = FIRST_NAMES[(idx * 7 + j * 3) % FIRST_NAMES.length];
                const lastName = LAST_NAMES[(idx * 5 + j * 11) % LAST_NAMES.length];
                const fullName = `${firstName} ${lastName}`;
                const padded = String(seq).padStart(3, '0');
                const roleProf = ROLE_PROFILES[idx % ROLE_PROFILES.length];
                const org = loc.district === 'Kodagu'
                    ? DEMO_ORGS[idx % 3]
                    : DEMO_ORGS[idx % DEMO_ORGS.length];

                // Realistic availability mix:
                // ~78% Active & Available, ~14% Active & Unavailable, ~8% Inactive
                const mod100 = seq % 25;
                let status = 'Active';
                let isAvailable = true;
                if (mod100 === 0 || mod100 === 13) {
                    status = 'Inactive';
                    isAvailable = false;
                } else if (mod100 === 4 || mod100 === 11 || mod100 === 18) {
                    status = 'Active';
                    isAvailable = false;
                }

                // Small deterministic locality-level offset (~0.3 to 1.5 km) so markers don't overlap identically
                // Explicitly labeled approximate_locality — NEVER exact home address!
                const latJitter = (((idx % 5) - 2) * 0.0042);
                const lonJitter = ((((idx * 3) % 5) - 2) * 0.0045);

                list.push({
                    full_name: fullName,
                    email: `demo.vol.${padded}@demo.reliefx.invalid`,
                    phone: `+91-90000-00${String(100 + seq).slice(-3)}`,
                    organization: org,
                    availability: AVAIL_SCHEDULES[idx % AVAIL_SCHEDULES.length],
                    is_available: isAvailable,
                    max_concurrent_assignments: 2,
                    area: `${loc.locality}, ${loc.district}`,
                    locality: loc.locality,
                    taluk: loc.taluk,
                    district: loc.district,
                    state: loc.state,
                    country: 'India',
                    pin_code: loc.pinCode,
                    latitude: Number((loc.lat + latJitter).toFixed(6)),
                    longitude: Number((loc.lon + lonJitter).toFixed(6)),
                    location_accuracy: 'approximate_locality',
                    location_source: 'demo_locality_centroid',
                    skills: roleProf.skills,
                    specialization: roleProf.specialization,
                    certifications: roleProf.certifications,
                    certification_status: roleProf.certStatus,
                    verification_status: 'Unverified',
                    is_demo: true,
                    demo_label: 'DEMO / SIMULATED',
                    status,
                    emg_name: `Demo Contact ${padded}`,
                    emg_number: `+91-90000-99${String(100 + seq).slice(-3)}`
                });
                seq++;
            }
        }
        return list;
    }

    // -------------------------------------------------------------------------
    // RENDER VOLUNTEER MANAGEMENT DASHBOARD
    // -------------------------------------------------------------------------
    async function loadVolunteerDashboard() {
        const tbody = document.getElementById('volunteers-tbody');
        if (!tbody) return;

        const search = document.getElementById('search-volunteers')?.value.trim() || '';
        const district = activeDistrictFilter || document.getElementById('vm-filter-district')?.value || '';
        const locality = document.getElementById('vm-filter-locality')?.value.trim() || '';
        const skill = document.getElementById('vm-filter-skill')?.value || '';
        const status = document.getElementById('filter-volunteer-status')?.value || '';
        const availability = document.getElementById('filter-volunteer-availability')?.value || '';
        const isAvailable = document.getElementById('vm-filter-ready')?.value || '';
        const verificationStatus = document.getElementById('vm-filter-verification')?.value || '';
        const isDemo = document.getElementById('vm-filter-demo')?.value || '';

        const params = new URLSearchParams();
        if (search) params.set('search', search);
        if (district) params.set('district', district);
        if (locality) params.set('locality', locality);
        if (skill) params.set('skill', skill);
        if (status) params.set('status', status);
        if (availability) params.set('availability', availability);
        if (isAvailable) params.set('isAvailable', isAvailable);
        if (verificationStatus) params.set('verificationStatus', verificationStatus);
        if (isDemo) params.set('isDemo', isDemo);

        try {
            const res = await apiFetch(`/dashboard/agent/volunteers-management?${params.toString()}`);
            if (!res.ok) throw new Error('Failed to load volunteer management dashboard');
            const data = await res.json();
            currentDashboardData = data;
            renderKpis(data.summary);
            renderDistrictBar(data.districtDistribution);
            populateFilterDropdowns(data);
            renderVolunteerRows(data.volunteers);
        } catch (err) {
            tbody.innerHTML = `<tr><td colspan="8" class="text-center text-danger">Error loading volunteers: ${esc(err.message)}</td></tr>`;
        }
    }

    function renderKpis(s = {}) {
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        set('vm-kpi-total', s.totalRegistered ?? 0);
        set('vm-kpi-available', s.availableCount ?? 0);
        set('vm-kpi-unavailable', s.unavailableCount ?? 0);
        set('vm-kpi-verified', s.verifiedCount ?? 0);
        set('vm-kpi-demo', s.demoCount ?? 0);
    }

    function renderDistrictBar(districts = []) {
        const host = document.getElementById('vm-district-distribution');
        if (!host) return;
        if (!districts.length) {
            host.innerHTML = '<span class="text-muted" style="font-size:0.82rem;">No district distribution data yet.</span>';
            return;
        }
        const allBtn = `<button type="button" class="btn btn-sm ${!activeDistrictFilter ? 'btn-primary' : 'btn-outline-secondary'}" data-vm-dist="">All Districts (${currentDashboardData?.summary?.totalRegistered || 0})</button>`;
        const chips = districts.map(d => {
            const active = activeDistrictFilter && activeDistrictFilter.toLowerCase() === d.district.toLowerCase();
            return `<button type="button" class="btn btn-sm ${active ? 'btn-primary' : 'btn-outline-secondary'}" data-vm-dist="${esc(d.district)}" title="${d.available} eligible / ${d.verified} verified / ${d.demo} demo">
                ${esc(d.district)} <span class="mono" style="margin-left:4px; font-weight:700;">${d.total}</span>
                <span style="font-size:0.72rem; opacity:0.85;">(${d.available} avail)</span>
            </button>`;
        }).join('');
        host.innerHTML = allBtn + chips;
        host.querySelectorAll('[data-vm-dist]').forEach(btn => {
            btn.addEventListener('click', () => {
                activeDistrictFilter = btn.getAttribute('data-vm-dist') || '';
                const sel = document.getElementById('vm-filter-district');
                if (sel) sel.value = activeDistrictFilter;
                loadVolunteerDashboard();
            });
        });
    }

    function populateFilterDropdowns(data) {
        const distSel = document.getElementById('vm-filter-district');
        if (distSel) {
            const prev = activeDistrictFilter || distSel.value;
            const opts = (data.districtDistribution || []).map(d => d.district).filter(d => d && d !== 'Unspecified');
            distSel.innerHTML = '<option value="">All Districts</option>' + opts.map(d => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
            distSel.value = prev;
        }
        const skillSel = document.getElementById('vm-filter-skill');
        if (skillSel) {
            const prev = skillSel.value;
            skillSel.innerHTML = '<option value="">All Skills</option>' + (data.skillsCatalog || []).map(s => `<option value="${esc(s.skill_name)}">${esc(s.skill_name)}</option>`).join('');
            skillSel.value = prev;
        }
    }

    function renderVolunteerRows(list = []) {
        const tbody = document.getElementById('volunteers-tbody');
        const countEl = document.getElementById('vm-table-count');
        if (countEl) countEl.textContent = `Showing ${list.length} volunteer profile(s)`;
        if (!tbody) return;

        if (!list.length) {
            tbody.innerHTML = '<tr><td colspan="8" class="text-center text-muted" style="padding:24px;">No volunteers match the selected filters.</td></tr>';
            return;
        }

        tbody.innerHTML = list.map(v => {
            const demoBadge = v.isDemo
                ? '<span class="status-badge badge-medium" style="font-size:0.66rem; margin-left:4px;">DEMO / SIMULATED</span>'
                : '<span class="status-badge badge-verified" style="font-size:0.66rem; margin-left:4px;">REGISTERED</span>';
            const locPrimary = [v.locality, v.district].filter(Boolean).join(', ') || v.area || 'Not specified';
            const locSub = [v.taluk ? `Taluk: ${v.taluk}` : null, v.pinCode ? `PIN ${v.pinCode}` : null].filter(Boolean).join(' · ');
            const coordTag = v.coordinates
                ? `<div class="mono text-muted" style="font-size:0.7rem;">${v.coordinates.latitude.toFixed(4)}, ${v.coordinates.longitude.toFixed(4)} (${esc(v.locationAccuracy)})</div>`
                : '<div class="text-muted" style="font-size:0.7rem;">No coordinates</div>';

            const skillsHtml = v.skills.length
                ? v.skills.slice(0, 3).map(s => `<span class="status-badge badge-unknown" style="font-size:0.68rem; margin:1px 2px 1px 0;">${esc(s)}</span>`).join('') + (v.skills.length > 3 ? `<span class="text-muted" style="font-size:0.7rem;"> +${v.skills.length - 3}</span>` : '')
                : '<span class="text-muted">None</span>';

            const certBadgeCls = v.certificationStatus === 'Verified' ? 'badge-verified' : (v.certificationStatus === 'Pending' ? 'badge-medium' : 'badge-unknown');
            const availBadge = v.isEligible
                ? '<span class="status-badge badge-verified">Available</span>'
                : `<span class="status-badge badge-critical">${esc(v.eligibilityReason)}</span>`;
            const verifBadgeCls = v.verificationStatus === 'Verified' ? 'badge-verified' : (v.verificationStatus === 'Suspended' ? 'badge-critical' : 'badge-medium');

            return `<tr>
                <td class="mono">#${v.volunteerId}</td>
                <td>
                    <div><strong>${esc(v.fullName)}</strong> ${demoBadge}</div>
                    <div class="text-muted" style="font-size:0.74rem;">${esc(v.email)} ${v.phone ? `· ${esc(v.phone)}` : ''}</div>
                    <div class="text-muted" style="font-size:0.72rem;">${esc(v.organization)}</div>
                </td>
                <td>
                    <div><strong>${esc(locPrimary)}</strong></div>
                    ${locSub ? `<div class="text-muted" style="font-size:0.72rem;">${esc(locSub)}</div>` : ''}
                    ${coordTag}
                </td>
                <td>
                    <div>${skillsHtml}</div>
                    <div style="margin-top:4px; font-size:0.72rem;">
                        Cert: <span class="status-badge ${certBadgeCls}" style="font-size:0.66rem;">${esc(v.certificationStatus)}</span>
                    </div>
                </td>
                <td>
                    <div>${availBadge}</div>
                    <div class="text-muted" style="font-size:0.72rem; margin-top:3px;">${esc(v.availability)} · Workload ${v.activeAssignments}/${v.maxConcurrentAssignments}</div>
                </td>
                <td>
                    <div><span class="status-badge ${verifBadgeCls}">${esc(v.verificationStatus)}</span></div>
                    <div class="text-muted" style="font-size:0.72rem; margin-top:3px;">${esc(v.status)}</div>
                </td>
                <td style="white-space:nowrap;">
                    <button type="button" class="btn btn-sm btn-outline-primary" data-vm-view="${v.volunteerId}" title="View full profile"><i class="fas fa-eye"></i></button>
                    <button type="button" class="btn btn-sm btn-outline-secondary" data-vm-edit="${v.volunteerId}" title="Edit volunteer"><i class="fas fa-edit"></i></button>
                    <button type="button" class="btn btn-sm ${v.isAvailable ? 'btn-outline-warning' : 'btn-outline-success'}" data-vm-toggle-avail="${v.volunteerId}" data-cur-avail="${v.isAvailable ? '1' : '0'}" title="${v.isAvailable ? 'Mark Unavailable' : 'Mark Available'}">
                        <i class="fas ${v.isAvailable ? 'fa-pause-circle' : 'fa-check-circle'}"></i>
                    </button>
                    ${v.verificationStatus !== 'Verified'
                        ? `<button type="button" class="btn btn-sm btn-success" data-vm-verify="${v.volunteerId}" title="Verify volunteer"><i class="fas fa-user-check"></i></button>`
                        : ''}
                    ${v.status !== 'Inactive'
                        ? `<button type="button" class="btn btn-sm btn-outline-danger" data-vm-deactivate="${v.volunteerId}" title="Deactivate volunteer"><i class="fas fa-user-slash"></i></button>`
                        : `<button type="button" class="btn btn-sm btn-outline-success" data-vm-activate="${v.volunteerId}" title="Reactivate volunteer"><i class="fas fa-user-plus"></i></button>`}
                </td>
            </tr>`;
        }).join('');

        tbody.querySelectorAll('[data-vm-view]').forEach(b => b.addEventListener('click', () => openViewVolunteerModal(Number(b.getAttribute('data-vm-view')))));
        tbody.querySelectorAll('[data-vm-edit]').forEach(b => b.addEventListener('click', () => openEditVolunteerModal(Number(b.getAttribute('data-vm-edit')))));
        tbody.querySelectorAll('[data-vm-toggle-avail]').forEach(b => b.addEventListener('click', () => quickUpdateVolunteer(Number(b.getAttribute('data-vm-toggle-avail')), { is_available: b.getAttribute('data-cur-avail') !== '1' })));
        tbody.querySelectorAll('[data-vm-verify]').forEach(b => b.addEventListener('click', () => quickUpdateVolunteer(Number(b.getAttribute('data-vm-verify')), { verification_status: 'Verified' })));
        tbody.querySelectorAll('[data-vm-deactivate]').forEach(b => b.addEventListener('click', () => quickUpdateVolunteer(Number(b.getAttribute('data-vm-deactivate')), { status: 'Inactive', is_available: false })));
        tbody.querySelectorAll('[data-vm-activate]').forEach(b => b.addEventListener('click', () => quickUpdateVolunteer(Number(b.getAttribute('data-vm-activate')), { status: 'Active', is_available: true })));
    }

    async function quickUpdateVolunteer(volunteerId, payload) {
        try {
            const res = await apiFetch(`/dashboard/agent/volunteers/${volunteerId}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Update failed');
            notify(`Volunteer #${volunteerId} updated successfully.`);
            await loadVolunteerDashboard();
        } catch (err) {
            notify(err.message, 'error');
        }
    }

    // -------------------------------------------------------------------------
    // BULK ADD DEMO VOLUNTEERS (~100 KARNATAKA PROFILES VIA NORMAL API)
    // -------------------------------------------------------------------------
    async function triggerBulkAddDemoVolunteers() {
        const btn = document.getElementById('vm-bulk-demo-btn');
        const statusEl = document.getElementById('vm-bulk-status');
        const demoBatch = generateDemoKarnatakaVolunteers();

        if (btn) {
            btn.disabled = true;
            btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Creating ${demoBatch.length} Demo Volunteers...`;
        }
        if (statusEl) {
            statusEl.style.display = 'block';
            statusEl.innerHTML = `<i class="fas fa-info-circle"></i> Submitting ${demoBatch.length} synthetic Karnataka DEMO / SIMULATED volunteer profiles via <code>POST /dashboard/agent/volunteers-registry/bulk-import</code>...`;
        }

        try {
            const res = await apiFetch('/dashboard/agent/volunteers-registry/bulk-import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ volunteers: demoBatch })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Bulk demo creation failed');

            const summaryMsg = `Bulk Demo Import Complete: ${data.imported} created, ${data.duplicatesSkipped || 0} duplicates skipped, ${data.failed || 0} failed (out of ${data.submitted || demoBatch.length}).`;
            if (statusEl) {
                statusEl.innerHTML = `<strong><i class="fas fa-check-circle" style="color:var(--cc-success);"></i> ${esc(summaryMsg)}</strong>`;
            }
            notify(summaryMsg);
            await loadVolunteerDashboard();
        } catch (err) {
            if (statusEl) {
                statusEl.innerHTML = `<strong style="color:var(--cc-critical);"><i class="fas fa-exclamation-triangle"></i> ${esc(err.message)}</strong>`;
            }
            notify(err.message, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = `<i class="fas fa-users-cog"></i> Bulk Add Demo Volunteers (${demoBatch.length})`;
            }
        }
    }

    // -------------------------------------------------------------------------
    // MODALS: VIEW, ADD, AND EDIT VOLUNTEER PROFILES
    // -------------------------------------------------------------------------
    function ensureModalHost() {
        let overlay = document.getElementById('vm-modal-overlay');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'vm-modal-overlay';
            overlay.style.cssText = 'display:none; position:fixed; inset:0; background:rgba(15,23,42,0.45); z-index:2500; align-items:center; justify-content:center; padding:18px; overflow-y:auto;';
            overlay.innerHTML = `
                <div style="background:#FFFFFF; border:1px solid #E2E8F0; border-radius:12px; width:100%; max-width:740px; max-height:90vh; overflow-y:auto; box-shadow:0 18px 40px rgba(15,23,42,0.18);">
                    <div style="padding:16px 20px; border-bottom:1px solid #E2E8F0; display:flex; justify-content:space-between; align-items:center;">
                        <h3 id="vm-modal-title" style="margin:0; font-size:1.05rem;">Volunteer Profile</h3>
                        <button type="button" id="vm-modal-close" class="btn btn-sm btn-outline-secondary">&times;</button>
                    </div>
                    <div id="vm-modal-body" style="padding:18px 20px;"></div>
                    <div id="vm-modal-footer" style="padding:12px 20px; border-top:1px solid #E2E8F0; display:flex; justify-content:flex-end; gap:8px;"></div>
                </div>
            `;
            document.body.appendChild(overlay);
            overlay.querySelector('#vm-modal-close').addEventListener('click', closeVmModal);
            overlay.addEventListener('click', (e) => { if (e.target === overlay) closeVmModal(); });
        }
        return overlay;
    }

    function closeVmModal() {
        const overlay = document.getElementById('vm-modal-overlay');
        if (overlay) overlay.style.display = 'none';
    }

    async function openViewVolunteerModal(volunteerId) {
        const overlay = ensureModalHost();
        const titleEl = document.getElementById('vm-modal-title');
        const bodyEl = document.getElementById('vm-modal-body');
        const footEl = document.getElementById('vm-modal-footer');
        titleEl.textContent = `Volunteer Profile #${volunteerId}`;
        bodyEl.innerHTML = '<div class="text-muted">Loading volunteer profile and assignment history...</div>';
        footEl.innerHTML = '<button type="button" class="btn btn-outline-secondary btn-sm" id="vm-m-cancel">Close</button>';
        footEl.querySelector('#vm-m-cancel').onclick = closeVmModal;
        overlay.style.display = 'flex';

        try {
            const res = await apiFetch(`/dashboard/agent/volunteers/${volunteerId}`);
            if (!res.ok) throw new Error('Could not load volunteer details');
            const v = await res.json();

            const reqHist = v.assignments?.requests || [];
            const planHist = v.assignments?.responsePlans || [];
            bodyEl.innerHTML = `
                <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-bottom:14px;">
                    <div>
                        <h4 style="margin:0;">${esc(v.fullName)} ${v.isDemo ? '<span class="status-badge badge-medium">DEMO / SIMULATED</span>' : '<span class="status-badge badge-verified">REGISTERED</span>'}</h4>
                        <div class="text-muted" style="font-size:0.84rem;">${esc(v.email)} · ${esc(v.phone || 'No phone')} · ${esc(v.organization)}</div>
                    </div>
                    <div style="display:flex; gap:6px; align-items:center;">
                        <span class="status-badge ${v.isEligible ? 'badge-verified' : 'badge-critical'}">${v.isEligible ? 'Available & Eligible' : esc(v.eligibilityReason)}</span>
                        <span class="status-badge ${v.verificationStatus === 'Verified' ? 'badge-verified' : 'badge-medium'}">${esc(v.verificationStatus)}</span>
                    </div>
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:14px; font-size:0.84rem;">
                    <div style="padding:12px; border:1px solid #E2E8F0; border-radius:8px; background:#FFFFFF;">
                        <strong>Locality &amp; Coordinates</strong>
                        <div style="margin-top:6px;">Locality: <strong>${esc(v.locality || 'N/A')}</strong></div>
                        <div>Taluk: ${esc(v.taluk || 'N/A')} · District: <strong>${esc(v.district || 'N/A')}</strong></div>
                        <div>State / Country: ${esc(v.state)}, ${esc(v.country)} ${v.pinCode ? `· PIN ${esc(v.pinCode)}` : ''}</div>
                        <div class="mono text-muted" style="margin-top:4px; font-size:0.76rem;">
                            ${v.coordinates ? `Coords: ${v.coordinates.latitude}, ${v.coordinates.longitude} (${esc(v.locationAccuracy)} / ${esc(v.locationSource)})` : 'Coordinates not set'}
                        </div>
                    </div>
                    <div style="padding:12px; border:1px solid #E2E8F0; border-radius:8px; background:#FFFFFF;">
                        <strong>Skills, Certifications &amp; Workload</strong>
                        <div style="margin-top:6px;">Skills: ${v.skills.length ? esc(v.skills.join(', ')) : 'None'}</div>
                        <div>Specialization: ${esc(v.specialization || 'General')}</div>
                        <div>Certifications: ${esc(v.certifications || 'None')} (<strong>${esc(v.certificationStatus)}</strong>)</div>
                        <div>Schedule: ${esc(v.availability)} · Active Assignments: <strong>${v.activeAssignments}/${v.maxConcurrentAssignments}</strong></div>
                        <div>Emergency Contact: ${esc(v.emgName || 'N/A')} (${esc(v.emgNumber || 'N/A')})</div>
                    </div>
                </div>
                <div style="padding:12px; border:1px solid #E2E8F0; border-radius:8px; background:#FFFFFF; font-size:0.82rem;">
                    <strong>Assignment History (${reqHist.length} operational requests, ${planHist.length} response plan actions)</strong>
                    ${reqHist.length === 0 && planHist.length === 0 ? '<div class="text-muted" style="margin-top:6px;">No assignments recorded yet.</div>' : `
                        <ul style="margin:6px 0 0 18px; padding:0;">
                            ${reqHist.slice(0, 5).map(r => `<li>Request #${r.request_id} (${esc(r.resource_name)} · ${esc(r.location || 'N/A')}) — <strong>${esc(r.status)}</strong></li>`).join('')}
                            ${planHist.slice(0, 5).map(p => `<li>Plan #${p.plan_id} (${esc(p.emergency_title)}) — <strong>${esc(p.action_status)}</strong></li>`).join('')}
                        </ul>
                    `}
                </div>
            `;
            footEl.innerHTML = `
                <button type="button" class="btn btn-primary btn-sm" id="vm-m-open-edit"><i class="fas fa-edit"></i> Edit Profile</button>
                <button type="button" class="btn btn-outline-secondary btn-sm" id="vm-m-cancel">Close</button>
            `;
            footEl.querySelector('#vm-m-open-edit').onclick = () => openEditVolunteerModal(volunteerId);
            footEl.querySelector('#vm-m-cancel').onclick = closeVmModal;
        } catch (err) {
            bodyEl.innerHTML = `<div class="text-danger">${esc(err.message)}</div>`;
        }
    }

    function buildVolunteerFormHtml(v = null) {
        const isEdit = Boolean(v);
        const locCatalog = currentDashboardData?.localityReference || DEMO_LOCALITY_ALLOCATION;
        const skillCatalog = (currentDashboardData?.skillsCatalog || []).map(s => s.skill_name);
        const curSkills = new Set((v?.skills || []).map(s => s.toLowerCase()));

        return `
            <form id="vm-volunteer-form" style="display:grid; grid-template-columns:1fr 1fr; gap:12px; font-size:0.85rem;">
                <div class="form-group" style="margin:0;">
                    <label>Full Name *</label>
                    <input type="text" class="form-control" id="vmf-name" value="${esc(v?.fullName || '')}" required>
                </div>
                <div class="form-group" style="margin:0;">
                    <label>Email *</label>
                    <input type="email" class="form-control" id="vmf-email" value="${esc(v?.email || '')}" ${isEdit ? 'disabled' : 'required'}>
                </div>
                <div class="form-group" style="margin:0;">
                    <label>Phone</label>
                    <input type="text" class="form-control" id="vmf-phone" value="${esc(v?.phone || '')}" placeholder="+91-90000-12345">
                </div>
                <div class="form-group" style="margin:0;">
                    <label>Organization</label>
                    <input type="text" class="form-control" id="vmf-org" value="${esc(v?.organization || 'Independent')}">
                </div>

                <div style="grid-column:1 / -1; padding:10px 12px; border:1px solid #E2E8F0; border-radius:8px; background:#F8FAFC;">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:6px;">
                        <strong>Locality &amp; Approximate Coordinates</strong>
                        <select id="vmf-locality-preset" class="form-control" style="width:auto; padding:4px 8px; font-size:0.8rem;">
                            <option value="">Quick-fill Karnataka Locality...</option>
                            ${locCatalog.map((l, idx) => `<option value="${idx}">${esc(l.locality)} (${esc(l.taluk)}, ${esc(l.district)})</option>`).join('')}
                        </select>
                    </div>
                    <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:8px;">
                        <div><label>Locality / Village *</label><input type="text" class="form-control" id="vmf-locality" value="${esc(v?.locality || '')}" placeholder="e.g., Madikeri" required></div>
                        <div><label>Taluk</label><input type="text" class="form-control" id="vmf-taluk" value="${esc(v?.taluk || '')}" placeholder="e.g., Madikeri"></div>
                        <div><label>District *</label><input type="text" class="form-control" id="vmf-district" value="${esc(v?.district || '')}" placeholder="e.g., Kodagu" required></div>
                        <div><label>State</label><input type="text" class="form-control" id="vmf-state" value="${esc(v?.state || 'Karnataka')}"></div>
                        <div><label>Country</label><input type="text" class="form-control" id="vmf-country" value="${esc(v?.country || 'India')}"></div>
                        <div><label>PIN Code</label><input type="text" class="form-control" id="vmf-pin" value="${esc(v?.pinCode || '')}" placeholder="571201"></div>
                        <div><label>Approx Latitude</label><input type="number" step="0.000001" class="form-control" id="vmf-lat" value="${v?.coordinates ? v.coordinates.latitude : ''}" placeholder="12.4244"></div>
                        <div><label>Approx Longitude</label><input type="number" step="0.000001" class="form-control" id="vmf-lon" value="${v?.coordinates ? v.coordinates.longitude : ''}" placeholder="75.7382"></div>
                        <div>
                            <label>Location Accuracy</label>
                            <select class="form-control" id="vmf-loc-acc">
                                ${['approximate_locality', 'taluk_centroid', 'district_centroid', 'admin_verified_point', 'unverified_text'].map(a => `<option value="${a}" ${(v?.locationAccuracy || 'approximate_locality') === a ? 'selected' : ''}>${a}</option>`).join('')}
                            </select>
                        </div>
                    </div>
                </div>

                <div class="form-group" style="margin:0;">
                    <label>Availability Schedule</label>
                    <select class="form-control" id="vmf-avail">
                        ${AVAIL_SCHEDULES.map(s => `<option value="${s}" ${(v?.availability || 'On-call') === s ? 'selected' : ''}>${s}</option>`).join('')}
                    </select>
                </div>
                <div class="form-group" style="margin:0;">
                    <label>Operational Status &amp; Live Readiness</label>
                    <div style="display:flex; gap:8px; align-items:center;">
                        <select class="form-control" id="vmf-status" style="flex:1;">
                            ${['Active', 'Inactive', 'Currently on mission'].map(st => `<option value="${st}" ${(v?.status || 'Active') === st ? 'selected' : ''}>${st}</option>`).join('')}
                        </select>
                        <label style="display:flex; align-items:center; gap:5px; margin:0; white-space:nowrap;">
                            <input type="checkbox" id="vmf-is-avail" ${v ? (v.isAvailable ? 'checked' : '') : 'checked'}> Available Now
                        </label>
                    </div>
                </div>

                <div class="form-group" style="margin:0;">
                    <label>Verification Status</label>
                    <select class="form-control" id="vmf-verif">
                        ${['Unverified', 'Verified', 'Suspended'].map(vs => `<option value="${vs}" ${(v?.verificationStatus || 'Unverified') === vs ? 'selected' : ''}>${vs}</option>`).join('')}
                    </select>
                </div>
                <div class="form-group" style="margin:0;">
                    <label>Certification Status</label>
                    <select class="form-control" id="vmf-cert-status">
                        ${['None', 'Pending', 'Verified', 'Expired'].map(cs => `<option value="${cs}" ${(v?.certificationStatus || 'None') === cs ? 'selected' : ''}>${cs}</option>`).join('')}
                    </select>
                </div>

                <div class="form-group" style="margin:0;">
                    <label>Specialization</label>
                    <input type="text" class="form-control" id="vmf-spec" value="${esc(v?.specialization || '')}" placeholder="e.g., Flood & Water Rescue">
                </div>
                <div class="form-group" style="margin:0;">
                    <label>Certifications</label>
                    <input type="text" class="form-control" id="vmf-certs" value="${esc(v?.certifications || '')}" placeholder="e.g., Red Cross First Aid, SDRF">
                </div>

                <div class="form-group" style="grid-column:1 / -1; margin:0;">
                    <label>Skills (select existing or type comma-separated below)</label>
                    <div style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:6px;">
                        ${skillCatalog.filter(s => s && s.length > 1).map(sk => `
                            <label style="display:inline-flex; align-items:center; gap:4px; padding:3px 8px; border:1px solid #E2E8F0; border-radius:6px; font-size:0.78rem; margin:0; background:#FFFFFF;">
                                <input type="checkbox" class="vmf-skill-cb" value="${esc(sk)}" ${curSkills.has(sk.toLowerCase()) ? 'checked' : ''}> ${esc(sk)}
                            </label>
                        `).join('')}
                    </div>
                    <input type="text" class="form-control" id="vmf-extra-skills" placeholder="Additional skills (comma-separated, optional)">
                </div>

                <div class="form-group" style="margin:0;">
                    <label>Emergency Contact Name *</label>
                    <input type="text" class="form-control" id="vmf-emg-name" value="${esc(v?.emgName || '')}" required>
                </div>
                <div class="form-group" style="margin:0;">
                    <label>Emergency Contact Number *</label>
                    <input type="text" class="form-control" id="vmf-emg-num" value="${esc(v?.emgNumber || '')}" required>
                </div>
            </form>
        `;
    }

    function wireLocalityPreset(locCatalog) {
        const preset = document.getElementById('vmf-locality-preset');
        if (!preset) return;
        preset.addEventListener('change', () => {
            if (preset.value === '') return;
            const loc = locCatalog[Number(preset.value)];
            if (!loc) return;
            document.getElementById('vmf-locality').value = loc.locality;
            document.getElementById('vmf-taluk').value = loc.taluk;
            document.getElementById('vmf-district').value = loc.district;
            document.getElementById('vmf-state').value = loc.state || 'Karnataka';
            document.getElementById('vmf-pin').value = loc.pinCode || '';
            document.getElementById('vmf-lat').value = loc.lat;
            document.getElementById('vmf-lon').value = loc.lon;
            document.getElementById('vmf-loc-acc').value = 'approximate_locality';
        });
    }

    function collectFormPayload() {
        const checkedSkills = Array.from(document.querySelectorAll('.vmf-skill-cb:checked')).map(cb => cb.value);
        const extraSkills = (document.getElementById('vmf-extra-skills')?.value || '').split(',').map(s => s.trim()).filter(Boolean);
        const skills = Array.from(new Set([...checkedSkills, ...extraSkills]));

        const latRaw = document.getElementById('vmf-lat').value.trim();
        const lonRaw = document.getElementById('vmf-lon').value.trim();

        return {
            full_name: document.getElementById('vmf-name').value.trim(),
            email: document.getElementById('vmf-email').value.trim(),
            phone: document.getElementById('vmf-phone').value.trim() || null,
            organization: document.getElementById('vmf-org').value.trim() || 'Independent',
            locality: document.getElementById('vmf-locality').value.trim(),
            taluk: document.getElementById('vmf-taluk').value.trim() || null,
            district: document.getElementById('vmf-district').value.trim(),
            state: document.getElementById('vmf-state').value.trim() || 'Karnataka',
            country: document.getElementById('vmf-country').value.trim() || 'India',
            pin_code: document.getElementById('vmf-pin').value.trim() || null,
            latitude: latRaw !== '' ? Number(latRaw) : null,
            longitude: lonRaw !== '' ? Number(lonRaw) : null,
            location_accuracy: document.getElementById('vmf-loc-acc').value,
            location_source: 'admin_entry',
            availability: document.getElementById('vmf-avail').value,
            status: document.getElementById('vmf-status').value,
            is_available: document.getElementById('vmf-is-avail').checked,
            verification_status: document.getElementById('vmf-verif').value,
            certification_status: document.getElementById('vmf-cert-status').value,
            specialization: document.getElementById('vmf-spec').value.trim() || null,
            certifications: document.getElementById('vmf-certs').value.trim() || null,
            skills,
            emg_name: document.getElementById('vmf-emg-name').value.trim(),
            emg_number: document.getElementById('vmf-emg-num').value.trim()
        };
    }

    function openAddVolunteerModal() {
        const overlay = ensureModalHost();
        const locCatalog = currentDashboardData?.localityReference || DEMO_LOCALITY_ALLOCATION;
        document.getElementById('vm-modal-title').textContent = 'Add Individual Volunteer (Locality-Aware)';
        document.getElementById('vm-modal-body').innerHTML = buildVolunteerFormHtml(null);
        document.getElementById('vm-modal-footer').innerHTML = `
            <button type="button" class="btn btn-outline-secondary btn-sm" id="vm-m-cancel">Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" id="vm-m-save"><i class="fas fa-save"></i> Create Volunteer</button>
        `;
        wireLocalityPreset(locCatalog);
        document.getElementById('vm-m-cancel').onclick = closeVmModal;
        document.getElementById('vm-m-save').onclick = async () => {
            const form = document.getElementById('vm-volunteer-form');
            if (!form.reportValidity()) return;
            const payload = collectFormPayload();
            try {
                const res = await apiFetch('/dashboard/agent/volunteers', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(data.error || 'Failed to create volunteer');
                notify(`Volunteer #${data.volunteerId} (${data.fullName}) created in ${data.locality || ''}, ${data.district || ''}.`);
                closeVmModal();
                await loadVolunteerDashboard();
            } catch (err) {
                notify(err.message, 'error');
            }
        };
        overlay.style.display = 'flex';
    }

    async function openEditVolunteerModal(volunteerId) {
        const overlay = ensureModalHost();
        const locCatalog = currentDashboardData?.localityReference || DEMO_LOCALITY_ALLOCATION;
        document.getElementById('vm-modal-title').textContent = `Edit Volunteer #${volunteerId}`;
        document.getElementById('vm-modal-body').innerHTML = '<div class="text-muted">Loading volunteer profile...</div>';
        overlay.style.display = 'flex';

        try {
            const res = await apiFetch(`/dashboard/agent/volunteers/${volunteerId}`);
            if (!res.ok) throw new Error('Volunteer not found');
            const v = await res.json();
            document.getElementById('vm-modal-body').innerHTML = buildVolunteerFormHtml(v);
            document.getElementById('vm-modal-footer').innerHTML = `
                <button type="button" class="btn btn-outline-secondary btn-sm" id="vm-m-cancel">Cancel</button>
                <button type="button" class="btn btn-primary btn-sm" id="vm-m-save"><i class="fas fa-save"></i> Save Changes</button>
            `;
            wireLocalityPreset(locCatalog);
            document.getElementById('vm-m-cancel').onclick = closeVmModal;
            document.getElementById('vm-m-save').onclick = async () => {
                const form = document.getElementById('vm-volunteer-form');
                if (!form.reportValidity()) return;
                const payload = collectFormPayload();
                try {
                    const r2 = await apiFetch(`/dashboard/agent/volunteers/${volunteerId}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload)
                    });
                    const d2 = await r2.json().catch(() => ({}));
                    if (!r2.ok) throw new Error(d2.error || 'Update failed');
                    notify(`Volunteer #${volunteerId} updated.`);
                    closeVmModal();
                    await loadVolunteerDashboard();
                } catch (err) {
                    notify(err.message, 'error');
                }
            };
        } catch (err) {
            document.getElementById('vm-modal-body').innerHTML = `<div class="text-danger">${esc(err.message)}</div>`;
        }
    }

    async function triggerSyncVolunteersToMongo() {
        const btn = document.getElementById('vm-sync-mongo-btn');
        if (btn) btn.disabled = true;
        try {
            const res = await apiFetch('/dashboard/agent/volunteers/sync-mongo', { method: 'POST' });
            const d = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(d.error || 'Sync failed');
            notify(d.message || `Synced ${d.synced || 0} volunteer locations`);
        } catch (err) {
            notify(err.message, 'error');
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    // -------------------------------------------------------------------------
    // BOOTSTRAP & EVENT WIRING
    // -------------------------------------------------------------------------
    function debounce(fn, ms) {
        let t;
        return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
    }

    function initVolunteerManagement() {
        const debouncedLoad = debounce(loadVolunteerDashboard, 250);
        document.getElementById('search-volunteers')?.addEventListener('input', debouncedLoad);
        document.getElementById('vm-filter-locality')?.addEventListener('input', debouncedLoad);
        document.getElementById('vm-filter-district')?.addEventListener('change', (e) => {
            activeDistrictFilter = e.target.value;
            loadVolunteerDashboard();
        });
        ['vm-filter-skill', 'filter-volunteer-status', 'filter-volunteer-availability', 'vm-filter-ready', 'vm-filter-verification', 'vm-filter-demo'].forEach(id => {
            document.getElementById(id)?.addEventListener('change', loadVolunteerDashboard);
        });

        // Override the primary Add Volunteer button cleanly
        const addBtn = document.getElementById('add-volunteer-btn');
        if (addBtn) {
            const cloned = addBtn.cloneNode(true);
            addBtn.parentNode.replaceChild(cloned, addBtn);
            cloned.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                openAddVolunteerModal();
            });
        }

        document.getElementById('vm-bulk-demo-btn')?.addEventListener('click', triggerBulkAddDemoVolunteers);
        document.getElementById('vm-sync-mongo-btn')?.addEventListener('click', triggerSyncVolunteersToMongo);

        // Reload whenever user navigates to the Volunteers tab
        document.querySelectorAll('.menu-item[data-tab="volunteers"]').forEach(el => {
            el.addEventListener('click', () => setTimeout(loadVolunteerDashboard, 60));
        });

        // Also expose global hook so inline dashboard navigation calls the upgraded loader
        window.loadVolunteers = loadVolunteerDashboard;
        window.ReliefXVolunteerMgmt = {
            loadVolunteerDashboard,
            generateDemoKarnatakaVolunteers,
            triggerBulkAddDemoVolunteers,
            openAddVolunteerModal
        };
    }

    document.addEventListener('DOMContentLoaded', initVolunteerManagement);
})();
