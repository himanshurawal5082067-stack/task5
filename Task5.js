/* ============================================================
   ATMOS — Live Weather Telemetry
   Pure vanilla JS. No frameworks, no build step.

   Everything below is organised into small, single-purpose
   functions so the async flow is easy to follow:

     handleSearch()      -> reads the input, kicks everything off
     geocodeCity()        -> turns "Agra" into lat/lon
     fetchWeather()        -> pulls live weather for that lat/lon
     showSkeleton()          -> UI state while waiting
     showError()               -> UI state on failure
     renderWeather()             -> UI state on success
     startAutoRefresh()             -> keeps the feed "live"

   State machine for the console at any moment is exactly ONE of:
   empty  ->  loading (skeleton)  ->  content   OR   error
============================================================ */

// ---------- Grab every DOM node we'll touch, once, up front ----------
const form            = document.getElementById('search-form');
const cityInput        = document.getElementById('city-input');
const searchBtn         = document.getElementById('search-btn');
const statusBanner        = document.getElementById('status-banner');
const statusText           = document.getElementById('status-text');
const skeletonEl             = document.getElementById('skeleton');
const emptyStateEl             = document.getElementById('empty-state');
const contentEl                  = document.getElementById('content');

const locNameEl   = document.getElementById('loc-name');
const locMetaEl    = document.getElementById('loc-meta');
const syncTimeEl    = document.getElementById('sync-time');
const tempValueEl    = document.getElementById('temp-value');
const unitToggleEl    = document.getElementById('unit-toggle');
const conditionLabelEl = document.getElementById('condition-label');
const feelsLikeEl        = document.getElementById('feels-like');
const humidityEl          = document.getElementById('humidity');
const windEl               = document.getElementById('wind');
const precipEl               = document.getElementById('precip');
const hourlyStripEl            = document.getElementById('hourly-strip');
const clockValueEl               = document.getElementById('clock-value');

// ---------- Mutable module state ----------
// We keep the *raw* Celsius weather payload as the single source of
// truth, and only convert to Fahrenheit at render time. That way the
// unit toggle never has to re-fetch anything.
let currentWeatherData = null;   // last successful API response
let currentCoords      = null;   // { lat, lon, label, country }
let displayUnit         = 'C';    // 'C' or 'F'
let refreshTimer          = null;  // setInterval handle for auto-refresh
let inFlightController      = null; // AbortController for the active fetch

// WMO weather codes -> human label + emoji icon.
// (Open-Meteo returns a numeric "weathercode", not a text description,
// so we translate it ourselves — this is exactly the kind of mapping
// table you'll see in real production weather UIs.)
const WEATHER_CODES = {
  0: ['Clear sky', '☀️'],
  1: ['Mainly clear', '🌤️'],
  2: ['Partly cloudy', '⛅'],
  3: ['Overcast', '☁️'],
  45: ['Fog', '🌫️'],
  48: ['Depositing rime fog', '🌫️'],
  51: ['Light drizzle', '🌦️'],
  53: ['Moderate drizzle', '🌦️'],
  55: ['Dense drizzle', '🌧️'],
  61: ['Slight rain', '🌧️'],
  63: ['Moderate rain', '🌧️'],
  65: ['Heavy rain', '🌧️'],
  71: ['Slight snow', '🌨️'],
  73: ['Moderate snow', '🌨️'],
  75: ['Heavy snow', '❄️'],
  80: ['Rain showers', '🌦️'],
  81: ['Moderate showers', '🌧️'],
  82: ['Violent showers', '⛈️'],
  95: ['Thunderstorm', '⛈️'],
  96: ['Thunderstorm + hail', '⛈️'],
  99: ['Severe thunderstorm', '⛈️'],
};
function describeWeatherCode(code) {
  return WEATHER_CODES[code] || ['Unknown conditions', '❔'];
}

/* ============================================================
   1. LIVE CLOCK
   Just cosmetic, but it reinforces the "telemetry console" feel
   and gives us a cheap way to prove the page itself is "alive"
   even between refresh cycles.
============================================================ */
function tickClock() {
  const now = new Date();
  clockValueEl.textContent = now.toLocaleTimeString('en-GB', { hour12: false });
}
tickClock();
setInterval(tickClock, 1000);

/* ============================================================
   2. UI STATE HELPERS
   Only one of these three blocks is visible at a time.
============================================================ */
function showSkeleton() {
  emptyStateEl.style.display = 'none';
  contentEl.style.display = 'none';
  skeletonEl.classList.add('visible');
  hideStatus();
}

