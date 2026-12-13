import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {filterItems} from '../dist/catalogue-core.mjs';
import {
  defaultLayer, featureLabel, mapOptions, mapProduct, MAX_BYTES, MAX_FEATURES,
  previewService, queryView, readJSON, resolveLayer, viewBox
} from '../dist/preview-core.mjs';

const item = 'a'.repeat(32);
const root = 'https://services1.arcgis.com/ESMARspQHYMw9BZ9/arcgis/rest/services/Example/FeatureServer';
const row = {id: 'ons:' + item, service: root, provider: 'ons', kind: 'boundary',
  attributes: {status: 'captured'}};
const layer = {url: root + '/7', kind: 'boundary', limit: MAX_FEATURES, fields: 'LAD26CD,LAD26NM'};
const polygon = {id: 7, geometryType: 'esriGeometryPolygon', supportedQueryFormats: 'JSON, geoJSON',
  maxRecordCount: 2500, fields: ['FID', 'LAD26CD', 'LAD26NM', 'Shape__Area'].map(name => ({name}))};
const service = {serviceItemId: item, layers: [polygon]};
const bounds = [-2.26, 53.45, -2.21, 53.49];
const feature = {type: 'Feature', properties: {LAD26CD: 'E08000034', LAD26NM: 'Kirklees'},
  geometry: {type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]]}};

test('map defaults to a UK BFC district layer and honours explicit non-BFC and point links', () => {
  const uk = ['England', 'Wales', 'Scotland', 'Northern Ireland'];
  const district = {...row, levels: ['lad'], countries: uk, variant: 'BFC'};
  const extent = {...district, variant: 'BFE'};
  const other = {...district, levels: ['lsoa'], countries: uk.slice(0, 2)};
  const point = {...other, kind: 'centroid', variant: 'Unspecified'};
  assert.equal(defaultLayer([extent, point, other, district]), district);
  assert.equal(defaultLayer([extent, other]), other);
  assert.equal(defaultLayer([extent]), extent);
  assert.deepEqual(mapProduct(district), {kind: 'boundary', variant: 'BFC'});
  assert.deepEqual(mapProduct(extent), {kind: 'boundary', variant: 'BFE'});
  assert.deepEqual(mapProduct(point), {kind: 'centroid', variant: ''});
  assert.deepEqual(mapProduct(undefined), {kind: '', variant: ''});
});

test('map options include all shared reporting levels and only previewable boundary details', () => {
  const levels = ['oa-ew', 'lsoa', 'strategic', 'combined', 'cca', 'unavailable'].map(id => ({id}));
  const base = {...row, searchText: '', countries: ['England'], years: [2025],
    levels: ['strategic', 'combined', 'cca'], variant: 'BFC'};
  const extent = {...base, variant: 'BFE'};
  const oa = {...base, levels: ['oa-ew'], kind: 'centroid', variant: 'Unspecified'};
  const lower = {...base, levels: ['lsoa'], years: [2021]};
  const rows = [extent, oa, base, lower,
    {...base, levels: ['unavailable'], variant: 'BSC', sourceListing: 'not-found'}].filter(previewService);
  const options = mapOptions(rows, levels);
  assert.deepEqual(options.levels, levels.slice(0, -1));
  assert.deepEqual(options.variants.map(x => x.value), ['BFC', 'BFE']);
  for (const level of ['strategic', 'combined', 'cca']) {
    const filters = {level, country: 'England', year: '2025', ...mapProduct(extent)};
    assert.deepEqual(filterItems(rows, filters, levels, []), [extent]);
  }
  assert.deepEqual(filterItems(rows, {level: 'lsoa', ...mapProduct(base)}, levels, []), [lower]);
  assert.deepEqual(filterItems(rows, {level: 'oa-ew', ...mapProduct(oa)}, levels, []), [oa]);
});

test('preview only offers public, current spatial services on trusted publisher routes', () => {
  assert.ok(previewService(row));
  for (const change of [
    {kind: 'lookup'}, {kind: 'reference'}, {sourceListing: 'not-found'},
    {attributes: undefined}, {linkHealth: {state: 'attention'}}, {service: null},
    {service: root.replace('arcgis.com', 'arcgis.com.example.org')},
    {service: root + '?token=secret'}, {service: root.replace('ESMARspQHYMw9BZ9', 'other')},
    {id: 'ons-layer:' + item + ':1', service: root + '/0'}
  ]) assert.equal(previewService({...row, ...change}), null);
});

test('offered ONS previews match the catalogue metadata, including explicit layer IDs', () => {
  const read = name => JSON.parse(readFileSync(new URL('../dist/' + name, import.meta.url), 'utf8'));
  const records = read('dataset-metadata.json').records;
  const offered = read('catalogue.json').items.filter(previewService);
  assert.ok(offered.some(r => r.kind === 'centroid'));
  assert.ok(offered.some(r => r.levels.includes('lad')));
  for (const record of offered.filter(r => r.provider === 'ons')) {
    const type = record.kind === 'boundary' ? 'esriGeometryPolygon' : 'esriGeometryPoint';
    const route = previewService(record);
    const matches = records[record.id].layers.filter(l => l.geometryType === type &&
      (route.number === null || route.number === l.id));
    assert.equal(matches.length, 1, record.title);
    assert.equal(route.root + '/' + matches[0].id, matches[0].source);
  }
});

