// The map only reads publisher metadata and one bounded GeoJSON response per view.
import {boundaryVariants} from './catalogue-core.mjs';

export const MAX_FEATURES = 1000;
export const MAX_BYTES = 3 * 1024 * 1024;

/** Use the same UK-wide BFC layer for the initial view and the initial filter. */
export function defaultLayer(rows) {
  const clipped = rows.filter(row => row.kind === 'boundary' && row.variant === 'BFC');
  return clipped.find(row => row.levels.includes('lad') && row.countries.length === 4)
    || clipped[0] || rows[0];
}

/** Keep catalogue ordering and shared levels, excluding download-only products. */
export function mapOptions(rows, levels) {
  const available = new Set(rows.flatMap(row => row.levels));
  return {
    levels: levels.filter(level => available.has(level.id)),
    variants: boundaryVariants(rows)
  };
}

/** File links keep their own detail, including older and unclassified products. */
export function mapProduct(row) {
  return {kind: row?.kind || '', variant: row?.kind === 'boundary' ? row.variant : ''};
}

const onsService = /^https:\/\/(?:services1\.arcgis\.com\/ESMARspQHYMw9BZ9|services-eu1\.arcgis\.com\/6BsumkdKnml1ntNV)\/arcgis\/rest\/services\/[A-Za-z0-9_.-]+\/FeatureServer(?:\/(\d+))?$/;
const scotRoot = 'https://maps.gov.scot/server/';
const geometryTypes = {boundary: 'esriGeometryPolygon', centroid: 'esriGeometryPoint'};

// A Scottish WFS capabilities URL describes a whole service. Only use its REST
// sibling for audited products with an unambiguous layer name and vintage.
function scottishService(row) {
  const year = row.year;
  if (![2001, 2011, 2022].includes(year)) return null;
  let path, name;
  if (row.provider === 'scotgov') {
    path = 'ScotGov/StatisticalUnits';
    const zone = row.levels.includes('dz-sc') ? 'DataZone' :
      row.levels.includes('iz-sc') ? 'IntermediateZone' : null;
    if (!zone) return null;
    name = zone + (row.kind === 'boundary' ? 'Bdry' : 'Cent') + year;
  } else if (row.provider === 'nrs') {
    path = 'NRS/Census' + year;
    const products = new Map([
      ['Island Groups', 'IslandGroups'], ['Localities', 'Locality'],
      ['Locality Centroids', 'LocalityCent'], ['Output Areas', 'OutputArea'],
      ['Output Area Centroids', 'OutputAreaCent'], ['Settlements', year === 2001 ? 'Settlements' : 'Settlement'],
      ['Settlement Centroids', 'SettlementCent'], ['CAS Wards', 'CASWards'],
      ['Standard Table Wards', 'STWards'], ['Workplace Zones', 'WorkplaceZones']
    ]);
    const product = products.get(row.title.replace(/^Census \d{4} [–-] /, ''));
    if (!product) return null;
    name = product + year;
  } else return null;
  const shared = path + '/MapServer';
  if (row.service.split('?')[0] !== scotRoot + 'services/' + shared + '/WFSServer') return null;
  return {root: scotRoot + 'rest/services/' + shared, name};
}

/** Return a trusted service descriptor, never a URL supplied in a share link. */
export function previewService(row) {
  if (!row?.service || !['centroid', 'boundary'].includes(row.kind) ||
      row.sourceListing === 'not-found' || row.linkHealth?.state === 'attention') return null;
  if (row.provider !== 'ons') return scottishService(row);
  const service = onsService.exec(row.service);
  const id = /^ons(?:-layer)?:([0-9a-f]{32})(?::(\d+))?$/.exec(row.id);
  if (!service || !id || row.attributes?.status !== 'captured' ||
      (id[2] !== undefined && id[2] !== service[1])) return null;
  return {root: row.service.replace(/\/\d+$/, ''), item: id[1],
    number: service[1] === undefined ? null : Number(service[1])};
}

export class PreviewError extends Error {}

/** Refuse overlarge decoded responses, including chunked and compressed bodies. */
export async function readJSON(url, signal) {
  const response = await fetch(url, {signal, credentials: 'omit', cache: 'no-store', redirect: 'error'});
  if (!response.ok || !response.body) throw new PreviewError('The publisher could not serve this view.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0, text = '';
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new PreviewError('This view exceeds 3 MiB. Zoom in to a smaller area.');
    }
    text += decoder.decode(value, {stream: true});
  }
  const data = JSON.parse(text + decoder.decode());
  if (!data || data.error) throw new PreviewError('The publisher declined this query. Try another layer or area.');
  return data;
}