function showContent() {
  skeletonEl.classList.remove('visible');
  emptyStateEl.style.display = 'none';
  contentEl.style.display = 'block';
}

function showEmpty() {
  skeletonEl.classList.remove('visible');
  contentEl.style.display = 'none';
  emptyStateEl.style.display = 'block';
}

function showStatus(message) {
  statusText.textContent = message;
  statusBanner.classList.add('visible');
}

function hideStatus() {
  statusBanner.classList.remove('visible');
}

/* ============================================================
   3. NETWORK LAYER
   Both functions:
     - use async/await over fetch()
     - check response.ok and throw a descriptive Error on 4xx/5xx
     - accept an AbortSignal so a stale request can be cancelled
       (important once auto-refresh + manual search can overlap)
============================================================ */

// Turns a free-text city name into coordinates.
// Open-Meteo's geocoding endpoint needs no API key.
async function geocodeCity(cityName, signal) {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cityName)}&count=1&language=en&format=json`;

  let response;
  try {
    response = await fetch(url, { signal });
  } catch (networkErr) {
    // fetch() itself throws on DNS failure / offline / CORS-blocked / aborted
    if (networkErr.name === 'AbortError') throw networkErr; // let caller handle silently
    throw new Error('Network dropout — could not reach the geocoding service. Check your connection.');
  }

  if (!response.ok) {
    // HTTP-level failure (4xx/5xx) — fetch() does NOT throw for these on its own,
    // so we have to check response.ok manually and raise it ourselves.
    throw new Error(`Geocoding service returned an error (HTTP ${response.status}).`);
  }

  const data = await response.json();

  if (!data.results || data.results.length === 0) {
    // Not a network/HTTP failure — a valid response telling us "no match".
    // This is the "invalid search input" edge case from the brief.
    throw new Error(`No city found matching "${cityName}". Check the spelling and try again.`);
  }

  const match = data.results[0];
  return {
    lat: match.latitude,
    lon: match.longitude,
    label: match.name,
    country: match.country || match.country_code || '',
    admin: match.admin1 || '',
  };
}

// Pulls current + hourly weather for a given lat/lon.
async function fetchWeather(lat, lon, signal) {
  const params = new URLSearchParams({
    latitude: lat,
    longitude: lon,
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code,precipitation_probability',
    hourly: 'temperature_2m,precipitation_probability',
    timezone: 'auto',
    forecast_days: '1',
  });
  const url = `https://api.open-meteo.com/v1/forecast?${params.toString()}`;

  let response;
  try {
    response = await fetch(url, { signal });
  } catch (networkErr) {
    if (networkErr.name === 'AbortError') throw networkErr;
    throw new Error('Network dropout — could not reach the weather service. Check your connection.');
  }

  if (!response.ok) {
    throw new Error(`Weather service returned an error (HTTP ${response.status}). Try again shortly.`);
  }

  return response.json();
}

/* ============================================================
   4. RENDERING
   Pure functions of (data) -> DOM. No fetching happens in here.
============================================================ */
function celsiusToFahrenheit(c) {
  return (c * 9) / 5 + 32;
}

function formatTemp(celsiusValue) {
  const value = displayUnit === 'C' ? celsiusValue : celsiusToFahrenheit(celsiusValue);
  return Math.round(value);
}

