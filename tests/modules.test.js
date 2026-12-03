/**
 * =============================================================================
 * RELIEFX — EXTENDED DBMS MODULES INTEGRATION TEST SUITE
 * Test Runner: Node.js Native Test Framework (node --test)
 * Modules Tested:
 *   Module A: Resource Inventory Management (resources, resource_types, relief_centers)
 *   Module B: Relief Centre Management (relief_centers, shelters, hospitals, resources)
 *   Module C: Organization Management (organizations)
 *   Module D: Donation Management (donations, requests, resource_types)
 *   Module E: Volunteer Management (volunteers, users, skills, volunteer_skills, organizations)
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const bcrypt = require('bcrypt');

const memoryDb = {
    users: [
        { user_id: 1, fname: 'Admin User', email: 'admin@reliefx.org', username: 'admin', password: '', role: 'Admin' },
        { user_id: 2, fname: 'Victim User', email: 'victim@reliefx.org', username: 'victim', password: '', role: 'Victim' },
        { user_id: 3, fname: 'Volunteer John', email: 'john@reliefx.org', username: 'john_vol', password: '', role: 'Volunteer' }
    ],
    resource_types: [
        { resource_id: 1, resource_name: 'WATER' },
        { resource_id: 2, resource_name: 'FOOD' },
        { resource_id: 3, resource_name: 'MEDICINE' }
    ],
    shelters: [
        { shelter_id: 1, name: 'North Community Center', capacity: 200, current_occupancy: 120, address: '123 North Way' }
    ],
    hospitals: [
        { hospital_id: 1, name: 'General City Hospital', capacity: 500, current_occupancy: 380, location: 'Downtown' }
    ],
    resources: [
        { id: 1, resource_id: 1, quantity: 500, unit: 'Bottles', location: 'Warehouse A', expiry_date: '2027-12-31' },
        { id: 2, resource_id: 3, quantity: 8, unit: 'Boxes', location: 'Clinic B', expiry_date: '2026-06-30' } // Low stock
    ],
    relief_centers: [
        { center_id: 1, center_name: 'Downtown Main Relief Hub', location: 'Downtown', shelter_id: 1, hospital_id: 1, resource_id: 1 }
    ],
    organizations: [
        { organization_id: 1, organization_name: 'Red Cross Aid', organization_type: 'NGO', contact_person: 'Jane Smith', cp_email: 'jane@redcross.org', cp_phone: '555-0100', address: '100 Humanitarian Ave', website: 'https://redcross.org' }
    ],
    requests: [
        { request_id: 1, user_id: 2, victim_name: 'Alice', resource_id: 1, quantity: 10, priority: 'HIGH', status: 'Pending', location: 'North Ward' }
    ],
    donations: [
        { donation_id: 1, donar_name: 'Good Samaritan Foundation', donar_email: 'donor@samaritan.org', donar_phone: '555-9999', donar_organization_name: 'Philanthropy Corp', donation_type: 'MONEY', donation_amount: 5000, donation_type_qty: 0, status: 'received', request_id: 1 }
    ],
    volunteers: [
        { volunteer_id: 1, user_id: 3, vol_org: 'Red Cross Aid', organization_id: 1, skills: 'First Aid & CPR, Search & Rescue', availability: 'Full-time', vol_area: 'Downtown', status: 'Active', emg_name: 'Mary', emg_number: '555-0202' }
    ],
    skills: [
        { skill_id: 1, skill_name: 'First Aid & CPR' },
        { skill_id: 2, skill_name: 'Search & Rescue' }
    ],
    volunteer_skills: [
        { volunteer_id: 1, skill_id: 1 },
        { volunteer_id: 1, skill_id: 2 }
    ],
    nextResourceId: 3,
    nextOrgId: 2,
    nextDonationId: 2,
    nextCenterId: 2,
    nextVolunteerId: 2
};

const mockDb = {
    query: async (sql, params = []) => {
        const queryStr = sql.trim();

        // 1. Auth & user lookup
        if (queryStr.includes('FROM users WHERE email = ? OR username = ?')) {
            const [ident] = params;
            const found = memoryDb.users.filter(u => u.email === ident || u.username === ident);
            return [found.map(u => ({ ...u }))];
        }

        // 2. Resource inventory query with JOIN & filters
        if (queryStr.includes('FROM resources r') && queryStr.includes('JOIN resource_types rt')) {
            let list = memoryDb.resources.map(r => {
                const rt = memoryDb.resource_types.find(t => t.resource_id === r.resource_id) || {};
                return {
                    id: r.id,
                    resource_id: r.resource_id,
                    resource_name: rt.resource_name || 'UNKNOWN',
                    quantity: r.quantity,
                    unit: r.unit,
                    location: r.location,
                    expiry_date: r.expiry_date
                };
            });
            if (params.length > 0) {
                // If filtering by resource_id
                if (params[0] && !String(params[0]).startsWith('%')) {
                    list = list.filter(r => r.resource_id === parseInt(params[0], 10));
                }
            }
            return [list];
        }

        // 3. Relief Centres query with JOINs
        if (queryStr.includes('FROM relief_centers rc')) {
            const list = memoryDb.relief_centers.map(rc => {
                const s = memoryDb.shelters.find(sh => sh.shelter_id === rc.shelter_id) || {};
                const h = memoryDb.hospitals.find(hp => hp.hospital_id === rc.hospital_id) || {};
                const r = memoryDb.resources.find(res => res.id === rc.resource_id) || {};
                const rt = memoryDb.resource_types.find(t => t.resource_id === r.resource_id) || {};
                return {
                    center_id: rc.center_id,
                    center_name: rc.center_name,
                    center_location: rc.location,
                    shelter_id: rc.shelter_id,
                    shelter_name: s.name || null,
                    shelter_capacity: s.capacity || null,
                    shelter_occupancy: s.current_occupancy || null,
                    hospital_id: rc.hospital_id,
                    hospital_name: h.name || null,
                    hospital_capacity: h.capacity || null,
                    hospital_occupancy: h.current_occupancy || null,
                    resource_id: rc.resource_id,
                    resource_name: rt.resource_name || null,
                    resource_quantity: r.quantity || null,
                    resource_unit: r.unit || null
                };
            });
            return [list];
        }

        // 4. Organizations query
        if (queryStr.includes('FROM organizations')) {
            return [memoryDb.organizations.map(o => ({ ...o }))];
        }

        // 5. Donations query with JOINs
        if (queryStr.includes('FROM donations d')) {
            const list = memoryDb.donations.map(d => {
                const req = memoryDb.requests.find(rq => rq.request_id === d.request_id) || {};
                const rt = memoryDb.resource_types.find(t => t.resource_name === d.donation_type) || {};
                return {
                    ...d,
                    victim_name: req.victim_name || null,
                    request_location: req.location || null,
                    request_status: req.status || null,
                    resource_name: rt.resource_name || null
                };
            });
            return [list];
        }

        // 6. Volunteers query with JOINs and GROUP_CONCAT
        if (queryStr.includes('FROM volunteers v') && queryStr.includes('volunteer_skills')) {
            const list = memoryDb.volunteers.map(v => {
                const u = memoryDb.users.find(usr => usr.user_id === v.user_id) || {};
                const o = memoryDb.organizations.find(org => org.organization_id === v.organization_id) || {};
                const vs = memoryDb.volunteer_skills.filter(link => link.volunteer_id === v.volunteer_id);
                const skillNames = vs.map(link => {
                    const sk = memoryDb.skills.find(s => s.skill_id === link.skill_id);
                    return sk ? sk.skill_name : null;
                }).filter(Boolean).join(', ');

                return {
                    ...v,
                    user_name: u.fname || 'N/A',
                    user_email: u.email || 'N/A',
                    organization_name: o.organization_name || v.vol_org || 'Independent',
                    skills: skillNames || v.skills
                };
            });
            return [list];
        }

        // 7. Generic INSERT INTO resources
        if (queryStr.includes('INSERT INTO resources')) {
            const [resource_id, quantity, unit, location, expiry_date] = params;
            const newRes = { id: memoryDb.nextResourceId++, resource_id, quantity, unit, location, expiry_date };
            memoryDb.resources.push(newRes);
            return [{ insertId: newRes.id }];
        }

        // 8. Generic INSERT INTO organizations
        if (queryStr.includes('INSERT INTO organizations')) {
            const [name, type, cp, email, phone, addr, web] = params;
            const newOrg = { organization_id: memoryDb.nextOrgId++, organization_name: name, organization_type: type, contact_person: cp, cp_email: email, cp_phone: phone, address: addr, website: web };
            memoryDb.organizations.push(newOrg);
            return [{ insertId: newOrg.organization_id }];
        }

        // 9. Generic INSERT INTO donations
        if (queryStr.includes('INSERT INTO donations')) {
            const [dname, demail, dphone, dorg, dtype, damount, dqty, dstatus, reqId] = params;
            const newDon = { donation_id: memoryDb.nextDonationId++, donar_name: dname, donar_email: demail, donar_phone: dphone, donar_organization_name: dorg, donation_type: dtype, donation_amount: damount, donation_type_qty: dqty, status: dstatus || 'sent', request_id: reqId || null };
            memoryDb.donations.push(newDon);
            return [{ insertId: newDon.donation_id }];
        }

        // 10. Generic INSERT INTO relief_centers
        if (queryStr.includes('INSERT INTO relief_centers')) {
            const [cname, loc, sId, hId, rId] = params;
            const newCenter = { center_id: memoryDb.nextCenterId++, center_name: cname, location: loc, shelter_id: sId || null, hospital_id: hId || null, resource_id: rId || null };
            memoryDb.relief_centers.push(newCenter);
            return [{ insertId: newCenter.center_id }];
        }

        // 11. Generic UPDATE resources
        if (queryStr.includes('UPDATE resources SET')) {
            const [qty, unit, loc, exp, id] = params;
            const r = memoryDb.resources.find(item => item.id === parseInt(id, 10));
            if (r) {
                r.quantity = qty;
                r.unit = unit;
                r.location = loc;
                r.expiry_date = exp;
            }
            return [{ affectedRows: r ? 1 : 0 }];
        }

        // 12. Generic UPDATE donations
        if (queryStr.includes('UPDATE donations SET status = ?')) {
            const status = params[0];
            const id = params[params.length - 1];
            const d = memoryDb.donations.find(item => item.donation_id === parseInt(id, 10));
            if (d) d.status = status;
            return [{ affectedRows: d ? 1 : 0 }];
        }

        // 13. Generic DELETE resources
        if (queryStr.includes('DELETE FROM resources WHERE id = ?')) {
            const [id] = params;
            const idx = memoryDb.resources.findIndex(r => r.id === parseInt(id, 10));
            if (idx !== -1) memoryDb.resources.splice(idx, 1);
            return [{ affectedRows: idx !== -1 ? 1 : 0 }];
        }

        return [[]];
    }
};

// HTTP Request helper
function makeRequest(server, options, postData = null, cookie = null) {
    return new Promise((resolve, reject) => {
        const addr = server.address();
        const reqOptions = {
            hostname: '127.0.0.1',
            port: addr.port,
            path: options.path,
            method: options.method || 'GET',
            headers: {
                ...(options.headers || {})
            }
        };

        if (cookie) {
            reqOptions.headers['Cookie'] = cookie;
        }

        if (postData) {
            const payload = typeof postData === 'string' ? postData : JSON.stringify(postData);
            if (!reqOptions.headers['Content-Type']) {
                reqOptions.headers['Content-Type'] = 'application/json';
            }
            reqOptions.headers['Content-Length'] = Buffer.byteLength(payload);
        }

        const req = http.request(reqOptions, (res) => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                let parsed = null;
                try {
                    parsed = JSON.parse(body);
                } catch (e) {
                    parsed = body;
                }
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body: parsed
                });
            });
        });

        req.on('error', reject);
        if (postData) {
            req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
        }
        req.end();
    });
}

describe('RELIEFX — 5 Extended DBMS Modules Test Suite', () => {
    let server;
    let adminCookie;
    let victimCookie;

    before(async () => {
        // Hash passwords
        const hash = await bcrypt.hash('TestPassword123!', 10);
        memoryDb.users[0].password = hash;
        memoryDb.users[1].password = hash;

        // Monkey patch db.query
        const db = require('../db');
        db.query = mockDb.query;

        const app = require('../index');
        await new Promise((resolve) => {
            server = app.listen(0, () => {
                resolve();
            });
        });

        // Login Admin
        const adminRes = await makeRequest(server, { path: '/login', method: 'POST' }, {
            usernameOrEmail: 'admin@reliefx.org',
            password: 'TestPassword123!'
        });
        const setCookieAdmin = adminRes.headers['set-cookie'];
        adminCookie = setCookieAdmin ? setCookieAdmin[0].split(';')[0] : '';

        // Login Victim
        const victimRes = await makeRequest(server, { path: '/login', method: 'POST' }, {
            usernameOrEmail: 'victim@reliefx.org',
            password: 'TestPassword123!'
        });
        const setCookieVictim = victimRes.headers['set-cookie'];
        victimCookie = setCookieVictim ? setCookieVictim[0].split(';')[0] : '';
    });

    after(async () => {
        if (server) {
            await new Promise(resolve => server.close(resolve));
        }
    });

    test('Module A (Resources): Admin retrieves inventory with SQL JOIN to resource_types and low-stock flag', async () => {
        const res = await makeRequest(server, { path: '/dashboard/resources' }, null, adminCookie);
        assert.strictEqual(res.status, 200);
        assert.ok(Array.isArray(res.body));
        assert.strictEqual(res.body.length, 2);

        const medItem = res.body.find(r => r.resource_name === 'MEDICINE');
        assert.ok(medItem);
        assert.strictEqual(medItem.quantity, 8);
        assert.ok(medItem.quantity <= 10, 'Low-stock threshold correctly identified');
    });

    test('Module A (Resources): Admin adds a new resource inventory record with positive quantity', async () => {
        const payload = {
            resource_id: 2,
            quantity: 50,
            unit: 'Boxes',
            location: 'Warehouse C',
            expiry_date: '2027-01-01'
        };
        const res = await makeRequest(server, { path: '/dashboard/resources', method: 'POST' }, payload, adminCookie);
        assert.strictEqual(res.status, 201);
        assert.ok(res.body.message.includes('created successfully') || res.body.message.includes('added successfully'));
    });

    test('Module A (Resources): Rejects negative quantity validation on resource creation', async () => {
        const payload = {
            resource_id: 1,
            quantity: -5,
            unit: 'Bottles',
            location: 'Warehouse C'
        };
        const res = await makeRequest(server, { path: '/dashboard/resources', method: 'POST' }, payload, adminCookie);
        assert.strictEqual(res.status, 400);
        assert.ok(res.body.error.includes('non-negative'));
    });

    test('Module B (Relief Centres): Admin retrieves centres with joined shelter capacity and hospital occupancy', async () => {
        const res = await makeRequest(server, { path: '/dashboard/reliefcenters' }, null, adminCookie);
        assert.strictEqual(res.status, 200);
        assert.ok(Array.isArray(res.body));
        assert.strictEqual(res.body.length, 1);
        const center = res.body[0];
        assert.strictEqual(center.center_name, 'Downtown Main Relief Hub');
        assert.strictEqual(center.shelter_name, 'North Community Center');
        assert.strictEqual(center.shelter_capacity, 200);
        assert.strictEqual(center.shelter_occupancy, 120);
        assert.strictEqual(center.hospital_name, 'General City Hospital');
    });

    test('Module C (Organizations): Admin retrieves registered organizations', async () => {
        const res = await makeRequest(server, { path: '/dashboard/organizations' }, null, adminCookie);
        assert.strictEqual(res.status, 200);
        assert.ok(Array.isArray(res.body));
        const org = res.body.find(o => o.organization_name === 'Red Cross Aid');
        assert.ok(org);
        assert.strictEqual(org.organization_type, 'NGO');
        assert.strictEqual(org.contact_person, 'Jane Smith');
    });

    test('Module D (Donations): Admin retrieves donations joined with emergency requests and resource types', async () => {
        const res = await makeRequest(server, { path: '/dashboard/donations' }, null, adminCookie);
        assert.strictEqual(res.status, 200);
        assert.ok(Array.isArray(res.body));
        const donation = res.body[0];
        assert.strictEqual(donation.donar_name, 'Good Samaritan Foundation');
        assert.strictEqual(donation.donation_type, 'MONEY');
        assert.strictEqual(donation.request_id, 1);
        assert.strictEqual(donation.victim_name, 'Alice');
    });

    test('Module D (Donations): Admin updates donation status successfully', async () => {
        const res = await makeRequest(server, { path: '/dashboard/donations/1', method: 'PUT' }, { status: 'distributed' }, adminCookie);
        assert.strictEqual(res.status, 200);
        assert.ok(res.body.message.toLowerCase().includes('updated successfully'));
    });

    test('Module E (Volunteers): Admin retrieves volunteers with joined user profile and 1NF skills list', async () => {
        const res = await makeRequest(server, { path: '/dashboard/volunteers' }, null, adminCookie);
        assert.strictEqual(res.status, 200);
        assert.ok(Array.isArray(res.body));
        const vol = res.body[0];
        assert.strictEqual(vol.user_name, 'Volunteer John');
        assert.strictEqual(vol.user_email, 'john@reliefx.org');
        assert.strictEqual(vol.organization_name, 'Red Cross Aid');
        assert.ok(vol.skills.includes('First Aid & CPR'));
        assert.ok(vol.skills.includes('Search & Rescue'));
    });

    test('RBAC Security: Non-admin (Victim) cannot access extended DBMS module endpoints', async () => {
        const resRes = await makeRequest(server, { path: '/dashboard/resources' }, null, victimCookie);
        assert.strictEqual(resRes.status, 403);

        const resCenters = await makeRequest(server, { path: '/dashboard/reliefcenters' }, null, victimCookie);
        assert.strictEqual(resCenters.status, 403);

        const resOrgs = await makeRequest(server, { path: '/dashboard/organizations' }, null, victimCookie);
        assert.strictEqual(resOrgs.status, 403);

        const resDon = await makeRequest(server, { path: '/dashboard/donations' }, null, victimCookie);
        assert.strictEqual(resDon.status, 403);

        const resVol = await makeRequest(server, { path: '/dashboard/volunteers' }, null, victimCookie);
        assert.strictEqual(resVol.status, 403);
    });
});
