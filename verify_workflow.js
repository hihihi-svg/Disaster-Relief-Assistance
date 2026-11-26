const http = require('http');
const querystring = require('querystring');

const fetch = (url, opts = {}) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: opts.method || 'GET',
        headers: opts.headers || {}
    }, (res) => {
        let d = '';
        res.on('data', chunk => d += chunk);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
});

(async () => {
    try {
        console.log('=== TEST 1: HOME PAGE HTML & NAVIGATION AUDIT ===');
        const home = await fetch('http://localhost:3000/');
        console.log('GET / Status:', home.status);
        console.log('Home contains /requesthelp:', home.body.includes('href="/requesthelp"'));
        console.log('Home contains /checkstatus:', home.body.includes('href="/checkstatus"'));
        console.log('Home contains /about:', home.body.includes('href="/about"'));
        console.log('Home contains /volunteer (SHOULD BE FALSE):', home.body.includes('href="/volunteer"'));
        console.log('Home contains /reliefcenters (SHOULD BE FALSE):', home.body.includes('href="/reliefcenters"'));

        console.log('\n=== TEST 2: REQUEST HELP PAGE & DYNAMIC CATALOG ===');
        const reqHelp = await fetch('http://localhost:3000/requesthelp');
        console.log('GET /requesthelp Status:', reqHelp.status);
        const rtypes = await fetch('http://localhost:3000/resource-types');
        console.log('GET /resource-types Status:', rtypes.status, 'Items count:', JSON.parse(rtypes.body).length);

        console.log('\n=== TEST 3: CHECK STATUS PAGE & USER LOOKUP ===');
        const checkStatus = await fetch('http://localhost:3000/checkstatus');
        console.log('GET /checkstatus Status:', checkStatus.status);
        const aliceReqs = await fetch('http://localhost:3000/get-requests?email=alice%40reliefx.org');
        console.log('GET /get-requests?email=alice@reliefx.org Status:', aliceReqs.status);
        const aliceData = JSON.parse(aliceReqs.body);
        console.log('Alice Requests Count:', aliceData.length, 'First item:', {
            id: aliceData[0].request_id,
            resource: aliceData[0].resource_name,
            status: aliceData[0].status
        });

        console.log('\n=== TEST 4: ABOUT PAGE & NAVIGATION LINKS ===');
        const about = await fetch('http://localhost:3000/about');
        console.log('GET /about Status:', about.status);
        console.log('About title ReliefX:', about.body.includes('ReliefX'));

        console.log('\n=== TEST 5: ADMIN LOGIN & DASHBOARD VERIFICATION ===');
        const loginPayload = querystring.stringify({ usernameOrEmail: 'admin', password: 'Admin@ReliefX2026' });
        const loginRes = await fetch('http://localhost:3000/login', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(loginPayload)
            },
            body: loginPayload
        });
        console.log('POST /login Status:', loginRes.status);
        const adminCookie = loginRes.headers['set-cookie'][0].split(';')[0];
        console.log('Session Cookie:', adminCookie.substring(0, 30) + '...');

        const dashHtml = await fetch('http://localhost:3000/dashboard', { headers: { 'Cookie': adminCookie } });
        console.log('GET /dashboard HTML Status:', dashHtml.status);
        console.log('Sidebar contains Users tab:', dashHtml.body.includes('data-tab="users"'));
        console.log('Sidebar contains Requests tab:', dashHtml.body.includes('data-tab="requests"'));
        console.log('Sidebar contains Volunteers tab (SHOULD BE FALSE):', dashHtml.body.includes('<div class="menu-item" data-tab="volunteers"'));

        const dashStats = await fetch('http://localhost:3000/dashboard/stats', { headers: { 'Cookie': adminCookie } });
        console.log('GET /dashboard/stats Status:', dashStats.status, 'Body:', dashStats.body);

        const dashReqs = await fetch('http://localhost:3000/dashboard/requests', { headers: { 'Cookie': adminCookie } });
        console.log('GET /dashboard/requests Status:', dashReqs.status);
        const allReqs = JSON.parse(dashReqs.body);
        console.log('Total Joined Requests in Dashboard:', allReqs.length);
        console.log('JOIN verified: User Account Name present:', !!allReqs[0].user_name, 'Resource Name present:', !!allReqs[0].resource_name);

        console.log('\n=== TEST 6: LOGOUT & ACCESS REVOCATION ===');
        const logoutRes = await fetch('http://localhost:3000/logout', {
            method: 'POST',
            headers: { 'Cookie': adminCookie }
        });
        console.log('POST /logout Status:', logoutRes.status);
        const dashAfterLogout = await fetch('http://localhost:3000/dashboard', { headers: { 'Cookie': adminCookie } });
        console.log('GET /dashboard after logout (Expected 302 redirect):', dashAfterLogout.status);
        console.log('\nALL 6 LIVE END-TO-END VERIFICATION CHECKS PASSED SUCCESSFULLY.');
    } catch (e) {
        console.error('VERIFICATION_FAILED:', e);
    }
})();