function renderWeather(coords, data) {
  currentCoords = coords;
  currentWeatherData = data;

  const current = data.current;
  const [conditionText, icon] = describeWeatherCode(current.weather_code);

  // --- header ---
  locNameEl.textContent = `${coords.label}${coords.country ? ', ' + coords.country : ''}`;
  locMetaEl.textContent = `${coords.lat.toFixed(2)}°, ${coords.lon.toFixed(2)}° · ${data.timezone}`;

  // --- big readout ---
  tempValueEl.textContent = formatTemp(current.temperature_2m);
  unitToggleEl.textContent = `°${displayUnit}`;
  conditionLabelEl.textContent = `${icon} ${conditionText}`;

  // --- grid cells ---
  feelsLikeEl.textContent = `${formatTemp(current.apparent_temperature)}°${displayUnit}`;
  humidityEl.textContent = `${current.relative_humidity_2m}%`;
  windEl.textContent = `${current.wind_speed_10m} km/h`;
  precipEl.textContent = `${current.precipitation_probability ?? 0}%`;

  // --- hourly strip: next 6 hourly entries from "now" ---
  hourlyStripEl.innerHTML = ''; // clear previous render before injecting fresh nodes
  const nowHourIndex = data.hourly.time.findIndex(t => new Date(t) >= new Date(data.current.time));
  const startIndex = Math.max(nowHourIndex, 0);
  const slice = data.hourly.time.slice(startIndex, startIndex + 6);

  slice.forEach((isoTime, i) => {
    const idx = startIndex + i;
    const hourTemp = data.hourly.temperature_2m[idx];
    const chip = document.createElement('div');
    chip.className = 'hour-chip';

    const timeLabel = new Date(isoTime).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

    const timeEl = document.createElement('div');
    timeEl.className = 'h-time';
    timeEl.textContent = timeLabel;

    const tempEl = document.createElement('div');
    tempEl.className = 'h-temp';
    tempEl.textContent = `${formatTemp(hourTemp)}°`;

    chip.appendChild(timeEl);
    chip.appendChild(tempEl);
    hourlyStripEl.appendChild(chip);
  });

  syncTimeEl.textContent = new Date().toLocaleTimeString('en-GB', { hour12: false });

  showContent();
  hideStatus();
}

// Re-render using whatever data we already have, just in the other unit.
// No network call needed — this is why we kept currentWeatherData around.
unitToggleEl.addEventListener('click', () => {
  if (!currentWeatherData) return;
  displayUnit = displayUnit === 'C' ? 'F' : 'C';
  renderWeather(currentCoords, currentWeatherData);
});

/* ============================================================
   5. ORCHESTRATION
   This is the function the brief calls "async ingestion":
   geocode -> fetch -> render, wrapped in try/catch, with a
   loading state around the whole thing.
============================================================ */
async function loadWeatherFor(cityName) {
  // Cancel any request still in flight (e.g. user searched again
  // quickly, or an auto-refresh fired mid-search) so a slow, stale
  // response can never overwrite a newer one.
  if (inFlightController) {
    inFlightController.abort();
  }
  inFlightController = new AbortController();
  const { signal } = inFlightController;

  showSkeleton();
  searchBtn.disabled = true;

  try {
    const coords = await geocodeCity(cityName, signal);
    const weather = await fetchWeather(coords.lat, coords.lon, signal);
    renderWeather(coords, weather);
    startAutoRefresh(); // (re)start the 60s live-refresh cycle for this location
  } catch (err) {
    if (err.name === 'AbortError') {
      // A newer request superseded this one — not a real error, do nothing.
      return;
    }
    console.error('[ATMOS] load failed:', err);
    showError(err.message || 'Something went wrong fetching that forecast.');
  } finally {
    searchBtn.disabled = false;
  }
}

function showError(message) {
  // On error we deliberately DON'T clear the last-good content if one
  // exists — a stale-but-correct reading beats a blank screen. We only
  // fall back to the empty state if nothing has ever loaded.
  skeletonEl.classList.remove('visible');
  showStatus(`⚠ ${message}`);
  if (currentWeatherData) {
    showContent();
  } else {
    showEmpty();
  }
}

/* ============================================================
   6. AUTO-REFRESH ("live" telemetry)
   Keeps pulling the same coordinates every 60s so the console
   behaves like a real dashboard, not a one-shot lookup.
============================================================ */
function startAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(async () => {
    if (!currentCoords) return;
    if (inFlightController) inFlightController.abort();
    inFlightController = new AbortController();
    try {
      const fresh = await fetchWeather(currentCoords.lat, currentCoords.lon, inFlightController.signal);
      renderWeather(currentCoords, fresh);
    } catch (err) {
      if (err.name === 'AbortError') return;
      // A silent auto-refresh failure shouldn't nuke a perfectly good
      // reading already on screen — just surface a small warning.
      showStatus(`⚠ Auto-refresh failed: ${err.message}`);
    }
  }, 60000);
}

/* ============================================================
   7. FORM WIRING + INPUT VALIDATION
============================================================ */
form.addEventListener('submit', (event) => {
  event.preventDefault(); // stop the page from doing a full reload on submit
  const cityName = cityInput.value.trim();

  if (cityName.length === 0) {
    showError('Type a city name before hitting track.');
    return;
  }
  if (cityName.length < 2) {
    showError('City name looks too short — try the full name.');
    return;
  }

  loadWeatherFor(cityName);
});

// Start on a sensible default so the console isn't empty on first load.
loadWeatherFor('Agra');