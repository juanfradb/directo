import React, { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { decodeGeohash } from '@directo/core';

interface MapPickerProps {
  lat: number;
  lng: number;
  geohash: string;
  onSelect: (lat: number, lng: number) => void;
  legendPublic: string;
  legendPrivate: string;
}

export const MapPicker: React.FC<MapPickerProps> = ({
  lat,
  lng,
  geohash,
  onSelect,
  legendPublic,
  legendPrivate,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markerRef = useRef<L.CircleMarker | null>(null);
  const rectRef = useRef<L.Rectangle | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, {
      center: [lat, lng],
      zoom: 13,
      zoomControl: true,
      attributionControl: true,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap',
    }).addTo(map);

    map.on('click', (ev: L.LeafletMouseEvent) => {
      onSelectRef.current(Number(ev.latlng.lat.toFixed(5)), Number(ev.latlng.lng.toFixed(5)));
    });

    mapRef.current = map;
    return () => {
      map.remove();
      mapRef.current = null;
      markerRef.current = null;
      rectRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;

    map.setView([lat, lng], map.getZoom(), { animate: true });

    if (markerRef.current) {
      markerRef.current.setLatLng([lat, lng]);
    } else {
      markerRef.current = L.circleMarker([lat, lng], {
        radius: 8,
        color: '#22c55e',
        fillColor: '#22c55e',
        fillOpacity: 0.9,
        weight: 2,
      }).addTo(map);
    }

    try {
      const { bounds } = decodeGeohash(geohash);
      const latLngBounds: L.LatLngBoundsExpression = [
        [bounds.sw.lat, bounds.sw.lng],
        [bounds.ne.lat, bounds.ne.lng],
      ];
      if (rectRef.current) {
        rectRef.current.setBounds(latLngBounds);
      } else {
        rectRef.current = L.rectangle(latLngBounds, {
          color: '#38bdf8',
          weight: 2,
          dashArray: '6 4',
          fillColor: '#38bdf8',
          fillOpacity: 0.14,
        }).addTo(map);
      }
    } catch {
      // ignore invalid geohash
    }
  }, [lat, lng, geohash]);

  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <div
        ref={containerRef}
        style={{
          width: '100%',
          height: 220,
          borderRadius: 10,
          border: '1px solid var(--border)',
          overflow: 'hidden',
          zIndex: 1,
        }}
      />
      <div className="pill-row" style={{ fontSize: '0.75rem' }}>
        <span className="pill accent">⬜ {legendPublic} ({geohash})</span>
        <span className="pill green">● {legendPrivate}</span>
      </div>
    </div>
  );
};
