const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface GeohashBounds {
  sw: LatLng;
  ne: LatLng;
}

export interface DecodedGeohash {
  lat: number;
  lng: number;
  bounds: GeohashBounds;
}

export function encodeGeohash(lat: number, lng: number, precision = 5): string {
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new Error(`Coordinates out of range: (${lat}, ${lng})`);
  }
  let idx = 0;
  let bit = 0;
  let evenBit = true;
  let geohash = '';

  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;

  while (geohash.length < precision) {
    if (evenBit) {
      const lngMid = (lngMin + lngMax) / 2;
      if (lng >= lngMid) {
        idx = (idx << 1) + 1;
        lngMin = lngMid;
      } else {
        idx = idx << 1;
        lngMax = lngMid;
      }
    } else {
      const latMid = (latMin + latMax) / 2;
      if (lat >= latMid) {
        idx = (idx << 1) + 1;
        latMin = latMid;
      } else {
        idx = idx << 1;
        latMax = latMid;
      }
    }
    evenBit = !evenBit;
    if (++bit === 5) {
      geohash += BASE32[idx];
      bit = 0;
      idx = 0;
    }
  }
  return geohash;
}

export function decodeGeohash(geohash: string): DecodedGeohash {
  const normalized = geohash.trim().toLowerCase();
  if (!normalized) throw new Error('Empty geohash');
  let evenBit = true;
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;

  for (const ch of normalized) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid geohash character: ${ch}`);
    for (let n = 4; n >= 0; n--) {
      const bitN = (idx >> n) & 1;
      if (evenBit) {
        const lngMid = (lngMin + lngMax) / 2;
        if (bitN === 1) lngMin = lngMid;
        else lngMax = lngMid;
      } else {
        const latMid = (latMin + latMax) / 2;
        if (bitN === 1) latMin = latMid;
        else latMax = latMid;
      }
      evenBit = !evenBit;
    }
  }

  return {
    lat: (latMin + latMax) / 2,
    lng: (lngMin + lngMax) / 2,
    bounds: {
      sw: { lat: latMin, lng: lngMin },
      ne: { lat: latMax, lng: lngMax },
    },
  };
}

/**
 * Returns the center geohash and its 8 immediate neighbors (9 cells total),
 * ensuring boundary-safe local discovery without revealing exact coordinates.
 */
export function geohashNeighbors(geohash: string): string[] {
  const { lat, lng, bounds } = decodeGeohash(geohash);
  const dLat = bounds.ne.lat - bounds.sw.lat;
  const dLng = bounds.ne.lng - bounds.sw.lng;
  const precision = geohash.length;
  const cells = new Set<string>();

  for (const r of [-1, 0, 1]) {
    for (const c of [-1, 0, 1]) {
      const nLat = Math.max(-89.9999, Math.min(89.9999, lat + r * dLat));
      let nLng = lng + c * dLng;
      if (nLng > 180) nLng -= 360;
      if (nLng < -180) nLng += 360;
      cells.add(encodeGeohash(nLat, nLng, precision));
    }
  }

  return Array.from(cells);
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
