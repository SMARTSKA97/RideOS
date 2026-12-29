import { course, separation } from '@workout/course';

export function parseRoute(text: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw Error('Unsupported XML declarations.');
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const all = (name: string) => Array.from(doc.getElementsByTagNameNS('*', name));
  const tcx = doc.documentElement.localName === 'TrainingCenterDatabase';
  if (all('parsererror').length || (!tcx && doc.documentElement.localName !== 'gpx'))
    throw Error('Select a GPX track or a TCX course.');
  if (all('trkseg').length > 1 || all('Course').length > 1 || all('rte').length > 1)
    throw Error('Use one continuous course per file.');
  const nodes = tcx ? all('Trackpoint') : all('trkpt').length ? all('trkpt') : all('rtept');
  if (nodes.length < 2 || nodes.length > 100000) throw Error('Expected 2–100,000 track points.');
  const field = (node: Element, name: string) => {
    const value = node.getElementsByTagNameNS('*',name)[0]?.textContent?.trim();
    return value ? Number(value) : undefined;
  };
  const explicit = tcx && nodes.every(node => field(node,'DistanceMeters') !== undefined);
  const offset = explicit ? field(nodes[0],'DistanceMeters')! : 0;
  let previous: number[] | undefined;
  let distance = 0;
  return course(nodes.map(node => {
    const rawLat = tcx ? field(node,'LatitudeDegrees') : Number(node.getAttribute('lat')?.trim() || NaN);
    const rawLon = tcx ? field(node,'LongitudeDegrees') : Number(node.getAttribute('lon')?.trim() || NaN);
    const hasCoords = rawLat !== undefined && rawLon !== undefined && Number.isFinite(rawLat) && Number.isFinite(rawLon) && Math.abs(rawLat) <= 90 && Math.abs(rawLon) <= 180;
    if (explicit) distance = field(node,'DistanceMeters')! - offset;
    else {
      if (!hasCoords) throw Error('Missing or invalid coordinates.');
      const pair = [rawLat!, rawLon!];
      if (previous) distance += separation(previous, pair);
      previous = pair;
    }
    return {
      distance,
      elevation: field(node, tcx ? 'AltitudeMeters' : 'ele'),
      ...(hasCoords ? { lat: rawLat!, lon: rawLon! } : {})
    };
  }));
}