test('resolve the true layer ID and refuse changed items, ambiguous services or mismatched geometry', async () => {
  const calls = [];
  const resolved = await resolveLayer(row, undefined, async url => {
    calls.push(url);
    return calls.length === 1 ? service : polygon;
  });
  assert.deepEqual(calls, [root + '?f=json', root + '/7?f=json']);
  assert.equal(resolved.limit, MAX_FEATURES);
  assert.equal(resolved.fields, layer.fields);
  for (const replacement of [{...service, serviceItemId: 'other'}, {...service, layers: [polygon, polygon]}]) {
    await assert.rejects(resolveLayer(row, undefined, () => replacement), /listing/);
  }
  await assert.rejects(resolveLayer(row, undefined, url => url.includes('/7?') ?
    {...polygon, geometryType: 'esriGeometryPoint'} : service), /geometry/);
});

test('an explicit zero ID selects the right detail even if the publisher reorders layers', async () => {
  const current = {...row, service: root + '/0', id: 'ons-layer:' + item + ':0'};
  const zero = {...polygon, id: 0, maxRecordCount: 400};
  const result = await resolveLayer(current, undefined, url => url.includes('/0?') ?
    zero : {...service, layers: [polygon, zero]});
  assert.equal(result.url, root + '/0');
  assert.equal(result.limit, 400);
});

test('Scottish shared service resolves the specific census geography and year by name', async () => {
  const scot = {provider: 'scotgov', year: 2022, kind: 'boundary', levels: ['dz-sc'],
    service: 'https://maps.gov.scot/server/services/ScotGov/StatisticalUnits/MapServer/WFSServer?'};
  const correct = {...polygon, id: 10, name: 'DataZoneBdry2022'};
  const result = await resolveLayer(scot, undefined, url => url.includes('/10?') ?
    correct : {layers: [{...polygon, name: 'DataZoneBdry2011'}, correct]});
  assert.equal(result.url, 'https://maps.gov.scot/server/rest/services/ScotGov/StatisticalUnits/MapServer/10');
  assert.equal(previewService({...scot, year: 2020}), null);
  assert.equal(previewService({...scot, levels: ['other']}), null);
});

test('empty and dense views return no geometry request, even for national centroids', async () => {
  assert.equal(viewBox([-40, 25, 40, 80]), '-12.000000,48.000000,4.000000,62.000000');
  assert.equal(viewBox([10, 30, 20, 40]), null);
  for (const count of [0, 188880]) {
    let calls = 0;
    const result = await queryView(layer, bounds, 0.001, undefined, url => {
      calls++;
      const params = new URL(url).searchParams;
      assert.equal(params.get('returnCountOnly'), 'true');
      assert.equal(params.get('returnGeometry'), 'false');
      assert.equal(params.get('geometryType'), 'esriGeometryEnvelope');
      return {count};
    });
    assert.equal(result.state, count ? 'dense' : 'empty');
    assert.equal(calls, 1);
  }
});

test('each preview uses the same extent for both requests, only simplifying polygons', async () => {
  for (const kind of ['centroid', 'boundary']) {
    const queries = [];
    const signal = new AbortController().signal;
    const result = await queryView({...layer, kind}, bounds, 0.0002, signal, (url, received) => {
      assert.equal(received, signal);
      queries.push(new URL(url).searchParams);
      if (queries.length === 1) return {count: 1};
      const point = {geometry: {type: 'Point', coordinates: [-2.23, 53.48]}};
      return {type: 'FeatureCollection', features: [kind === 'boundary' ? feature : point]};
    });
    assert.equal(result.state, 'ready');
    assert.equal(queries.length, 2);
    assert.equal(queries[1].get('geometry'), queries[0].get('geometry'));
    assert.equal(queries[1].get('outSR'), '4326');
    assert.equal(queries[1].get('outFields'), layer.fields);
    assert.equal(queries[1].get('f'), 'geojson');
    assert.equal(queries[1].get('resultRecordCount'), '1000');
    assert.equal(queries[1].has('maxAllowableOffset'), kind === 'boundary');
  }
  assert.equal(featureLabel(feature.properties, layer.fields), 'E08000034 · Kirklees');
});

test('national outlines use lighter geometry while local previews retain coordinate precision', async () => {
  for (const [scale, precision, offset] of [[0.03, '4', 0.02], [0.0002, '6', 0.00014]]) {
    await queryView(layer, bounds, scale, undefined, url => {
      const params = new URL(url).searchParams;
      if (params.has('returnCountOnly')) return {count: 1};
      assert.equal(params.get('geometryPrecision'), precision);
      assert.equal(Number(params.get('maxAllowableOffset')), offset);
      return {type: 'FeatureCollection', features: [feature]};
    });
  }
});

test('never presents a truncated collection or wrong geometry type as a complete view', async () => {
  for (const data of [{features: []}, {features: [feature], properties: {exceededTransferLimit: true}},
    {features: [feature], exceededTransferLimit: true}, {features: [{geometry: null}]}]) {
    await assert.rejects(queryView(layer, bounds, 0.001, undefined, url =>
      url.includes('returnCountOnly') ? {count: 1} : {type: 'FeatureCollection', ...data}));
  }
});

test('preview fetches disable persistent caching and cancel oversized decoded responses', async t => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    if (url === 'error') return Response.json({error: {code: 499}});
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(MAX_BYTES + 1)); },
      cancel() { cancelled = true; }
    }));
  });
  await assert.rejects(readJSON('error'), /declined/);
  await assert.rejects(readJSON('large'), /3 MiB/);
  assert.equal(cancelled, true);
});
