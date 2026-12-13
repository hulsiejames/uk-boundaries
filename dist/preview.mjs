import {filterItems} from './catalogue-core.mjs';
import {PreviewError, previewService, resolveLayer, queryView, featureLabel,
  defaultLayer, mapOptions, mapProduct} from './preview-core.mjs';

const $ = id => document.getElementById(id);
const format = count => count.toLocaleString('en-GB');
const mobile = window.matchMedia('(max-width: 850px)');
const uk = [[49.82, -8.7], [60.9, 1.95]];
const places = {
  Belfast: [54.598, -5.93], Birmingham: [52.48, -1.9], Bristol: [51.455, -2.59],
  Cardiff: [51.48, -3.18], Edinburgh: [55.95, -3.19], Glasgow: [55.86, -4.25],
  Kirklees: [53.645, -1.785], Leeds: [53.8, -1.55], Liverpool: [53.405, -2.98],
  London: [51.505, -0.12], Manchester: [53.48, -2.24], Newcastle: [54.97, -1.61],
  Sheffield: [53.38, -1.47], Swansea: [51.62, -3.94]
};

function asset(tag, file, integrity) {
  const element = document.createElement(tag);
  const url = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.' + file;
  element.crossOrigin = 'anonymous';
  element.integrity = integrity;
  if (tag === 'link') {
    element.rel = 'stylesheet';
    element.href = url;
  } else element.src = url;
  return new Promise((resolve, reject) => {
    element.onload = resolve;
    element.onerror = () => { element.remove(); reject(new Error('Map library unavailable')); };
    document.head.append(element);
  });
}

