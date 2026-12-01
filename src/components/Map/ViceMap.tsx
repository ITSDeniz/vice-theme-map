import { useEffect, useRef } from 'react';
import maplibregl from 'maplibre-gl';
import type { Feature, FeatureCollection, LineString, Point } from 'geojson';
import { useNavStore, MIAMI_DEFAULT_COORDS } from '../../store/useNavStore';
import {
  applyViceCityTheme,
  OPENFREEMAP_DARK_STYLE,
  OPENFREEMAP_LIGHT_STYLE,
  setBuildingsDriveMode,
} from './viceCityStyle';
import { reverseGeocode } from '../../services/geocoding';
import { fetchRoute } from '../../services/routing';
import { useDriveSimulation } from './useDriveSimulation';

const ROUTE_SOURCE_ID = 'vice-route-source';
const ROUTE_BLOOM_LAYER_ID = 'vice-route-bloom';
const ROUTE_GLOW_LAYER_ID = 'vice-route-glow';
const ROUTE_CORE_LAYER_ID = 'vice-route-core';

const DEST_SOURCE_ID = 'vice-dest-source';
const DEST_HALO_LAYER_ID = 'vice-dest-halo';
const DEST_CORE_LAYER_ID = 'vice-dest-core';

const EMPTY_ROUTE_GEOJSON: Feature<LineString> = {
  type: 'Feature',
  properties: {},
  geometry: {
    type: 'LineString',
    coordinates: [],
  },
};

const EMPTY_DEST_GEOJSON: FeatureCollection<Point> = {
  type: 'FeatureCollection',
  features: [],
};

function ensureRouteLayers(map: maplibregl.Map) {
  if (!map.getSource(ROUTE_SOURCE_ID)) {
    map.addSource(ROUTE_SOURCE_ID, {
      type: 'geojson',
      data: EMPTY_ROUTE_GEOJSON,
    });
  }

  // Outer wide neon bloom
  if (!map.getLayer(ROUTE_BLOOM_LAYER_ID)) {
    map.addLayer({
      id: ROUTE_BLOOM_LAYER_ID,
      type: 'line',
      source: ROUTE_SOURCE_ID,
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': '#ff007f',
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 14, 16, 26],
        'line-blur': 14,
        'line-opacity': 0.42,
      },
    });
  }

  // Mid neon halo
  if (!map.getLayer(ROUTE_GLOW_LAYER_ID)) {
    map.addLayer({
      id: ROUTE_GLOW_LAYER_ID,
      type: 'line',
      source: ROUTE_SOURCE_ID,
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': '#ff2a95',
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 7, 16, 12],
        'line-blur': 4,
        'line-opacity': 0.85,
      },
    });
  }

  // Crisp glowing neon pink core
  if (!map.getLayer(ROUTE_CORE_LAYER_ID)) {
    map.addLayer({
      id: ROUTE_CORE_LAYER_ID,
      type: 'line',
      source: ROUTE_SOURCE_ID,
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': '#ffd6eb',
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 2.5, 16, 4.5],
        'line-opacity': 0.98,
      },
    });
  }

  // Native WebGL destination endpoint (zero Safari DOM/CSS 3D parallax drift on zoom)
  if (!map.getSource(DEST_SOURCE_ID)) {
    map.addSource(DEST_SOURCE_ID, {
      type: 'geojson',
      data: EMPTY_DEST_GEOJSON,
    });
  }

  if (!map.getLayer(DEST_HALO_LAYER_ID)) {
    map.addLayer({
      id: DEST_HALO_LAYER_ID,
      type: 'circle',
      source: DEST_SOURCE_ID,
      paint: {
        'circle-radius': 13,
        'circle-color': '#ff1f7a',
        'circle-opacity': 0.28,
        'circle-stroke-width': 1.5,
        'circle-stroke-color': '#ff1f7a',
        'circle-stroke-opacity': 0.75,
        'circle-pitch-alignment': 'map',
      },
    });
  }

  if (!map.getLayer(DEST_CORE_LAYER_ID)) {
    map.addLayer({
      id: DEST_CORE_LAYER_ID,
      type: 'circle',
      source: DEST_SOURCE_ID,
      paint: {
        'circle-radius': 6,
        'circle-color': '#ff1f7a',
        'circle-stroke-width': 2.5,
        'circle-stroke-color': '#ffffff',
        'circle-pitch-alignment': 'map',
      },
    });
  }
}

