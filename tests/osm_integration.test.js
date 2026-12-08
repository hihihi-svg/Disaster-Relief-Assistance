/**
 * =============================================================================
 * RELIEFX — OPENSTREETMAP INTEGRATION REGRESSION & COMPLIANCE TESTS
 * Verifies:
 *   1. Bounding-box Overpass nwr query builder (primary + lightweight fallback)
 *   2. GeoJSON Point, Polygon & MultiPolygon coordinate extraction
 *   3. Configurable Overpass endpoint ordering (OVERPASS_API_URLS / OVERPASS_API_URL)
 *   4. Multi-mirror Overpass failover (HTTP 502/504 backoff + HTTP 200 XHTML error handling)
 *   5. Node / Way / Relation coordinate extraction + Haversine radius post-filtering
 *   6. Overpass 10-minute response cache compliance (no redundant API requests)
 *   7. Graceful failure messaging when all Overpass endpoints are unavailable
 *   8. Official OSM tile URL, attribution & Null Island (0,0) guard checks
 * =============================================================================
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const facilityService = require('../services/facilityDiscoveryService');

describe('OpenStreetMap Integration & Overpass Service', () => {
    const origUrl = process.env.OVERPASS_API_URL;
    const origUrls = process.env.OVERPASS_API_URLS;

    beforeEach(() => {
        facilityService.clearFacilityCache();
        delete process.env.OVERPASS_API_URL;
        delete process.env.OVERPASS_API_URLS;
    });

    afterEach(() => {
        if (origUrl === undefined) delete process.env.OVERPASS_API_URL;
        else process.env.OVERPASS_API_URL = origUrl;
        if (origUrls === undefined) delete process.env.OVERPASS_API_URLS;
        else process.env.OVERPASS_API_URLS = origUrls;
    });

    test('buildOverpassQuery builds bounded nwr queries for primary and lightweight modes', () => {
        const primary = facilityService.buildOverpassQuery(12.9716, 77.5946, 3000, false);
        assert.match(primary, /^\[out:json\]\[timeout:15\];nwr\["amenity"~"\^\(hospital\|clinic\|shelter\|community_centre\)\$"\]\([\d.,-]+\);out center 40;$/);

        const lightweight = facilityService.buildOverpassQuery(12.9716, 77.5946, 3000, true);
        assert.match(lightweight, /^\[out:json\]\[timeout:15\];nwr\["amenity"="hospital"\]\([\d.,-]+\);out center 25;$/);
    });

    test('extractGeoJsonPoint supports Point, Polygon, and MultiPolygon geometries', () => {
        const pt = facilityService.extractGeoJsonPoint({ type: 'Point', coordinates: [77.5738, 12.9634] });
        assert.strictEqual(pt.lat, 12.9634);
        assert.strictEqual(pt.lon, 77.5738);

        const poly = facilityService.extractGeoJsonPoint({
            type: 'Polygon',
            coordinates: [[[77.57, 12.96], [77.58, 12.96], [77.58, 12.97], [77.57, 12.97]]]
        });
        assert.strictEqual(poly.lat, 12.965);
        assert.strictEqual(poly.lon, 77.575);

        const multi = facilityService.extractGeoJsonPoint({
            type: 'MultiPolygon',
            coordinates: [[[[77.59, 12.97], [77.61, 12.97], [77.61, 12.99], [77.59, 12.99]]]]
        });
        assert.strictEqual(multi.lat, 12.98);
        assert.strictEqual(multi.lon, 77.6);

        const invalid = facilityService.extractGeoJsonPoint({ type: 'LineString', coordinates: [] });
        assert.strictEqual(invalid.lat, null);
        assert.strictEqual(invalid.lon, null);
    });

    test('getConfiguredOverpassEndpoints prioritizes custom env URLs without duplicates', () => {
        process.env.OVERPASS_API_URLS = 'https://custom-mirror.example/api/interpreter, https://overpass-api.de/api/interpreter';
        process.env.OVERPASS_API_URL = 'https://single-override.example/api/interpreter';
        const endpoints = facilityService.getConfiguredOverpassEndpoints();
        assert.strictEqual(endpoints[0], 'https://custom-mirror.example/api/interpreter');
        assert.strictEqual(endpoints[1], 'https://overpass-api.de/api/interpreter');
        assert.strictEqual(endpoints[2], 'https://single-override.example/api/interpreter');
        assert.strictEqual(new Set(endpoints).size, endpoints.length);
    });

    test('fetchOsmFacilitiesOverpass handles XHTML error pages, fails over, extracts node/way/relation, filters by Haversine, and caches', async () => {
        process.env.OVERPASS_API_URLS = 'https://mirror-xhtml.example/api, https://mirror-ok.example/api';
        let fetchCalls = 0;

        const mockFetch = async (url) => {
            fetchCalls++;
            if (url.includes('mirror-xhtml')) {
                return {
                    ok: true,
                    status: 200,
                    text: async () => '<?xml version="1.0"?><html><body><p><strong style="color:#FF0000">Error</strong>: runtime error: open64: 2 No such file or directory /opt/osm/db//osm3s_osm_base</p></body></html>'
                };
            }
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({
                    elements: [
                        // Node inside 3km radius of Bengaluru (12.9716, 77.5946)
                        { type: 'node', id: 1001, lat: 12.975, lon: 77.595, tags: { name: 'Central Clinic', amenity: 'clinic' } },
                        // Way with center inside 3km radius
                        { type: 'way', id: 2002, center: { lat: 12.9634, lon: 77.5738 }, tags: { name: 'Victoria Hospital', amenity: 'hospital' } },
                        // Relation with center inside 3km radius
                        { type: 'relation', id: 3003, center: { lat: 12.979, lon: 77.601 }, tags: { name: 'Regional Medical Campus', amenity: 'hospital' } },
                        // Unnamed element (must be excluded)
                        { type: 'node', id: 4004, lat: 12.972, lon: 77.594, tags: { amenity: 'hospital' } },
                        // Bounding-box corner outside 3km Haversine radius (must be excluded)
                        { type: 'node', id: 5005, lat: 12.999, lon: 77.625, tags: { name: 'Far Corner Hospital', amenity: 'hospital' } }
                    ]
                })
            };
        };

        const res1 = await facilityService.fetchOsmFacilitiesOverpass(
            { latitude: 12.9716, longitude: 77.5946, radiusKm: 3 },
            mockFetch
        );

        assert.strictEqual(res1.fromCache, false);
        assert.strictEqual(res1.endpoint, 'https://mirror-ok.example/api');
        assert.strictEqual(res1.records.length, 3);
        assert.deepStrictEqual(
            res1.records.map(r => `${r.type}/${r.id}`),
            ['node/1001', 'way/2002', 'relation/3003']
        );
        assert.strictEqual(fetchCalls, 2);

        // Normalize all 3 element types (node, way, relation)
        const normalized = res1.records.map(r => facilityService.normalizeFacilityRecord(r));
        assert.strictEqual(normalized[0].osm_type, 'node');
        assert.strictEqual(normalized[1].osm_type, 'way');
        assert.strictEqual(normalized[2].osm_type, 'relation');
        assert.strictEqual(normalized[2].latitude, 12.979);
        assert.strictEqual(normalized[2].longitude, 77.601);

        // Second identical request should hit 10-minute cache (zero additional fetch calls)
        const res2 = await facilityService.fetchOsmFacilitiesOverpass(
            { latitude: 12.9716, longitude: 77.5946, radiusKm: 3 },
            mockFetch
        );
        assert.strictEqual(res2.fromCache, true);
        assert.strictEqual(res2.records.length, 3);
        assert.strictEqual(fetchCalls, 2);
    });

    test('fetchOsmFacilitiesOverpass throws actionable multi-endpoint error when all mirrors fail', async () => {
        process.env.OVERPASS_API_URLS = 'https://mirror-fail.example/api';
        const mockFetch = async () => ({
            ok: false,
            status: 503,
            text: async () => 'Service Unavailable'
        });

        await assert.rejects(
            () => facilityService.fetchOsmFacilitiesOverpass(
                { latitude: 12.9716, longitude: 77.5946, radiusKm: 3, bypassCache: true },
                mockFetch
            ),
            (err) => {
                assert.match(err.message, /OpenStreetMap Overpass API is currently unavailable/i);
                assert.match(err.message, /HTTP 503/);
                assert.match(err.message, /Manual OSM JSON\/GeoJSON\/CSV Facility Import/i);
                return true;
            }
        );
    });

    test('Frontend map configuration uses official OSM tile URL, ODbL attribution, and Null Island guards', () => {
        const root = path.join(__dirname, '..');
        const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
        const opsJs = fs.readFileSync(path.join(root, 'public', 'js', 'disaster-operations.js'), 'utf8');

        // Official OSM tile endpoint (no deprecated {s}.tile.openstreetmap.org subdomains)
        assert.ok(indexHtml.includes('https://tile.openstreetmap.org/{z}/{x}/{y}.png'));
        assert.ok(!indexHtml.includes('{s}.tile.openstreetmap.org'));
        assert.ok(opsJs.includes('https://tile.openstreetmap.org/{z}/{x}/{y}.png'));
        assert.ok(!opsJs.includes('{s}.tile.openstreetmap.org'));

        // Visible OpenStreetMap attribution
        assert.ok(indexHtml.includes('OpenStreetMap'));
        assert.ok(opsJs.includes('OpenStreetMap'));

        // Broken placeholder image removed
        assert.ok(!indexHtml.includes('/api/placeholder/1200/600'));

        // Explicit null/empty coordinate guards preventing Number(null) === 0 Null Island markers
        assert.ok(indexHtml.includes("lat === null || lat === undefined || lat === ''"));
        assert.ok(opsJs.includes("lat === null || lat === undefined || lat === ''"));
    });
});