let library;
function loadLeaflet() {
  return library ??= Promise.all([
    asset('link', 'css', 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY='),
    asset('script', 'js', 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=')
  ]).then(() => window.L).catch(error => { library = null; throw error; });
}

function examplePlace(row) {
  if (row.countries.includes('England')) return 'Manchester';
  if (row.countries.includes('Wales')) return 'Cardiff';
  if (row.countries.includes('Scotland')) return 'Edinburgh';
  return 'Belfast';
}

function describe(row) {
  return row.kind === 'centroid' ? 'Centroid' : 'Boundary';
}

/** Build the layer chooser once. Its search is independent of Find files. */
function setupChooser(rows, data, select) {
  const list = $('map-results');
  const initial = defaultLayer(rows);
  const examples = [
    initial,
    rows.find(r => r.levels.includes('combined') && r.variant === 'BFC'),
    rows.find(r => r.levels.includes('oa-ew') && r.kind === 'centroid' && r.centroidWeight === 'population'),
    rows.find(r => r.levels.includes('msoa') && r.variant === 'BFC'),
    rows.find(r => r.levels.includes('senedd') && r.variant === 'BFC')
  ].filter(Boolean);
  const years = [...new Set(rows.flatMap(row => row.years))].sort((a, b) => b - a);
  $('map-year').replaceChildren(new Option('All years', ''),
    ...years.map(y => new Option(y, y)), new Option('Not labelled', 'Unknown'));
  const {levels, variants} = mapOptions(rows, data.levels);
  const level = $('map-level'), kind = $('map-kind'), variant = $('map-variant');
  const shortNames = {
    strategic: 'Mayoral / strategic authorities',
    combined: 'CA · Combined authorities',
    cca: 'CCA · Combined county authorities'
  };
  level.replaceChildren(new Option('All reporting levels', ''));
  for (const name of new Set(levels.map(l => l.group))) {
    const group = document.createElement('optgroup');
    group.label = name;
    for (const l of levels.filter(l => l.group === name)) {
      group.append(new Option(shortNames[l.id] || l.label, l.id));
    }
    level.append(group);
  }
  variant.replaceChildren(new Option('Any detail', ''),
    ...variants.map(({label, value}) => {
      const option = new Option(value === 'Unspecified' ? 'Unspecified' : value, value);
      option.title = label;
      return option;
    }));
  const otherFilters = [$('map-search'), $('map-country'), $('map-year'), level];
  let selected, matches, limit;
  function render() {
    list.replaceChildren();
    $('map-count').textContent = format(matches.length);
    for (const row of matches.slice(0, limit)) {
      const button = document.createElement('button');
      button.dataset.layer = row.id;
      button.setAttribute('aria-pressed', String(row === selected));
      const category = document.createElement('span');
      category.className = 'layer-type ' + row.kind;
      category.textContent = describe(row) + ' · ' + row.vintage;
      button.append(category, document.createTextNode(row.title));
      button.onclick = () => select(row);
      list.append(button);
    }
    if (!matches.length) {
      list.textContent = variant.value ?
        'No matching layers. Try Any detail to include other boundary types.' :
        'No matching layers. Try resetting the filters or check Find files.';
    }
    if (limit < matches.length) {
      const more = document.createElement('button');
      more.className = 'text-button';
      more.textContent = 'Show more layers';
      more.onclick = () => {
        const top = list.scrollTop;
        limit += 40;
        render();
        list.scrollTop = top;
      };
      list.append(more);
    }
  }
  function search() {
    variant.disabled = kind.value === 'centroid';
    variant.options[0].text = variant.disabled ? 'N/A' : 'Any detail';
    const hint = $('map-detail-description');
    hint.textContent = variant.selectedOptions[0]?.title || '';
    hint.hidden = !hint.textContent;
    level.title = level.selectedOptions[0]?.text || '';
    matches = filterItems(rows, {
      query: $('map-search').value, country: $('map-country').value, year: $('map-year').value,
      level: level.value, kind: kind.value, variant: variant.value, older: true
    }, data.levels, data.providers);
    const first = [selected, ...examples].filter(row => matches.includes(row));
    matches = [...new Set([...first, ...matches])];
    limit = 40;
    render();
    list.scrollTop = 0;
  }
  for (const input of otherFilters) input.oninput = search;
  kind.oninput = () => {
    variant.value = kind.value === 'boundary' ? mapProduct(initial).variant : '';
    search();
  };
  variant.oninput = () => {
    if (variant.value) kind.value = 'boundary';
    search();
  };
  function reset(row) {
    for (const input of otherFilters) input.value = '';
    const product = mapProduct(row);
    kind.value = product.kind;
    variant.value = product.variant;
    search();
  }
  $('map-clear').onclick = () => reset(initial);
  return (row, fromFile) => {
    selected = row;
    if (fromFile) reset(row);
    else search();
    if (mobile.matches) $('layer-picker').open = false;
  };
}

export function createPreview(items, data) {
  const rows = items.filter(previewService);
  const canvas = $('map-canvas');
  const status = $('map-status');
  let selected, layer, map, base, overlay, timer, request, L;
  let visible = false;
  const choose = setupChooser(rows, data, row => select(row, false));
  const available = () => visible && !$('map').hidden;
  const fitUK = () => map.fitBounds(uk, {padding: [14, 14], animate: false});
  const jump = name => map.setView(places[name], 14, {animate: false});

  function notice(message, label, action) {
    $('map-message').textContent = message;
    $('map-notice').hidden = !message;
    $('map-action').hidden = !action;
    $('map-action').textContent = label || '';
    $('map-action').onclick = action || null;
  }

  function stop() {
    clearTimeout(timer);
    request?.abort();
    request = null;
    overlay?.remove();
    overlay = null;
    map?.closePopup();
  }

  function schedule() {
    if (!available() || !selected || !map) return;
    stop();
    notice('');
    status.textContent = 'Checking this area…';
    timer = setTimeout(draw, 300);
  }

  function drawFeatures(features) {
    const border = {weight: 1.6, color: '#124eaa', fillColor: '#3988e3', fillOpacity: 0.16};
    const point = {radius: 5, color: '#fff', weight: 1.5, fillColor: '#af3416', fillOpacity: 0.95};
    return L.geoJSON(features, {
      style: feature => feature.geometry.type === 'Point' ? point : border,
      pointToLayer: (_, latlng) => L.circleMarker(latlng, point),
      onEachFeature: (feature, shape) => {
        const label = document.createElement('strong');
        label.textContent = featureLabel(feature.properties, layer.fields);
        shape.bindPopup(label, {autoPan: false, maxWidth: 235});
        shape.on('mouseover', () => shape.setStyle({fillOpacity: 0.55, weight: 3}));
        shape.on('mouseout', () => shape.setStyle(feature.geometry.type === 'Point' ? point : border));
      }
    });
  }

  async function draw() {
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      if (!layer) {
        const result = await resolveLayer(selected, controller.signal);
        if (request !== controller) return;
        layer = result;
        $('map-api').href = layer.url;
        $('map-api').hidden = false;
        const provider = data.providers.find(p => p.id === selected.provider)?.name;
        $('map-attribution').textContent = layer.copyright || provider;
      }
      const bounds = map.getBounds();
      const bbox = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()];
      const result = await queryView(layer, bbox, (bbox[2] - bbox[0]) / map.getSize().x, controller.signal);
      if (request !== controller) return;
      if (result.state === 'dense') {
        const place = examplePlace(selected);
        const example = map.getZoom() < 8;
        status.textContent = format(result.count) + ' features in view · limit ' + format(layer.limit);
        notice('Zoom in to preview this dense layer.', example ? 'Try ' + place : 'Zoom in',
          () => example ? jump(place) : map.zoomIn(2));
      } else if (result.state === 'empty') {
        status.textContent = 'No features intersect this area.';
        notice('Move the map to another area.', 'UK view', fitUK);
      } else {
        overlay = drawFeatures(result.features).addTo(map);
        const noun = layer.kind === 'centroid' ? 'point' : 'boundary';
        const plural = layer.kind === 'centroid' ? 'points' : 'boundaries';
        status.textContent = format(result.features.length) + ' ' +
          (result.features.length === 1 ? noun : plural) + ' in view' +
          (result.omitted ? ' · ' + format(result.omitted) + ' omitted at this scale' : '') +
          (layer.kind === 'boundary' ? ' · simplified' : '');
        notice('');
      }
    } catch (error) {
      if (request !== controller) return;
      status.textContent = 'Preview unavailable';
      notice(error instanceof PreviewError ? error.message :
        'Could not load this area. Check your connection or the official source.', 'Retry', schedule);
    } finally {
      clearTimeout(timeout);
      if (request === controller) request = null;
    }
  }

  function createMap() {
    map = L.map(canvas, {preferCanvas: true, zoomSnap: 0.25, minZoom: 4, maxZoom: 18,
      maxBounds: [[44, -22], [66, 15]], scrollWheelZoom: false, attributionControl: true});
    // Let the page scroll normally until the user focuses the map.
    map.on('focus', () => map.scrollWheelZoom.enable());
    map.on('blur', () => map.scrollWheelZoom.disable());
    map.attributionControl.setPrefix(false);
    fitUK();
    base = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      noWrap: true, updateWhenIdle: true, keepBuffer: 0
    });
    $('map-base').onchange = () => {
      if ($('map-base').checked) base.addTo(map);
      else base.remove();
    };
    $('map-base').onchange();
    $('map-uk').onclick = fitUK;
    $('map-place').onchange = event => {
      if (event.target.value) jump(event.target.value);
      event.target.value = '';
    };
    map.on('movestart', () => { stop(); notice(''); });
    map.on('moveend', schedule);
    new ResizeObserver(() => {
      if (available()) map.invalidateSize({animate: false});
    }).observe(canvas);
  }

  function select(row, fromFile) {
    stop();
    selected = row;
    layer = null;
    $('map-api').hidden = true;
    choose(row, fromFile);
    $('map-title').textContent = row.title;
    const product = $('map-product');
    product.className = 'layer-type ' + row.kind;
    product.textContent = describe(row) + ' · ' + (row.countries.length === 4 ? 'UK' :
      row.countries.join(', ') || 'Scope not labelled');
    $('map-attribution').textContent = '';
    const source = $('map-source');
    source.hidden = !/^https:\/\//i.test(row.source);
    if (!source.hidden) source.href = row.source;
    history.replaceState(null, '', '#map?layer=' + encodeURIComponent(row.id));
    if (fromFile && map) fitUK();
    schedule();
  }

  async function show(id) {
    visible = true;
    $('layer-picker').open = !mobile.matches;
    const row = id ? rows.find(item => item.id === id) : selected || defaultLayer(rows);
    if (!row) {
      stop();
      selected = null;
      notice('');
      $('map-api').hidden = true;
      choose(null, true);
      $('layer-picker').open = true;
      $('map-title').textContent = 'Layer unavailable';
      $('map-source').hidden = true;
      $('map-attribution').textContent = $('map-product').textContent = '';
      status.textContent = 'Choose a supported boundary or centroid layer.';
    } else if (id || row !== selected) select(row, true);
    try {
      L = await loadLeaflet();
      if (!available()) return;
      if (!map) createMap();
      else map.invalidateSize({animate: false});
      if (selected) schedule();
    } catch {
      status.textContent = 'Map tools unavailable';
      notice('The mapping library could not load.', 'Retry', () => show(id));
    }
  }
  return {show, hide() { visible = false; stop(); }};
}