/** Resolve the actual layer ID, geometry type, identifier fields and record limit. */
export async function resolveLayer(row, signal, read = readJSON) {
  const route = previewService(row);
  if (!route) throw new PreviewError('This file has no supported public geometry service.');
  const service = await read(route.root + '?f=json', signal);
  const type = geometryTypes[row.kind];
  const matches = (service.layers || []).filter(layer => {
    if (route.name) return layer.name === route.name;
    if (route.number !== null) return layer.id === route.number;
    return !layer.subLayerIds?.length && (!layer.geometryType || layer.geometryType === type);
  });
  const id = matches[0]?.id;
  if ((route.item && service.serviceItemId !== route.item) ||
      matches.length !== 1 || !Number.isSafeInteger(id) || id < 0) {
    throw new PreviewError('The publisher’s layer listing has changed. Check the official source.');
  }
  const url = route.root + '/' + id;
  const info = await read(url + '?f=json', signal);
  if (info.geometryType !== type || (route.name && info.name !== route.name) ||
      !/geojson/i.test(info.supportedQueryFormats || '')) {
    throw new PreviewError('This layer does not expose the expected GeoJSON geometry.');
  }
  const fields = info.fields.map(field => field.name).filter(name => /^[A-Za-z_]\w*$/.test(name));
  const labels = fields.filter(name => /(?:cde?|nm[we]?|code|name|pcds?|pcd2|postcode|grd_newid)$/i.test(name)).slice(0, 5);
  const limit = Number.isSafeInteger(info.maxRecordCount) && info.maxRecordCount > 0 ?
    Math.min(info.maxRecordCount, MAX_FEATURES) : MAX_FEATURES;
  return {url, kind: row.kind, limit, fields: labels.join(',') || fields[0],
    copyright: info.copyrightText || service.copyrightText || ''};
}

/** Intersect the viewport with a generous UK envelope, in longitude/latitude order. */
export function viewBox([west, south, east, north]) {
  const box = [Math.max(-12, west), Math.max(48, south), Math.min(4, east), Math.min(62, north)];
  return box.every(Number.isFinite) && box[0] < box[2] && box[1] < box[3] ?
    box.map(value => value.toFixed(6)).join(',') : null;
}

/** Count first. Never page through a national dataset or substitute a partial sample. */
export async function queryView(layer, bounds, degreesPerPixel, signal, read = readJSON) {
  const geometry = viewBox(bounds);
  if (!geometry) return {state: 'empty'};
  const params = {geometry, geometryType: 'esriGeometryEnvelope', inSR: 4326,
    spatialRel: 'esriSpatialRelIntersects', where: '1=1'};
  const query = extra => read(layer.url + '/query?' + new URLSearchParams({...params, ...extra}), signal);
  const {count} = await query({f: 'json', returnCountOnly: true, returnGeometry: false});
  if (!Number.isSafeInteger(count) || count < 0) throw new PreviewError('The feature count was unavailable.');
  if (!count) return {state: 'empty'};
  if (count > layer.limit) return {state: 'dense', count};

  const options = {f: 'geojson', outSR: 4326, returnGeometry: true, geometryPrecision: 6,
    outFields: layer.fields, resultRecordCount: layer.limit};
  if (layer.kind === 'boundary') {
    // A national BFC coastline can exceed the byte cap even with few districts.
    // Keep national views within a pixel of the source and retain detail on zoom.
    if (degreesPerPixel >= 0.02) options.geometryPrecision = 4;
    options.maxAllowableOffset = Math.max(0.00004, Math.min(0.02, degreesPerPixel * 0.7)).toFixed(6);
  }
  const data = await query(options);
  if (data.type !== 'FeatureCollection' || !Array.isArray(data.features) ||
      data.exceededTransferLimit || data.properties?.exceededTransferLimit ||
      data.features.length > layer.limit || data.features.length < count) {
    throw new PreviewError('The publisher returned an incomplete view. Zoom in and try again.');
  }
  const allowed = layer.kind === 'centroid' ? ['Point'] : ['Polygon', 'MultiPolygon'];
  const features = data.features.filter(f => allowed.includes(f?.geometry?.type) && f.geometry.coordinates?.length);
  if (!features.length) throw new PreviewError('No drawable geometry at this scale. Zoom in and try again.');
  return {state: 'ready', features, omitted: data.features.length - features.length};
}

/** Only display plain labels from the requested publisher fields. */
export function featureLabel(properties, fields) {
  const values = fields.split(',').map(key => String(properties?.[key] ?? '').trim()).filter(Boolean);
  return [...new Set(values)].join(' · ').slice(0, 240) || 'No name or code supplied';
}