function syncDestSource(
  map: maplibregl.Map,
  coords: [number, number] | null
): void {
  const src = map.getSource(DEST_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
  if (!src) return;
  if (!coords) {
    src.setData(EMPTY_DEST_GEOJSON);
    return;
  }
  src.setData({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {},
        geometry: { type: 'Point', coordinates: coords },
      },
    ],
  });
}

export function ViceMap() {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const userMarkerRef = useRef<maplibregl.Marker | null>(null);
  const styleLoadedRef = useRef<boolean>(false);
  const appliedThemeRef = useRef<string | null>(null);

  const theme = useNavStore((s) => s.theme);
  const mapMode = useNavStore((s) => s.mapMode);
  const simulationStatus = useNavStore((s) => s.simulationStatus);
  const userLocation = useNavStore((s) => s.userLocation);
  const origin = useNavStore((s) => s.origin);
  const destination = useNavStore((s) => s.destination);
  const route = useNavStore((s) => s.route);
  const cameraRecenterNonce = useNavStore((s) => s.cameraRecenterNonce);
  const rotateRequest = useNavStore((s) => s.rotateRequest);

  const activeOriginCoords = origin?.coordinates ?? userLocation;

  // 60 FPS Demo Drive loop & 3D chase camera (strictly ref-isolated)
  useDriveSimulation(mapRef, userMarkerRef);

  // Initialize MapLibre instance once (strictly isolated outside React render cycle)
  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;

    const initialMode = useNavStore.getState().mapMode;
    const initialLocation = useNavStore.getState().userLocation;
    const initialTheme = useNavStore.getState().theme;
    appliedThemeRef.current = initialTheme;

    const map = new maplibregl.Map({
      container: mapContainerRef.current,
      style:
        initialTheme === 'light'
          ? OPENFREEMAP_LIGHT_STYLE
          : OPENFREEMAP_DARK_STYLE,
      center: initialLocation ?? MIAMI_DEFAULT_COORDS,
      zoom: 15.2,
      pitch: initialMode === '3D' ? 58 : 0,
      bearing: initialMode === '3D' ? -17 : 0,
      maxPitch: 75,
      dragRotate: true,
      pitchWithRotate: true,
      touchZoomRotate: true,
      touchPitch: true,
      attributionControl: { compact: true },
    });

    mapRef.current = map;

    // Sync live compass bearing via CSS variable (zero React re-renders)
    const syncCompassBearing = () => {
      document.documentElement.style.setProperty(
        '--map-bearing',
        `${-map.getBearing()}deg`
      );
    };
    map.on('rotate', syncCompassBearing);
    syncCompassBearing();

    map.on('style.load', () => {
      const state = useNavStore.getState();
      applyViceCityTheme(map, state.theme);
      ensureRouteLayers(map);
      setBuildingsDriveMode(
        map,
        state.simulationStatus === 'playing',
        state.theme
      );
      styleLoadedRef.current = true;

      // Render any route & destination that were set before style finished loading
      const src = map.getSource(ROUTE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
      if (src && state.route) {
        src.setData(state.route.geometry);
      }
      if (state.destination) {
        const coords = state.route?.geometry.geometry.coordinates;
        const endPt =
          coords && coords.length >= 2
            ? (coords[coords.length - 1] as [number, number])
            : state.destination.coordinates;
        syncDestSource(map, endPt);
      }
    });

    // Click on map to drop an origin or destination waypoint and calculate route
    map.on('click', async (e) => {
      const store = useNavStore.getState();
      if (store.simulationStatus === 'playing') return;

      const clickedCoords: [number, number] = [e.lngLat.lng, e.lngLat.lat];

      if (store.pickingMode === 'origin') {
        store.resetSimulation();
        store.setOrigin({
          name: 'Custom Start',
          displayName: `${clickedCoords[1].toFixed(5)}, ${clickedCoords[0].toFixed(5)}`,
          coordinates: clickedCoords,
        });
        store.setPickingMode('destination');

        const placeInfoPromise = reverseGeocode(clickedCoords);
        if (store.destination) {
          store.setIsRouting(true);
          const [placeInfo, routeResult] = await Promise.allSettled([
            placeInfoPromise,
            fetchRoute(clickedCoords, store.destination.coordinates),
          ]);

          if (routeResult.status === 'fulfilled') {
            if (placeInfo.status === 'fulfilled') {
              useNavStore.getState().setOrigin({
                name: placeInfo.value.name,
                displayName: placeInfo.value.displayName,
                coordinates: clickedCoords,
              });
            }
            useNavStore.getState().setRoute(routeResult.value);
          } else {
            const msg =
              routeResult.reason instanceof Error
                ? routeResult.reason.message
                : 'Unable to calculate route from that start point.';
            useNavStore.getState().showAlert('error', msg);
            useNavStore.getState().setOrigin(null);
            useNavStore.getState().setRoute(null);
          }
          useNavStore.getState().setIsRouting(false);
        } else {
          const placeInfo = await placeInfoPromise;
          useNavStore.getState().setOrigin({
            name: placeInfo.name,
            displayName: placeInfo.displayName,
            coordinates: clickedCoords,
          });
          useNavStore
            .getState()
            .showAlert('info', `Start set to ${placeInfo.name}. Now choose a destination.`);
        }
        return;
      }

      const startCoords = store.origin?.coordinates ?? store.userLocation;
      store.resetSimulation();
      store.setDestination({
        name: 'Dropped Waypoint',
        displayName: `${clickedCoords[1].toFixed(5)}, ${clickedCoords[0].toFixed(5)}`,
        coordinates: clickedCoords,
      });
      store.setIsRouting(true);

      // Run reverse geocode and OSRM route in parallel
      const [placeInfo, routeResult] = await Promise.allSettled([
        reverseGeocode(clickedCoords),
        fetchRoute(startCoords, clickedCoords),
      ]);

      if (routeResult.status === 'fulfilled') {
        if (placeInfo.status === 'fulfilled') {
          useNavStore.getState().setDestination({
            name: placeInfo.value.name,
            displayName: placeInfo.value.displayName,
            coordinates: clickedCoords,
          });
        }
        useNavStore.getState().setRoute(routeResult.value);
      } else {
        const msg =
          routeResult.reason instanceof Error
            ? routeResult.reason.message
            : 'Unable to calculate route to that point.';
        useNavStore.getState().showAlert('error', msg);
        useNavStore.getState().setDestination(null);
        useNavStore.getState().setRoute(null);
      }

      useNavStore.getState().setIsRouting(false);
    });

    // Create custom pulsing Neon Cyan user marker
    const markerEl = document.createElement('div');
    markerEl.className = 'vice-user-marker';
    markerEl.innerHTML = `
      <div class="vice-user-marker-pulse"></div>
      <div class="vice-user-marker-core"></div>
    `;

    userMarkerRef.current = new maplibregl.Marker({
      element: markerEl,
      anchor: 'center',
      pitchAlignment: 'map',
      rotationAlignment: 'map',
    })
      .setLngLat(initialLocation)
      .addTo(map);

    map.once('load', () => {
      map.resize();
    });

    const resizeObserver = new ResizeObserver(() => {
      map.resize();
    });
    resizeObserver.observe(mapContainerRef.current);

    return () => {
      resizeObserver.disconnect();
      userMarkerRef.current?.remove();
      userMarkerRef.current = null;
      styleLoadedRef.current = false;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Make 3D buildings semi-translucent during active Demo Drive for road readability
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current) return;
    setBuildingsDriveMode(map, simulationStatus === 'playing', theme);
  }, [simulationStatus, theme]);

  // Switch between Vice City Light and Dark styles when theme changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || appliedThemeRef.current === theme) return;

    appliedThemeRef.current = theme;
    styleLoadedRef.current = false;
    map.setStyle(
      theme === 'light' ? OPENFREEMAP_LIGHT_STYLE : OPENFREEMAP_DARK_STYLE
    );
  }, [theme]);

  // Sync active start marker position (snap to route start when a route exists so it never drifts on zoom)
  useEffect(() => {
    if (!userMarkerRef.current) return;
    const coords = route?.geometry.geometry.coordinates;
    const startPoint =
      coords && coords.length >= 2
        ? (coords[0] as [number, number])
        : activeOriginCoords;
    userMarkerRef.current.setLngLat(startPoint);
  }, [activeOriginCoords, route]);

  // Sync WebGL destination endpoint (locked to route endpoint in exact same WebGL projection)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current) return;

    ensureRouteLayers(map);
    if (!destination) {
      syncDestSource(map, null);
      return;
    }

    const coords = route?.geometry.geometry.coordinates;
    const endPoint =
      coords && coords.length >= 2
        ? (coords[coords.length - 1] as [number, number])
        : destination.coordinates;

    syncDestSource(map, endPoint);
  }, [destination, route]);

  // Sync Neon Pink route GeoJSON and fit bounds
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current) return;

    ensureRouteLayers(map);
    const source = map.getSource(ROUTE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    if (!source) return;

    if (!route) {
      source.setData(EMPTY_ROUTE_GEOJSON);
      return;
    }

    source.setData(route.geometry);

    const coords = route.geometry.geometry.coordinates;
    if (coords.length >= 2) {
      const bounds = new maplibregl.LngLatBounds(
        coords[0] as [number, number],
        coords[0] as [number, number]
      );
      for (const coord of coords) {
        bounds.extend(coord as [number, number]);
      }
      map.fitBounds(bounds, {
        padding: { top: 110, bottom: 130, left: 60, right: 60 },
        pitch: useNavStore.getState().mapMode === '3D' ? 45 : 0,
        duration: 950,
        maxZoom: 16,
      });
    }
  }, [route]);

  // Smoothly transition between 2D and 3D map perspectives (when not actively driving)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || useNavStore.getState().simulationStatus === 'playing') return;

    map.easeTo({
      pitch: mapMode === '3D' ? 58 : 0,
      bearing: mapMode === '3D' ? -17 : 0,
      duration: 850,
      easing: (t) => 1 - Math.pow(1 - t, 3),
    });
  }, [mapMode]);

  // Handle HUD 360-degree rotate button requests
  useEffect(() => {
    if (!rotateRequest) return;
    const map = mapRef.current;
    if (!map) return;

    map.easeTo({
      bearing: map.getBearing() + rotateRequest.deltaDeg,
      duration: 280,
      easing: (t) => 1 - Math.pow(1 - t, 2),
    });
  }, [rotateRequest]);

  // Recenter camera on user location when requested
  useEffect(() => {
    if (cameraRecenterNonce === 0) return;
    const map = mapRef.current;
    if (!map) return;

    const currentMode = useNavStore.getState().mapMode;
    map.flyTo({
      center: activeOriginCoords,
      zoom: 15.6,
      pitch: currentMode === '3D' ? 58 : 0,
      bearing: currentMode === '3D' ? -17 : 0,
      speed: 1.4,
      curve: 1.3,
      essential: true,
    });
  }, [cameraRecenterNonce, activeOriginCoords]);

  return (
    <div
      className="absolute inset-0 w-full h-full"
      onContextMenu={(e) => e.preventDefault()}
    >
      <div ref={mapContainerRef} className="w-full h-full" />
    </div>
  );
}
