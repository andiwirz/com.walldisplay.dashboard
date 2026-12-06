'use strict';

const Homey = require('homey');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');

// Gemeldete Home-Assistant-Version. Clients pruefen sie teils gegen eine
// Mindestversion, deshalb zentral und aktuell gehalten.
// Durchsichtiges 1x1-GIF fuer die Meldepunkte der Anmeldeseite.
const PIXEL_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const HA_VERSION = '2025.12.0';

const DEFAULT_PORT = 7575;

const LOG_BUFFER_SIZE = 200;

class ShellyWallDisplayApp extends Homey.App {

  // ── O(1) ring buffer — no shifting, no splicing ──────────────────────
  _pushLog(level, args) {
    if (!this._logRing) {
      this._logRing  = new Array(LOG_BUFFER_SIZE);
      this._logHead  = 0;   // next write position (mod LOG_BUFFER_SIZE)
      this._logCount = 0;   // how many entries are filled
    }
    let msg = '';
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (i > 0) msg += ' ';
      if (typeof a !== 'object' || a === null) {
        msg += String(a);
      } else {
        try {
          const s = JSON.stringify(a);
          msg += s.length > 150 ? s.slice(0, 150) + '…' : s;
        } catch (_) { msg += '[object]'; }
      }
    }
    this._logRing[this._logHead] = { ts: new Date().toISOString(), level, msg };
    this._logHead = (this._logHead + 1) % LOG_BUFFER_SIZE;
    if (this._logCount < LOG_BUFFER_SIZE) this._logCount++;
  }

  // Returns entries newest-first
  _getLogEntries() {
    if (!this._logRing) return [];
    const out = new Array(this._logCount);
    for (let i = 0; i < this._logCount; i++) {
      // Walk backwards from head
      const idx = (this._logHead - 1 - i + LOG_BUFFER_SIZE) % LOG_BUFFER_SIZE;
      out[i] = this._logRing[idx];
    }
    return out;
  }

  log(...args)   { if (this._debugLogging) this._pushLog('log',   args); super.log(...args);   }
  error(...args) { if (this._debugLogging) this._pushLog('error', args); super.error(...args); }

  async onInit() {
    this.log('Shelly Wall Display App gestartet');
    this.sseClients = new Set();
    // Auto-set weather location from Homey geolocation if not yet configured
    this._initWeatherLocation();

    // Device-Cache (60 s TTL, sofort invalidiert durch device.update-Events)
    this._deviceCache   = null;
    this._deviceCacheTs = 0;
    // Zones-Cache (5 min TTL — Zonen ändern sich selten)
    this._zonesCache   = null;
    this._zonesCacheTs = 0;
    // Static-File-Cache — Dateien einmal von Disk lesen, dann im Memory halten
    this._staticCache = new Map();
    // SSE-Filter: Vereinigungsmenge aller in irgendeinem Profil sichtbaren Geräte.
    // null = kein Filter (mind. ein Profil zeigt alle Geräte).
    this._relevantDeviceIds = null;
    // Debounce-Timer für Settings-Cache-Updates
    this._flowCacheTimer   = null;
    this._deviceCacheTimer = null;
    // Owner-Token-Cache (5 min TTL — Token ändert sich selten)
    this._ownerToken   = null;
    this._ownerTokenTs = 0;
    // Einmaliger HTTPS-Agent für Flow-Trigger (Connection-Pool-Reuse)
    this._httpsAgent = new (require('https').Agent)({ rejectUnauthorized: false });
    // node-fetch einmal laden
    this._nodeFetch = require('node-fetch');

    // Standardwerte für neue Settings vorbelegen, damit Homey.get() nie auf null trifft
    const settingDefaults = {
      accentColor: '#F5A623',
      tileRadius:  'rounded',
      fontSize:    1,
    };
    for (const [key, val] of Object.entries(settingDefaults)) {
      if (this.homey.settings.get(key) == null) {
        this.homey.settings.set(key, val);
      }
    }

    // Letztes Auffangnetz. Der Anfrage-Handler hat seinen eigenen Fangzweig,
    // aber auch ein Zeitgeber oder ein Ereignis-Rueckruf kann eine Zusage
    // ablehnen, die niemand abfaengt — und das beendet seit Node 15 den ganzen
    // Prozess. Fuer ein Wanddisplay, das rund um die Uhr laeuft, ist eine Zeile
    // im Log allemal besser als ein Neustart mitten im Betrieb. Bewusst nur
    // unhandledRejection: ein uncaughtException hinterlaesst moeglicherweise
    // einen unbrauchbaren Zustand, den zu verschweigen schlimmer waere.
    process.on('unhandledRejection', (grund) => {
      this.error('Unbehandelte Ablehnung:', (grund && grund.message) || grund);
    });

    await this._initHomeyApi();

    const port = this.homey.settings.get('port') || DEFAULT_PORT;
    try {
      await this._startServer(port);
    } catch (err) {
      this.error('Server-Start fehlgeschlagen:', err.message);
      return;
    }

    // ── Flow Action: Show Camera on Dashboard ──────────────────────
    const showCameraAction = this.homey.flow.getActionCard('show_camera');
    showCameraAction.registerRunListener(async (args) => {
      const { device, display, duration } = args;
      const targetIp = display && display.id !== '__all__' ? display.id : null;
      // duration kam erst spaeter dazu. Flows, die vor dem Update angelegt
      // wurden, liefern hier undefined — dann bleibt das Bild offen wie bisher.
      const secs = Number.isFinite(duration) ? Math.max(0, Math.round(duration)) : 0;
      this._broadcastSSE({
        type: 'show_camera',
        deviceId: device.id,
        deviceName: device.name,
        duration: secs,
        targetIp,
      });
      return true;
    });
    showCameraAction.registerArgumentAutocompleteListener('device', async (query) => {
      const devices = await this._getDevicesCache();
      return Object.values(devices)
        .filter((d) => {
          const cls = d.virtualClass || d.class;
          return cls === 'camera' || cls === 'doorbell';
        })
        .filter((d) => !query || d.name.toLowerCase().includes(query.toLowerCase()))
        .map((d) => ({ name: d.name, id: d.id }));
    });
    showCameraAction.registerArgumentAutocompleteListener('display', async (query) => {
      const profiles = this.homey.settings.get('displayProfiles') || [];
      const results = [{ name: 'All displays', id: '__all__' }];
      profiles.forEach((p) => {
        if (p.ip) results.push({ name: p.name || p.ip, id: p.ip });
      });
      if (!query) return results;
      const q = query.toLowerCase();
      return results.filter((r) => r.name.toLowerCase().includes(q));
    });

    // ── Flow Action: Show Message on Dashboard ──────────────────────
    const showMessageAction = this.homey.flow.getActionCard('show_message');
    showMessageAction.registerRunListener(async (args) => {
      const { message, duration, display } = args;
      const targetIp = display && display.id !== '__all__' ? display.id : null;
      this._broadcastSSE({ type: 'show_message', message, duration: duration || 0, targetIp });
      return true;
    });
    showMessageAction.registerArgumentAutocompleteListener('display', async (query) => {
      const profiles = this.homey.settings.get('displayProfiles') || [];
      const results = [{ name: 'All displays', id: '__all__' }];
      profiles.forEach((p) => {
        if (p.ip) results.push({ name: p.name || p.ip, id: p.ip });
      });
      if (!query) return results;
      const q = query.toLowerCase();
      return results.filter((r) => r.name.toLowerCase().includes(q));
    });

    // Load debug-logging flag (default: off)
    this._debugLogging = this.homey.settings.get('debugLogging') === true;

    this.homey.settings.on('set', (key) => {
      if (key === 'port') {
        const newPort = this.homey.settings.get('port') || DEFAULT_PORT;
        this._restartServer(newPort).catch((e) => this.error('Server-Neustart fehlgeschlagen:', e.message));
      }
      if (key === 'debugLogging') {
        this._debugLogging = this.homey.settings.get('debugLogging') === true;
        if (!this._debugLogging) {
          // Clear the buffer immediately when logging is turned off
          this._logRing  = null;
          this._logHead  = 0;
          this._logCount = 0;
        }
      }
      // SSE-Filter neu berechnen wenn sich Profile oder Geräteauswahl ändern (#9)
      if (key === 'displayProfiles' || key === 'defaultProfileDevices' || key === 'enabledDevices') {
        this._buildRelevantDeviceIds();
      }
      // Sprachwechsel wirkt sich auf jeden gerenderten Text aus — die Clients
      // holen ihre Einstellungen sonst erst beim 15-Minuten-Reload neu.
      if (key === 'dashboardLang') {
        this._broadcastSSE({ type: 'settings.reload' });
      }
    });
  }

  async _initHomeyApi() {
    try {
      // Direkt HomeyAPI-Klasse laden (nicht index.js), da index.js HomeyAPIV3
      // eager-loaded, welches socket.io-client benötigt – diese Sub-Dependency
      // fehlt im Homey-Runtime-Environment.
      const HomeyAPI = require('homey-api/lib/HomeyAPI/HomeyAPI');
      this.homeyApi = await HomeyAPI.createAppAPI({ homey: this.homey });
      this.homeyBaseUrl = await this.homey.api.getLocalUrl();
      this.log('Homey API verbunden');

      // ── Full device-object changes (name, zone, available …) ────────────────
      // NOTE: device.update fires on EVERY capability change (Homey updates the full
      // device object each time). Broadcasting capabilitiesObj here would duplicate
      // every makeCapabilityInstance event with a much larger JSON payload.
      // → Only broadcast when `available` actually changes; cap-value updates are
      //   already handled by makeCapabilityInstance with a minimal payload.
      this._deviceAvailable = {};   // tracks last known available state per device id
      this.homeyApi.devices.on('device.update', (device) => {
        const prev = this._deviceAvailable[device.id];
        const curr = device.available;
        // Always keep cache current
        // Only update availability — capability values are kept fresh by makeCapabilityInstance.
        // Replacing capabilitiesObj here on every device.update (which fires on every cap change)
        // creates unnecessary object churn with no benefit.
        if (this._deviceCache && this._deviceCache[device.id]) {
          this._deviceCache[device.id].available = curr;
        }
        this._deviceAvailable[device.id] = curr;
        // Only broadcast when availability actually changes (avoids duplicate SSE per cap update)
        if (prev === curr) return;
        if (this._relevantDeviceIds !== null && !this._relevantDeviceIds.has(device.id)) return;
        this._broadcastSSE({ type: 'device.update', device: { id: device.id, available: curr } });
      });

      // SSE-Filter initial befüllen (nach API-Init, damit Settings bereits geladen sind)
      this._buildRelevantDeviceIds();

      // Gerät hinzugefügt/entfernt: Cache invalidieren + Settings mit Debounce aktualisieren
      this.homeyApi.devices.on('device.create', async (device) => {
        this._deviceCache = null;
        this._scheduleDeviceCacheUpdate();
        this._subscribeDeviceCapabilities(device);
      });
      this.homeyApi.devices.on('device.delete', () => {
        this._deviceCache = null;
        this._scheduleDeviceCacheUpdate();
      });

      // ── Per-device capability subscriptions (real-time fast path) ────────────
      // device.on('capability') fires immediately on any value change.
      // Manager-level 'device.capability.update' does NOT exist in homey-api V3.
      this._subscribeAllDeviceCapabilities().catch((e) =>
        this.error('Capability-Subscriptions Fehler:', e.message)
      );

      // Initiales Befüllen des Caches (ohne await — App soll nicht blockieren)
      this._updateDeviceSettingsCache().catch((e) =>
        this.error('Device-Settings-Cache Fehler:', e.message)
      );

      // Flow-Cache befüllen
      this._updateFlowSettingsCache().catch((e) =>
        this.error('Flow-Settings-Cache Fehler:', e.message)
      );
      // Flow-Cache nur bei strukturellen Änderungen (erstellt/gelöscht) aktualisieren.
      // flow.update wird NICHT abonniert — es feuert bei jeder Ausführung (lastExecuted-Update)
      // und würde bei aktiver Energieautomation dauernd getFlows()+getAdvancedFlows() auslösen.
      try {
        this.homeyApi.flow.on('flow.create', () => this._scheduleFlowCacheUpdate());
        this.homeyApi.flow.on('flow.delete', () => this._scheduleFlowCacheUpdate());
      } catch (_) {}

      // Mood-Cache befuellen
      this._updateMoodSettingsCache().catch((e) =>
        this.error('Mood-Settings-Cache Fehler:', e.message)
      );
      // Moods aendern sich nur bei Struktur-Aenderungen. mood.update wird
      // mitgenommen, da ein Mood beim Ausloesen keinen lastExecuted-Stempel
      // bekommt (anders als Flows) und Umbenennungen sichtbar werden sollen.
      try {
        this.homeyApi.moods.on('mood.create', () => this._scheduleMoodCacheUpdate());
        this.homeyApi.moods.on('mood.delete', () => this._scheduleMoodCacheUpdate());
        this.homeyApi.moods.on('mood.update', () => this._scheduleMoodCacheUpdate());
      } catch (_) {}
    } catch (err) {
      this.error('Homey API Fehler:', err.message);
    }
  }

  // Schreibt alle Geräte + Zonen als kompakte JSON-Arrays in Homey-Settings.
  // Wird bei App-Start, device.create und device.delete aufgerufen.
  async _updateDeviceSettingsCache() {
    if (!this.homeyApi) return;
    const devMap  = await this.homeyApi.devices.getDevices();
    const zoneMap = await this.homeyApi.zones.getZones();
    const devices = Object.values(devMap).map((d) => ({
      id:    d.id,
      name:  d.name,
      zone:  d.zone,
      class: d.virtualClass || d.class,
      icon:  this._buildIconUrl(d.iconOverride || (d.iconObj ? d.iconObj.url : null)),
    }));
    const zones = Object.values(zoneMap).map((z) => ({
      id:     z.id,
      name:   z.name,
      parent: z.parent || null,
    }));
    this.homey.settings.set('cachedDevices', devices);
    this.homey.settings.set('cachedZones',   zones);
    this.log(`Device-Settings-Cache aktualisiert: ${devices.length} Geräte, ${zones.length} Zonen`);
  }

  // Schreibt alle triggerbaren Flows (Basic + Advanced) in Homey-Settings-Cache.
  // Nur triggerable:true Flows werden gespeichert — reduziert Cache-Grösse und
  // macht das filter() in /api/flows überflüssig.
  // Basic und Advanced Flows werden parallel geladen (Promise.all).
  async _updateFlowSettingsCache() {
    if (!this.homeyApi) return;

    // Ordner-Namen vorab laden für lesbare Anzeige
    let folderMap = {};
    try {
      const folders = await this.homeyApi.flow.getFlowFolders();
      for (const f of Object.values(folders)) folderMap[f.id] = f.name;
    } catch (_) {}

    // Basic und Advanced Flows parallel laden
    const [basicFlows, advFlows] = await Promise.all([
      this.homeyApi.flow.getFlows().catch(() => ({})),
      this.homeyApi.flow.getAdvancedFlows().catch(() => ({})),
    ]);

    const flows = [];
    for (const f of Object.values(basicFlows)) {
      if (f.triggerable === false) continue; // nicht triggerbar → überspringen (D)
      flows.push({
        id:     f.id,
        name:   f.name,
        folder: (f.folder && folderMap[f.folder]) || null,
        type:   'flow',
      });
    }
    for (const f of Object.values(advFlows)) {
      if (f.triggerable === false) continue;
      flows.push({
        id:     f.id,
        name:   f.name,
        folder: (f.folder && folderMap[f.folder]) || null,
        type:   'advancedflow',
      });
    }

    flows.sort((a, b) => a.name.localeCompare(b.name));
    this.homey.settings.set('cachedFlows', flows);
    // Clients halten die Flow-Liste im Speicher — Bescheid geben.
    this._broadcastSSE({ type: 'lists.changed' });
    this.log(`Flow-Settings-Cache aktualisiert: ${flows.length} triggerbare Flows`);
  }

  // Schreibt alle Moods als kompaktes Array in die Homey-Settings.
  // Ein Mood traegt eine zone-ID; der Zonenname wird fuer die Anzeige
  // aufgeloest, analog zum Ordnernamen bei Flows.
  async _updateMoodSettingsCache() {
    if (!this.homeyApi) return;

    let zoneMap = {};
    try {
      const zones = await this.homeyApi.zones.getZones();
      for (const z of Object.values(zones)) zoneMap[z.id] = z.name;
    } catch (_) {}

    const raw = await this.homeyApi.moods.getMoods().catch(() => ({}));
    const moods = [];
    for (const m of Object.values(raw)) {
      moods.push({
        id:   m.id,
        name: m.name,
        zone: (m.zone && zoneMap[m.zone]) || null,
        zoneId: m.zone || null,
      });
    }

    moods.sort((a, b) => a.name.localeCompare(b.name));
    this.homey.settings.set('cachedMoods', moods);
    this._broadcastSSE({ type: 'lists.changed' });
    this.log(`Mood-Settings-Cache aktualisiert: ${moods.length} Moods`);
  }

  async _startServer(port) {
    // _handleRequest ist async, und seine Zusage wurde bisher weggeworfen. Ein
    // einziger Fehler in einer einzigen Anfrage wurde damit zu einer
    // unbehandelten Ablehnung — und die beendet seit Node 15 den Prozess. Homey
    // startet die App dann neu; ein Display, das genau in diesem Fenster neu
    // laedt, bekommt ERR_CONNECTION_ABORTED und bleibt auf der Fehlerseite
    // stehen, bis jemand von Hand neu laedt. Genau das wurde gemeldet.
    this.server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((e) => {
        this.error(`Fehler bei ${req.method} ${req.url}:`, (e && e.message) || e);
        // Sind die Header schon draussen, laesst sich nichts mehr sagen — dann
        // nur noch die Verbindung schliessen, statt beim Versuch zu scheitern.
        if (res.headersSent) { res.destroy(); return; }
        try {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Internal Server Error');
        } catch (_) {
          res.destroy();
        }
      });
    });
    // Node schliesst untaetige Keep-Alive-Verbindungen nach 5 s. Ein Client, der
    // die Verbindung genau in dem Moment wiederverwendet, bekommt ein RST — im
    // Browser net::ERR_CONNECTION_RESET, im Android-WebView ERROR_CONNECT (-6).
    // 65 s liegt ueber dem, was gaengige Clients halten. headersTimeout muss
    // darueber liegen, sonst greift er zuerst und das Rennen ist wieder da.
    this.server.keepAliveTimeout = 65000;
    this.server.headersTimeout = 66000;
    await new Promise((resolve, reject) => {
      this.server.listen(port, (err) => {
        if (err) return reject(err);
        resolve();
      });
      this.server.once('error', reject);
    });
    const homeyHost = this._getLanIP() || 'homey.local';
    const url = `http://${homeyHost}:${port}`;
    // WebSocket-Server (HA-Protokoll) auf demselben Port
    this.wss = new WebSocket.Server({ server: this.server });
    this.wss.on('connection', (ws, req) => this._handleWebSocket(ws, req));
    // Globaler SSE-Heartbeat — ein einziger Timer für alle verbundenen Clients
    if (this._sseHeartbeat) clearInterval(this._sseHeartbeat);
    this._sseHeartbeat = setInterval(() => {
      for (const client of this.sseClients) {
        try { client.write(':\n\n'); } catch (_) { this.sseClients.delete(client); }
      }
    }, 25000);
    this.log(`Dashboard läuft auf: ${url} (App ${this._appVersion()})`);
    this.homey.settings.set('currentUrl', url);
  }

  async _restartServer(port) {
    if (this.server) {
      await new Promise((resolve) => this.server.close(resolve));
    }
    await this._startServer(port);
  }

  async _handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');

    // HA-kompatible Security-Header
    // CORS offen lassen: Homey Settings-Seite wird von my.homey.app geladen und
    // benötigt Cross-Origin-Zugriff auf die lokale API. Auf einem lokalen Heimserver
    // ist '*' vertretbar, da der Port nicht aus dem Internet erreichbar ist.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Server', '');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const auth = req.headers['authorization'] ? ' [Bearer]' : '';
    // Die Browser-Version steht im User-Agent ganz hinten. Mit 120 Zeichen war
    // sie bei einem Android-WebView immer noch abgeschnitten ("Version/4.0
    // Chro"), deshalb 200 — genau diese Zahl entscheidet, welche CSS- und
    // JS-Moeglichkeiten auf einem Display zur Verfuegung stehen.
    const ua = req.headers['user-agent'] ? ` UA:${req.headers['user-agent'].substring(0, 200)}` : '';
    if (!ShellyWallDisplayApp.SILENT_PATHS.has(url.pathname)) {
      this.log(`${req.method} ${url.pathname}${auth}${ua}`);
    }

    // Anmeldeablauf im Detail: Der Melder aus Issue 20 bekommt die Seite nie
    // gerendert, obwohl der Server sie vollstaendig schreibt — und die Fehlerart
    // wechselte mit dem Framing (chunked: Reset, Content-Length: Haengen). Das
    // riecht nach einem Zwischenglied zwischen Server und Renderer. Die Header
    // verraten, WER anfragt: X-Requested-With nennt das Android-Paket eines
    // WebViews, Sec-Fetch-Dest eine echte Chromium-Navigation, HTTP/1.0 einen
    // Proxy. finish/close zeigen, ob die Bytes den Server ueberhaupt verlassen.
    if (url.pathname.startsWith('/auth/')) {
      const kopf = Object.keys(req.headers)
        .filter((k) => k !== 'user-agent')
        .map((k) => `${k}=${String(req.headers[k]).substring(0, 120)}`)
        .join(' | ');
      this.log(`  ↳ HTTP/${req.httpVersion} von ${req.socket.remoteAddress} — ${kopf}`);
      // Den Rumpf mitlesen, ohne ihn dem Handler wegzunehmen: 'data' hoert nur
      // zu. Was der Client hier schickt, ist die einzige offene Frage im
      // Anmeldeablauf — bisher wissen wir nur, dass es 151 Byte sind.
      // Passwortartige Felder werden unkenntlich gemacht, es soll nichts
      // Vertrauliches im Log landen.
      if (req.method === 'POST') {
        let mitschnitt = '';
        req.on('data', (stueck) => {
          if (mitschnitt.length < 600) mitschnitt += stueck.toString('utf8');
        });
        req.on('end', () => {
          if (!mitschnitt) return;
          const sauber = mitschnitt
            .replace(/("(?:password|passwort|secret|token|code)"\s*:\s*")[^"]*/gi, '$1…')
            .substring(0, 600);
          this.log(`  ↳ Rumpf (${Buffer.byteLength(mitschnitt)} B): ${sauber}`);
        });
      }
      const t0 = Date.now();
      res.once('finish', () => this.log(
        `  ↳ Antwort fertig nach ${Date.now() - t0} ms, ${req.socket.bytesWritten} B auf dem Socket`));
      req.socket.once('close', (hadError) => this.log(
        `  ↳ Socket zu nach ${Date.now() - t0} ms${hadError ? ' — MIT FEHLER' : ''}`));
    }

    if (url.pathname === '/ping') {
      res.setHeader('Content-Type', 'text/plain');
      res.writeHead(200);
      res.end('pong');
      return;
    }

    if (url.pathname === '/events') {
      return this._handleSSE(req, res);
    }

    // Home-Assistant-Clients holen /manifest.json bei der Identitaetspruefung.
    // Ohne diesen Zweig landet der Pfad im statischen Handler und wird zu 404 —
    // im dashboard-Ordner liegt nur manifest.webmanifest.
    if (url.pathname === '/manifest.json') {
      // Feld fuer Feld an einem echten Home Assistant abgeglichen. Der Melder-Log
      // zeigt, dass die Android-App nach dem Anmeldesprung genau diesen Pfad
      // nativ abruft (UA Dalvik/2.1.0) und danach abbricht — das ist ihre
      // "Home Assistant verification". Entscheidend ist vermutlich
      // related_applications: dort findet die App ihre eigene Paket-ID wieder.
      // Nur die Icon-Pfade bleiben unsere, weil /static/icons/… hier nicht liegt.
      // Das Dashboard verlinkt manifest.webmanifest, ist davon also nicht betroffen.
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      const manifest = JSON.stringify({
        background_color: '#FFFFFF',
        description: 'Home automation platform that puts local control and privacy first.',
        dir: 'ltr',
        display: 'standalone',
        icons: [
          { purpose: 'any', sizes: '192x192', src: '/icon-192.png', type: 'image/png' },
          { purpose: 'any', sizes: '512x512', src: '/icon-512.png', type: 'image/png' },
          { purpose: 'maskable', sizes: '192x192', src: '/icon-192.png', type: 'image/png' },
          { purpose: 'maskable', sizes: '512x512', src: '/icon-512.png', type: 'image/png' },
        ],
        id: '/?homescreen=1',
        lang: 'en-US',
        name: 'Home Assistant',
        prefer_related_applications: true,
        related_applications: [
          { id: 'io.homeassistant.companion.android', platform: 'play' },
        ],
        short_name: 'Home Assistant',
        start_url: '/?homescreen=1',
        theme_color: '#2980b9',
      });
      // Wie beim echten Home Assistant (Content-Length: 1668) eine explizite
      // Laenge statt chunked — der native Client des Displays holt diese Datei.
      res.setHeader('Content-Length', Buffer.byteLength(manifest));
      res.writeHead(200);
      res.end(manifest);
      return;
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) {
      return this._handleAPI(req, res, url);
    }

    // Ein echtes Home Assistant beantwortet seine Panel-Routen (/lovelace, /config,
    // /history …) mit derselben Seite wie /. Clients springen nach der Anmeldung
    // direkt dorthin; ohne diesen Zweig landen sie im 404 des statischen Handlers.
    if (ShellyWallDisplayApp.PANEL_PATHS.has(url.pathname)) {
      return this._serveStatic(res, '/index.html', req);
    }

    // Unterpfade wie /lovelace/0 bekommen eine Weiterleitung statt der Seite:
    // index.html verweist relativ auf style.css und client.js, unter /lovelace/0
    // fragt der Browser also /lovelace/client.js an. Das waere HTML, und unter
    // X-Content-Type-Options: nosniff fuehrt er es nicht aus — die Seite bliebe
    // leer. Darum sind in PANEL_PATHS auch nur einstufige Pfade erlaubt.
    if (url.pathname.startsWith('/lovelace/')) {
      res.setHeader('Location', '/');
      res.writeHead(302);
      res.end();
      return;
    }

    return this._serveStatic(res, url.pathname, req);
  }

  async _handleAPI(req, res, url) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    // ── Home Assistant Kompatibilitäts-Endpunkte ──────────────────────────────
    // Das Shelly Wall Display prüft diese Endpunkte um eine gültige HA-Instanz zu verifizieren.

    if (url.pathname === '/api/' || url.pathname === '/api') {
      res.writeHead(200);
      res.end(JSON.stringify({ message: 'API running.' }));
      return;
    }

    if (url.pathname === '/api/config') {
      res.writeHead(200);
      res.end(JSON.stringify(this._haConfig()));
      return;
    }

    if (url.pathname === '/api/discovery_info') {
      const port = this.homey.settings.get('port') || DEFAULT_PORT;
      const homeyHost = this._getLanIP() || 'homey.local';
      res.writeHead(200);
      res.end(JSON.stringify({
        base_url: `http://${homeyHost}:${port}`,
        installation_type: 'Home Assistant OS',
        requires_api_password: false,
        uuid: 'homey-shelly-wall-display',
        version: HA_VERSION,
        location_name: 'Homey',
      }));
      return;
    }

    // HA Auth-Endpunkte — minimal, damit kein Auth-Fehler erscheint

    // Dieser Endpoint wird vom Shelly Wall Display zur Validierung aufgerufen
    if (url.pathname === '/auth/providers') {
      this._sendAuthJson(res, {
        providers: [{ name: 'Home Assistant Local', id: null, type: 'homeassistant' }],
        preselect_remember_me: true,
      });
      return;
    }

    if (url.pathname === '/auth/login_flow' && req.method === 'POST') {
      // Feld fuer Feld und in dieser Reihenfolge an einem echten Home Assistant
      // gemessen — mit exakt dem Rumpf, den das Wall Display schickt
      // (client_id, handler, redirect_uri). Ein echtes HA antwortet darauf
      // IMMER mit einem Formular, nie mit create_entry.
      //
      // 1.3.79 hatte hier auf create_entry umgestellt, in der Annahme, der
      // Einrichtungsdialog des Displays habe keine Anmeldefelder. Das war
      // falsch: ein Display, das sich ueberhaupt mit einem echten Home
      // Assistant verbinden kann, muss Anmeldefelder haben — dort kommt immer
      // dieses Formular. Die Umstellung hat den Fehler nicht behoben, nur eine
      // zweite Abweichung eingefuehrt. Jetzt wieder das Formular, diesmal aber
      // mit Content-Length statt chunked; diese Kombination gab es noch nie.
      const flowId = crypto.randomBytes(16).toString('hex');
      this._sendAuthJson(res, {
        type: 'form',
        flow_id: flowId,
        handler: ['homeassistant', null],
        data_schema: [
          { type: 'string', name: 'username', required: true },
          { type: 'string', name: 'password', required: true },
        ],
        errors: {},
        description_placeholders: null,
        last_step: null,
        preview: null,
        step_id: 'init',
      });
      return;
    }

    if (url.pathname.match(/^\/auth\/login_flow\/[^/]+$/) && req.method === 'POST') {
      // Schritt 2: Credentials akzeptieren, Code zurückgeben
      const code = crypto.randomBytes(16).toString('hex');
      this._sendAuthJson(res, {
        version: 1,
        type: 'create_entry',
        flow_id: crypto.randomBytes(16).toString('hex'),
        handler: ['homeassistant', null],
        title: 'Homey',
        result: code,
        description: null,
        description_placeholders: null,
      });
      return;
    }

    if (url.pathname === '/auth/token' && req.method === 'POST') {
      this._sendAuthJson(res, {
        access_token: 'homey-token',
        expires_in: 1800,
        refresh_token: 'homey-refresh',
        token_type: 'Bearer',
      });
      return;
    }

    // Der Anmeldeablauf war bis hierher eine Blackbox: ob die Seite im Display
    // ueberhaupt erscheint und ob jemand den Knopf trifft, erzeugt normalerweise
    // keine Anfrage — der Sprung auf homeassistant:// geht direkt an Android.
    // Diese beiden Meldungen schliessen die Luecke, ohne den Ablauf zu aendern.
    if (url.pathname === '/auth/shown' || url.pathname === '/auth/tapped') {
      const was = url.pathname === '/auth/shown' ? 'angezeigt' : 'Knopf getippt';
      this.log(`Anmeldeseite ${was} [Skript] (App ${this._appVersion()})`);
      res.writeHead(204);
      res.end();
      return;
    }

    // Dieselben zwei Ereignisse noch einmal, aber ohne JavaScript: ein
    // 1x1-Bild in der Seite und ein Hintergrundbild am Knopf, das der Browser
    // erst beim Druecken laedt. Trifft das Bild ein und die Skript-Meldung
    // nicht, dann wurde die Seite sehr wohl angezeigt und im WebView ist
    // JavaScript abgeschaltet — ohne diese Unterscheidung sieht beides im Log
    // gleich aus.
    if (url.pathname === '/auth/shown.gif' || url.pathname === '/auth/tapped.gif') {
      const was = url.pathname === '/auth/shown.gif' ? 'angezeigt' : 'Knopf gedrueckt';
      this.log(`Anmeldeseite ${was} [Bild] (App ${this._appVersion()})`);
      res.setHeader('Content-Type', 'image/gif');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.writeHead(200);
      res.end(PIXEL_GIF);
      return;
    }

    if (url.pathname === '/auth/authorize') {
      // Die Home-Assistant-App faehrt den OAuth2-Ablauf mit Autorisierungscode:
      //   /auth/authorize?response_type=code
      //                  &client_id=https://home-assistant.io/android
      //                  &redirect_uri=homeassistant://auth-callback
      // Erwartet wird ein Sprung auf die redirect_uri mit ?code=...
      //
      // Gemessen an einem echten Home Assistant: dort kommt hier 200 text/html,
      // und der Sprung auf die redirect_uri passiert erst im Browser, nachdem der
      // Benutzer getippt hat. Eine 302-Antwort, wie sie 1.3.70 schickte, gibt es
      // dort nie — und eine Seite, die von selbst weiterspringt, ebenso wenig.
      // Angemeldet wird hier ohnehin niemand, die Seite zeigt also nur den Knopf.
      const redirectUri  = url.searchParams.get('redirect_uri');
      const state        = url.searchParams.get('state');
      const responseType = url.searchParams.get('response_type');

      if (redirectUri && responseType === 'code' && this._isAllowedRedirect(redirectUri)) {
        const code = crypto.randomBytes(16).toString('hex');
        let target = redirectUri
          + (redirectUri.indexOf('?') === -1 ? '?' : '&')
          + 'code=' + encodeURIComponent(code);
        if (state !== null) target += '&state=' + encodeURIComponent(state);
        this.log(`Auth-Code ausgestellt (App ${this._appVersion()}), Anmeldeseite mit Log-in-Knopf nach ${redirectUri}`);
        const seite = this._authorizePage(target);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        // Explizite Laenge statt chunked — so liefert es auch ein echtes Home
        // Assistant, und ein HTTP-Stack, der mit dem Chunk-Ende hadert, haengt
        // sonst bis der Server nach dem Keep-Alive-Timeout zumacht.
        res.setHeader('Content-Length', Buffer.byteLength(seite));
        // Die Verbindung nach dieser einen Antwort schliessen, damit der WebView
        // sie gar nicht erst fuer die Meldepunkte wiederverwendet und ins
        // Timeout-Rennen laeuft.
        res.setHeader('Connection', 'close');
        res.writeHead(200);
        res.end(seite);
        return;
      }

      // Ohne OAuth-Parameter wie bisher aufs Dashboard — aeltere Displays
      // rufen diesen Pfad ohne Parameter auf.
      res.setHeader('Location', '/');
      res.writeHead(302);
      res.end();
      return;
    }
    // ─────────────────────────────────────────────────────────────────────────

    if (!this.homeyApi) {
      res.writeHead(503);
      res.end(JSON.stringify({ error: 'Homey API nicht verfügbar' }));
      return;
    }

    try {
      // GET /api/settings
      if (url.pathname === '/api/settings' && req.method === 'GET') {
        const energyEnabled = this.homey.settings.get('energyEnabled');
        const tileSize     = this.homey.settings.get('tileSize');

        // Per-Display Flow-Filter: Profil für diese IP suchen
        const settingsClientIp    = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        const settingsProfiles    = this.homey.settings.get('displayProfiles') || [];
        const settingsProfile     = settingsProfiles.find((p) => p.ip === settingsClientIp);
        const globalEnabledFlows  = this.homey.settings.get('enabledFlows') || null;
        // Profil gefunden → dessen flows verwenden (auch [] = "alle"), sonst globale Einstellung.
        // Wichtig: .length > 0 NICHT prüfen — [] bedeutet "alle Flows", nicht "kein Override".
        const rawEffectiveFlows = settingsProfile
          ? (Array.isArray(settingsProfile.flows) ? settingsProfile.flows : null)
          : globalEnabledFlows;
        // ['__none__'] = explizit keine Flows → leeres Array; Client wertet [] als "keine Flows".
        // Ein leeres Array aus dem Settings-UI bedeutet dagegen "alle Flows" — es muss
        // deshalb zu null werden, sonst blendet der Client sie faelschlich komplett aus.
        const effectiveEnabledFlows = !Array.isArray(rawEffectiveFlows)
          ? rawEffectiveFlows
          : rawEffectiveFlows.includes('__none__')
            ? []
            : (rawEffectiveFlows.length ? rawEffectiveFlows : null);

        // Per-Display Mood-Filter — Semantik wie bei Flows (null/[] = alle,
        // ['__none__'] = keine, [ids] = Auswahl), mit einem Unterschied:
        // Moods sind ein nachtraeglich hinzugekommenes Feature. Wer sie nie
        // konfiguriert hat, soll nach einem Update keine neue Kachelreihe
        // bekommen — "noch nie gespeichert" gilt deshalb als "keine".
        // Achtung: false ist der gespeicherte Wert fuer "alle" (siehe
        // saveProfiles) und muss von "nie gesetzt" unterschieden werden.
        const rawGlobalMoods = this.homey.settings.get('enabledMoods');
        const globalEnabledMoods = (rawGlobalMoods === undefined || rawGlobalMoods === null)
          ? ['__none__']
          : (rawGlobalMoods || null);
        const rawEffectiveMoods = settingsProfile
          ? (Array.isArray(settingsProfile.moods) ? settingsProfile.moods : ['__none__'])
          : globalEnabledMoods;
        // null = alle. Leeres Array kommt aus dem Settings-UI, wenn dort
        // "Alle Moods anzeigen" angehakt ist — ebenfalls alle, nicht keine.
        const effectiveEnabledMoods = !Array.isArray(rawEffectiveMoods)
          ? rawEffectiveMoods
          : rawEffectiveMoods.includes('__none__')
            ? []
            : (rawEffectiveMoods.length ? rawEffectiveMoods : null);

        res.writeHead(200);
        res.end(JSON.stringify({
          port: this.homey.settings.get('port') || DEFAULT_PORT,
          enabledDevices: this.homey.settings.get('enabledDevices') || null,
          alarmPin: this.homey.settings.get('alarmPin') || '',
          energyEnabled: energyEnabled === false ? false : true,
          tileSize: (tileSize >= 1 && tileSize <= 5) ? tileSize : 3,
          tileHeight: this.homey.settings.get('tileHeight') || 'auto',
          enabledFlows: effectiveEnabledFlows,
          enabledMoods: effectiveEnabledMoods,
          flowTileWidth: this.homey.settings.get('flowTileWidth') || 'auto',
          flowConfirm: this.homey.settings.get('flowConfirm') === true,
          flowPosition: this.homey.settings.get('flowPosition') || 'top',
          dashboardTitle: this.homey.settings.get('dashboardTitle') || '',
          fontSize: this.homey.settings.get('fontSize') || 1,
          accentColor: this.homey.settings.get('accentColor') || '#F5A623',
          tileRadius: this.homey.settings.get('tileRadius') || 'rounded',
          headerHidden: this.homey.settings.get('headerHidden') || false,
          searchEnabled: this.homey.settings.get('searchEnabled') === true,
          themeMode: this.homey.settings.get('themeMode') || 'toggle',
          dashboardLang: this.homey.settings.get('dashboardLang') || 'auto',
          // Watt-Anzeige auf den Kacheln — standardmaessig an, damit sich
          // fuer bestehende Installationen nichts aendert.
          tilePowerEnabled: this.homey.settings.get('tilePowerEnabled') !== false,
          // Rolladen-Bedienung bei Geraeten, die Regler UND Tasten melden.
          // 'slider' ist das bisherige Verhalten und bleibt Standard.
          blindControl: this.homey.settings.get('blindControl') || 'slider',
          cameraFilterEnabled: this.homey.settings.get('cameraFilterEnabled') === true,
          // Abrufintervall fuer das Kamerabild im Geraetefenster, in Sekunden.
          // 10 s waren fest verdrahtet und bleiben Standard. Gemessen wechselt
          // das Bild bei der Homey ohnehin nur etwa alle 25 s, ein kuerzeres
          // Intervall bringt also vor allem Anfragen.
          cameraRefreshSec: this.homey.settings.get('cameraRefreshSec') || 10,
          speakerFilterEnabled: this.homey.settings.get('speakerFilterEnabled') === true,
          thermostatFilterEnabled: this.homey.settings.get('thermostatFilterEnabled') === true,
          lightFilterEnabled: this.homey.settings.get('lightFilterEnabled') === true,
          blindsFilterEnabled: this.homey.settings.get('blindsFilterEnabled') === true,
          roomFilterEnabled: this.homey.settings.get('roomFilterEnabled') === true,
          viewDefault: this.homey.settings.get('viewDefault') || 'all',
          viewBtnHidden: this.homey.settings.get('viewBtnHidden') || false,
          zoneOrder: this.homey.settings.get('zoneOrder') || [],
          coverFullscreen: this.homey.settings.get('coverFullscreen') !== false,
          coverFullscreenDelay: this.homey.settings.get('coverFullscreenDelay') || 20,
          evEnabled: this.homey.settings.get('evEnabled') === true,
          evDeviceId: this.homey.settings.get('evDeviceId') || null,
          evCapabilities: this.homey.settings.get('evCapabilities') || [],
          tileColorMode: this.homey.settings.get('tileColorMode') || 'off',
          tileColorOn:   this.homey.settings.get('tileColorOn')   || '#34C759',
          tileColorOff:  this.homey.settings.get('tileColorOff')  || '',
          tileColorFlow: this.homey.settings.get('tileColorFlow') || '#AF52DE',
          bgStyle:           this.homey.settings.get('bgStyle')           || 'flat',
          animMode:          this.homey.settings.get('animMode')          || 'default',
          headerIconStyle:   this.homey.settings.get('headerIconStyle')   || 'svg',
          weatherEnabled:   this.homey.settings.get('weatherEnabled')   === true,
          weatherHeaderBtn: this.homey.settings.get('weatherHeaderBtn') === true,
          weatherLat:       this.homey.settings.get('weatherLat')       || null,
          weatherLon:       this.homey.settings.get('weatherLon')       || null,
          weatherCity:      this.homey.settings.get('weatherCity')      || '',
          weatherUnit:      this.homey.settings.get('weatherUnit')      || 'celsius',
        }));
        return;
      }

      // POST /api/settings
      if (url.pathname === '/api/settings' && req.method === 'POST') {
        const body = await this._readBody(req);
        const { key, value } = JSON.parse(body);
        const allowed = ['port', 'enabledDevices', 'alarmPin', 'energyEnabled', 'batteryInvertSign', 'tileSize', 'tileHeight', 'enabledFlows', 'homeyToken', 'flowTileWidth', 'flowConfirm', 'flowPosition', 'dashboardTitle', 'fontSize', 'accentColor', 'tileRadius', 'headerHidden', 'viewDefault', 'viewBtnHidden', 'zoneOrder', 'coverFullscreen', 'coverFullscreenDelay', 'defaultProfileZones', 'defaultProfileDevices', 'tileColorMode', 'tileColorOn', 'tileColorOff', 'tileColorFlow', 'bgStyle', 'animMode', 'headerIconStyle', 'weatherEnabled', 'weatherHeaderBtn', 'weatherLat', 'weatherLon', 'weatherCity', 'weatherUnit', 'debugLogging', 'displayProfiles', 'evEnabled', 'evDeviceId', 'evCapabilities', 'evImageData', 'searchEnabled', 'themeMode', 'cameraFilterEnabled', 'cameraRefreshSec', 'speakerFilterEnabled', 'thermostatFilterEnabled', 'lightFilterEnabled', 'blindsFilterEnabled', 'roomFilterEnabled', 'dashboardLang', 'enabledMoods', 'tilePowerEnabled', 'blindControl'];
        if (!allowed.includes(key)) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Not allowed' }));
          return;
        }
        // #16 Server-seitige Validierung
        if (key === 'port') {
          const p = Number(value);
          if (!Number.isInteger(p) || p < 1024 || p > 65535) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'Invalid port (1024–65535)' }));
            return;
          }
        }
        if (key === 'alarmPin' && value !== '' && !/^\d{4}$/.test(String(value))) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'PIN must be 4 digits' }));
          return;
        }
        if (key === 'tileSize') {
          const ts = Number(value);
          if (!Number.isInteger(ts) || ts < 1 || ts > 5) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'tileSize must be 1–5' }));
            return;
          }
        }
        this.homey.settings.set(key, value);
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // GET /api/client-ip — liefert die IP-Adresse des anfragenden Clients
      if (url.pathname === '/api/client-ip' && req.method === 'GET') {
        const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ip }));
        return;
      }

      // GET /api/location — Homey's physical location from ManagerGeolocation
      if (url.pathname === '/api/location' && req.method === 'GET') {
        try {
          const lat = this.homey.geolocation.getLatitude();
          const lon = this.homey.geolocation.getLongitude();
          const acc = this.homey.geolocation.getAccuracy();
          const mode = this.homey.geolocation.getMode();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ lat, lon, accuracy: acc, mode }));
        } catch (e) {
          res.writeHead(500);
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      // GET /api/devices
      if (url.pathname === '/api/devices' && req.method === 'GET') {
        const devices = await this._getDevicesCache(); // #17

        // Per-Display Zonen-Filter: IP des anfragenden Displays mit Profilen abgleichen
        const clientIp        = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        const displayProfiles  = this.homey.settings.get('displayProfiles') || [];
        const displayProfile   = displayProfiles.find((p) => p.ip === clientIp);
        // Resolve active profile: IP-specific → default → no filter
        const defaultProfileDevices = this.homey.settings.get('defaultProfileDevices');
        const legacyEnabledDevices  = this.homey.settings.get('enabledDevices');
        const defaultDeviceFallback = Array.isArray(defaultProfileDevices) ? defaultProfileDevices
          : (Array.isArray(legacyEnabledDevices) ? legacyEnabledDevices : []);
        // Profil gefunden → dessen devices verwenden (auch [] = "alle"), sonst Default-Fallback.
        // Wichtig: .length > 0 NICHT prüfen — [] bedeutet "alle Geräte", nicht "kein Override".
        const activeDevices = displayProfile
          ? (Array.isArray(displayProfile.devices) ? displayProfile.devices : [])
          : defaultDeviceFallback;
        const noDevices      = activeDevices.includes('__none__');
        const profileDevices = !noDevices && activeDevices.length > 0 ? new Set(activeDevices) : null;

        const result = noDevices ? [] : Object.values(devices)
          .filter((d) => !profileDevices || profileDevices.has(d.id))
          .map((d) => ({
            id: d.id,
            name: d.name,
            zone: d.zone,
            class: d.virtualClass || d.class,
            capabilities: d.capabilities,
            capabilitiesObj: d.capabilitiesObj,
            available: d.available,
            icon: this._buildIconUrl(d.iconOverride || (d.iconObj ? d.iconObj.url : null)),
          }));
        res.writeHead(200);
        res.end(JSON.stringify(result));
        return;
      }

      // GET /api/alldevices — ungefiltert, nur für die Settings-Seite
      if (url.pathname === '/api/alldevices' && req.method === 'GET') {
        const devices = await this._getDevicesCache(); // #17
        const result = Object.values(devices).map((d) => ({
          id: d.id,
          name: d.name,
          zone: d.zone,
          class: d.virtualClass || d.class,
          icon: this._buildIconUrl(d.iconOverride || (d.iconObj ? d.iconObj.url : null)),
        }));
        res.writeHead(200);
        res.end(JSON.stringify(result));
        return;
      }

      // GET /api/zones
      if (url.pathname === '/api/zones' && req.method === 'GET') {
        const zones = await this._getZonesCache();
        res.writeHead(200);
        res.end(JSON.stringify(zones));
        return;
      }

      // GET /api/flows — alle auslösbaren Flows für das Dashboard (aus Settings-Cache)
      if (url.pathname === '/api/flows' && req.method === 'GET') {
        // cachedFlows enthält bereits nur triggerbare Flows — kein filter() nötig
        const flows = this.homey.settings.get('cachedFlows') || [];
        res.writeHead(200);
        res.end(JSON.stringify(flows));
        return;
      }

      // GET /api/moods — alle Moods für das Dashboard (aus Settings-Cache)
      if (url.pathname === '/api/moods' && req.method === 'GET') {
        const moods = this.homey.settings.get('cachedMoods') || [];
        res.writeHead(200);
        res.end(JSON.stringify(moods));
        return;
      }

      // POST /api/mood/:id/set — Mood aktivieren
      const moodSetMatch = url.pathname.match(/^\/api\/mood\/([^/]+)\/set$/);
      if (moodSetMatch && req.method === 'POST') {
        const moodId = moodSetMatch[1];
        let activated = false;
        let lastError = null;
        this.log(`Mood set: id=${moodId}`);

        // Methode 1: SDK
        try {
          await this.homeyApi.moods.setMood({ id: moodId });
          activated = true;
          this.log('Mood aktiviert via setMood SDK');
        } catch (e) {
          lastError = e.message;
          this.error('setMood SDK Fehler:', e.message);
        }

        // Methode 2: PAT — analog zu Flows bekommen App-Tokens den Scope
        // homey.mood.set voraussichtlich nicht (Athom-Einschränkung).
        if (!activated) {
          const pat = this.homey.settings.get('homeyToken') || null;
          if (!pat) {
            lastError = 'Kein Personal Access Token hinterlegt. Bitte in den Einstellungen eintragen.';
            this.error(lastError);
          } else {
            const setUrl = `${this.homeyBaseUrl}/api/manager/moods/mood/${moodId}/set`;
            this.log('PAT HTTP-Request:', setUrl);
            try {
              const r = await this._nodeFetch(setUrl, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${pat}`, 'Content-Type': 'application/json' },
                body: '{}',
                agent: setUrl.startsWith('https') ? this._httpsAgent : undefined,
              });
              if (r.ok || r.status === 204) {
                activated = true;
                this.log(`Mood aktiviert via PAT (${r.status})`);
              } else {
                const body = await r.text().catch(() => '');
                lastError = `HTTP ${r.status}: ${body}`;
                this.error('PAT-Request Fehler:', lastError);
              }
            } catch (fetchErr) {
              lastError = fetchErr.message;
              this.error('PAT fetch Fehler:', fetchErr.message);
            }
          }
        }

        if (activated) {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.writeHead(500);
          res.end(JSON.stringify({ error: lastError || 'Mood konnte nicht aktiviert werden' }));
        }
        return;
      }

      // POST /api/flow/:id/trigger — Flow manuell auslösen
      const flowTriggerMatch = url.pathname.match(/^\/api\/flow\/([^/]+)\/trigger$/);
      if (flowTriggerMatch && req.method === 'POST') {
        const flowId = flowTriggerMatch[1];
        let triggered = false;
        let lastError = null;

        // Flow-Typ aus Cache ermitteln (basic flow vs. advanced flow)
        const cachedFlows = this.homey.settings.get('cachedFlows') || [];
        const flowInfo = cachedFlows.find(f => f.id === flowId);
        const flowType = flowInfo ? flowInfo.type : null;
        this.log(`Flow trigger: id=${flowId} type=${flowType || 'unknown'}`);

        // Methode 1: SDK — Basic Flow (nur wenn Typ passt oder unbekannt)
        if (!triggered && flowType !== 'advancedflow') {
          try {
            await this.homeyApi.flow.triggerFlow({ id: flowId });
            triggered = true;
            this.log('Flow getriggert via triggerFlow SDK');
          } catch (e) {
            lastError = e.message;
            this.error('triggerFlow SDK Fehler:', e.message);
          }
        }

        // Methode 2: SDK — Advanced Flow (nur wenn Typ passt oder Methode 1 fehlschlug)
        if (!triggered && flowType !== 'flow') {
          try {
            await this.homeyApi.flow.triggerAdvancedFlow({ id: flowId });
            triggered = true;
            this.log('Flow getriggert via triggerAdvancedFlow SDK');
          } catch (e) {
            lastError = e.message;
            this.error('triggerAdvancedFlow SDK Fehler:', e.message);
          }
        }

        // Methode 3: Direkte HTTP-Anfrage mit Personal Access Token (PAT)
        // Hintergrund: createAppAPI-Tokens bekommen nie den Scope homey.flow.start
        // (Athom-Einschränkung). Nur ein PAT des Nutzers hat volle Rechte.
        if (!triggered) {
          const pat = this.homey.settings.get('homeyToken') || null;
          if (!pat) {
            lastError = 'Kein Personal Access Token hinterlegt. Bitte in den Einstellungen eintragen.';
            this.error(lastError);
          } else {
            try {
              const endpoints = flowType === 'advancedflow'
                ? [`/api/manager/flow/advancedflow/${flowId}/trigger`]
                : flowType === 'flow'
                  ? [`/api/manager/flow/flow/${flowId}/trigger`]
                  : [`/api/manager/flow/flow/${flowId}/trigger`, `/api/manager/flow/advancedflow/${flowId}/trigger`];

              for (const endpoint of endpoints) {
                if (triggered) break;
                const triggerUrl = `${this.homeyBaseUrl}${endpoint}`;
                this.log('PAT HTTP-Request:', triggerUrl);
                try {
                  const r = await this._nodeFetch(triggerUrl, {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${pat}`, 'Content-Type': 'application/json' },
                    body: '{}',
                    agent: triggerUrl.startsWith('https') ? this._httpsAgent : undefined,
                  });
                  if (r.ok || r.status === 204) {
                    triggered = true;
                    this.log(`Flow getriggert via PAT (${r.status})`);
                  } else {
                    const body = await r.text().catch(() => '');
                    lastError = `HTTP ${r.status}: ${body}`;
                    this.error('PAT-Request Fehler:', lastError);
                  }
                } catch (fetchErr) {
                  lastError = fetchErr.message;
                  this.error('PAT fetch Fehler:', fetchErr.message);
                }
              }
            } catch (e) {
              lastError = e.message;
              this.error('PAT-Request Setup Fehler:', e.message);
            }
          }
        }

        if (triggered) {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.writeHead(500);
          res.end(JSON.stringify({ error: lastError || 'Flow konnte nicht ausgelöst werden' }));
        }
        return;
      }

      // GET /api/icon-proxy?url=... — Homey-Icon mit Auth proxyen
      if (url.pathname === '/api/icon-proxy' && req.method === 'GET') {
        const iconUrl = url.searchParams.get('url');
        // #10 SSRF-Schutz: nur http/https, keine Loopback/Link-Local-Adressen
        let iconParsed;
        try { iconParsed = new URL(iconUrl || ''); } catch (_) { res.writeHead(400); res.end(); return; }
        if (iconParsed.protocol !== 'http:' && iconParsed.protocol !== 'https:') {
          res.writeHead(400); res.end(); return;
        }
        const h = iconParsed.hostname;
        // Nur Cloud-Metadata-Service blockieren (SSRF-Schutz)
        // localhost/127.0.0.1 erlauben: homeyBaseUrl zeigt intern auf 127.0.0.1
        if (h.startsWith('169.254.')) {
          res.writeHead(403); res.end(); return;
        }
        const iconMod = iconParsed.protocol === 'https:' ? require('https') : require('http');
        // Den Owner-Token NUR an die eigene Homey senden. Ohne diese Prüfung könnte
        // jeder im LAN /api/icon-proxy?url=https://angreifer.tld/ aufrufen und
        // bekäme den Homey-Owner-Token im Authorization-Header exfiltriert.
        let iconHostAllowed = false;
        try {
          iconHostAllowed = iconParsed.hostname === new URL(this.homeyBaseUrl).hostname;
        } catch (_) { /* homeyBaseUrl unparsebar → kein Token */ }
        const token = iconHostAllowed ? await this._getOwnerToken() : null;
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        iconMod.get(iconParsed.href, { headers }, (iconRes) => {
          res.setHeader('Content-Type', iconRes.headers['content-type'] || 'image/svg+xml');
          res.setHeader('Cache-Control', 'public, max-age=86400');
          // #10 ETag weiterleiten — ermöglicht 304-Antworten bei unverändertem Icon
          if (iconRes.headers['etag'])          res.setHeader('ETag', iconRes.headers['etag']);
          if (iconRes.headers['last-modified']) res.setHeader('Last-Modified', iconRes.headers['last-modified']);
          res.writeHead(iconRes.statusCode);
          iconRes.pipe(res);
        }).on('error', () => { res.writeHead(502); res.end(); });
        return;
      }

      // GET /api/debug/insights — verfügbare Insights-Logs für alle Energie-Geräte
      if (url.pathname === '/api/debug/insights' && req.method === 'GET') {
        const devices = await this._getDevicesCache();
        // Energie-Geräte finden
        const energyDeviceIds = Object.values(devices)
          .filter((d) => {
            const en = d.energy || {};
            const cls = d.virtualClass || d.class;
            return en.cumulative || en.homeBattery || en.evCharger ||
              cls === 'solarpanel' || cls === 'battery' || cls === 'evcharger';
          })
          .map((d) => d.id);

        const result = {};
        for (const deviceId of energyDeviceIds) {
          const uri = `homey:device:${deviceId}`;
          let logs = [];
          // Methode 1: SDK getLogs mit URI
          try {
            const r = await this.homeyApi.insights.getLogs({ uri });
            if (r && Object.keys(r).length) {
              logs = Object.values(r).map((l) => ({ id: l.id, uri: l.uri, title: l.title, type: l.type, units: l.units }));
            }
          } catch (e) { logs.push({ sdkError: e.message }); }
          // Methode 2: SDK getLogs ohne Filter + manuelles Filtern
          if (!logs.length || logs[0].sdkError) {
            try {
              const all = await this.homeyApi.insights.getLogs();
              const filtered = Object.values(all).filter((l) => l.uri === uri || (l.ownerUri && l.ownerUri === uri));
              logs = filtered.map((l) => ({ id: l.id, uri: l.uri, title: l.title, type: l.type, units: l.units }));
            } catch (e) { logs.push({ sdkError2: e.message }); }
          }
          // Methode 3: HTTP direkt
          const token = await this._getOwnerToken();
          const headers = token ? { Authorization: `Bearer ${token}` } : {};
          const logsUrl = `${this.homeyBaseUrl}/api/manager/insights/log?uri=homey:device:${deviceId}`;
          const httpLogs = await new Promise((resolve) => {
            const mod = logsUrl.startsWith('https') ? require('https') : require('http');
            const chunks = [];
            mod.get(logsUrl, { headers }, (r) => {
              r.on('data', (c) => chunks.push(c));
              r.on('end', () => {
                try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (_) { resolve(null); }
              });
            }).on('error', () => resolve(null));
          });

          const dev = devices[deviceId];
          result[deviceId] = {
            name:      dev ? dev.name : deviceId,
            class:     dev ? (dev.virtualClass || dev.class) : '?',
            energy:    dev ? dev.energy : {},
            caps:      dev ? Object.keys(dev.capabilitiesObj || {}).filter((c) => c.startsWith('meter_') || c.startsWith('measure_power')) : [],
            sdkLogs:   logs,
            httpLogsUrl: logsUrl,
            httpLogs:  httpLogs,
          };
        }
        res.writeHead(200);
        res.end(JSON.stringify(result, null, 2));
        return;
      }

      // GET /api/debug/images — alle registrierten Homey-Images + camera/speaker device.images
      if (url.pathname === '/api/debug/images' && req.method === 'GET') {
        const allImages = await this.homeyApi.images.getImages();
        const allDevices = await this.homeyApi.devices.getDevices();
        const cameras = Object.values(allDevices)
          .filter(d => (d.virtualClass || d.class) === 'camera')
          .map(d => ({ id: d.id, name: d.name, images: d.images }));
        const speakers = Object.values(allDevices)
          .filter(d => (d.virtualClass || d.class) === 'speaker' || (d.virtualClass || d.class) === 'musicplayer')
          .map(d => ({ id: d.id, name: d.name, class: d.class, virtualClass: d.virtualClass, images: d.images }));
        res.writeHead(200);
        res.end(JSON.stringify({
          images: Object.values(allImages).map(img => ({
            id: img.id, ownerUri: img.ownerUri, url: img.url,
          })),
          cameras,
          speakers,
        }, null, 2));
        return;
      }

      // GET /api/debug/cover/:deviceId — resolve the album art URL for a speaker without fetching it.
      // Useful for troubleshooting: open the returned resolvedUrl directly in the browser.
      const coverDebugMatch = url.pathname.match(/^\/api\/debug\/cover\/([^/]+)$/);
      if (coverDebugMatch && req.method === 'GET') {
        const deviceId = coverDebugMatch[1];
        const isUuid = (s) => typeof s === 'string' && s.length > 20 && s.includes('-');
        const resolveUrl = (raw) => {
          if (!raw) return null;
          if (raw.startsWith('http')) return raw;
          if (raw.startsWith('/'))    return `${this.homeyBaseUrl}${raw}`;
          return null;
        };
        try {
          const cached = this._deviceCache && this._deviceCache[deviceId];
          const device = cached || await this.homeyApi.devices.getDevice({ id: deviceId });
          const imgs   = device ? device.images : null;
          let resolved = null;
          let rawEntry = null;
          if (Array.isArray(imgs)) {
            for (const entry of imgs) {
              if (entry && entry.imageObj && isUuid(entry.imageObj.id)) {
                rawEntry = entry.imageObj;
                resolved = resolveUrl(entry.imageObj.url) || `${this.homeyBaseUrl}/api/image/${entry.imageObj.id}`;
                break;
              }
            }
          }
          const token = await this._getOwnerToken();
          const extBase = this._getExternalBaseUrl(req.socket.localAddress);
          const resolvedExternal = resolved
            ? resolved.replace(this.homeyBaseUrl, extBase)
            : null;
          res.writeHead(200);
          res.end(JSON.stringify({
            deviceId,
            deviceName:   device ? device.name : null,
            homeyBaseUrl: this.homeyBaseUrl,
            rawImageObj:  rawEntry,
            resolvedUrl:  resolvedExternal,
            hasToken:     !!token,
            hint: resolvedExternal
              ? `Open resolvedUrl in browser (append ?authorization=<token> if 401)`
              : 'No image found in device.images',
          }, null, 2));
        } catch (e) {
          res.writeHead(500);
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      // GET /api/debug/logs — in-memory log ring buffer (last 300 entries)
      if (url.pathname === '/api/debug/logs' && req.method === 'GET') {
        const entries = this._getLogEntries();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(entries, null, 2));
        return;
      }

      // GET /api/device/:id/caps — frische Capabilities eines Geräts (kein Cache, für Speaker-Polling)
      const deviceCapsMatch = url.pathname.match(/^\/api\/device\/([^/]+)\/caps$/);
      if (deviceCapsMatch && req.method === 'GET') {
        const deviceId = deviceCapsMatch[1];
        try {
          const device = await this.homeyApi.devices.getDevice({ id: deviceId });
          // Cache-Eintrag dieses Geräts aktualisieren statt gesamten Cache löschen
          if (this._deviceCache && this._deviceCache[device.id]) {
            this._deviceCache[device.id].capabilitiesObj = device.capabilitiesObj || {};
            this._deviceCache[device.id].available       = device.available;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id:              device.id,
            capabilitiesObj: device.capabilitiesObj || {},
          }));
        } catch (e) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      // GET /api/ev — current capability values for the configured EV device
      if (url.pathname === '/api/ev' && req.method === 'GET') {
        const evDeviceId = this.homey.settings.get('evDeviceId');
        if (!evDeviceId) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'no device' }));
          return;
        }
        const devices = await this._getDevicesCache();
        const device  = devices[evDeviceId];
        if (!device) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'device not found' }));
          return;
        }
        const evCaps  = this.homey.settings.get('evCapabilities') || [];
        const capObj  = device.capabilitiesObj || {};
        const caps    = {};
        for (const key of evCaps) {
          if (Object.prototype.hasOwnProperty.call(capObj, key)) {
            const entry = capObj[key];
            // capabilitiesObj entries are objects { value, title, units, … }
            if (entry !== null && typeof entry === 'object') {
              caps[key] = { value: entry.value, title: entry.title || key, units: entry.units || '' };
            } else {
              caps[key] = { value: entry, title: key, units: '' };
            }
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id:        device.id,
          name:      device.name,
          available: device.available,
          caps,
        }));
        return;
      }

      // GET /api/ev-image — serves the uploaded EV car image (stored as base64 in settings)
      if (url.pathname === '/api/ev-image' && req.method === 'GET') {
        const imgData = this.homey.settings.get('evImageData');
        if (!imgData || typeof imgData !== 'string' || !imgData.startsWith('data:')) {
          res.writeHead(404); res.end('no image'); return;
        }
        const match = imgData.match(/^data:([^;]+);base64,(.+)$/s);
        if (!match) { res.writeHead(400); res.end('invalid'); return; }
        const buf = Buffer.from(match[2], 'base64');
        res.writeHead(200, { 'Content-Type': match[1], 'Cache-Control': 'no-cache' });
        res.end(buf);
        return;
      }

      // GET /api/camera/:deviceId — proxy current camera snapshot
      const cameraMatch = url.pathname.match(/^\/api\/camera\/([^/]+)$/);
      if (cameraMatch && req.method === 'GET') {
        const deviceId = cameraMatch[1];

        // Helper: is a string a real UUID (not a slot name like “main”/”snapshot”)
        const isUuid = (s) => typeof s === 'string' && s.length > 20 && s.includes('-');

        let imageId  = null;   // UUID of the image (for constructing the URL)
        let imageUrl = null;   // Resolved absolute URL

        // ── Strategy 1: device.images array ──────────────────────────────────
        // Structure varies by driver:
        //   [{id:”main”, imageObj:{id:”<uuid>”, url:”/api/image/<uuid>”}}]  — most common
        //   [{id:”<uuid>”, url:”...”}]                                       — some drivers
        //   [“<uuid>”]                                                        — plain string
        try {
          // Use in-memory device cache first (avoids fresh API roundtrip on every request)
          const cached = this._deviceCache && this._deviceCache[deviceId];
          const device = cached || await this.homeyApi.devices.getDevice({ id: deviceId });
          const imgs = device.images;
          this.log(`Camera ${deviceId} device.images count: ${Array.isArray(imgs) ? imgs.length : 0}`);

          if (Array.isArray(imgs) && imgs.length > 0) {
            for (const entry of imgs) {
              if (typeof entry === 'string' && isUuid(entry)) {
                imageId  = entry;
                imageUrl = `${this.homeyBaseUrl}/api/image/${entry}`;
                break;
              }
              if (typeof entry === 'object' && entry !== null) {
                // Helper: resolve a relative or absolute image URL against homeyBaseUrl.
                // On Homey 2016 the path is /image/<uuid>/image (not /api/image/<uuid>),
                // so we MUST use imageObj.url when present rather than constructing the URL.
                const resolveUrl = (raw) => {
                  if (!raw) return null;
                  if (raw.startsWith('http')) return raw;
                  if (raw.startsWith('/'))    return `${this.homeyBaseUrl}${raw}`;
                  return null;
                };

                // Priority 1: imageObj present — use its URL directly (preserves /image/<uuid>/image path)
                if (entry.imageObj && isUuid(entry.imageObj.id)) {
                  imageId  = entry.imageObj.id;
                  imageUrl = resolveUrl(entry.imageObj.url)
                          || `${this.homeyBaseUrl}/api/image/${imageId}`;
                  break;
                }
                // Priority 2: entry.id — only if UUID-like (not “main”/”snapshot”)
                if (isUuid(entry.id)) {
                  imageId  = entry.id;
                  imageUrl = resolveUrl(entry.url)
                          || `${this.homeyBaseUrl}/api/image/${imageId}`;
                  break;
                }
                // Priority 3: absolute URL from imageObj or entry
                const directUrl = (entry.imageObj && entry.imageObj.url) || entry.url || '';
                if (directUrl.startsWith('http')) {
                  imageUrl = directUrl;
                  break;
                }
              }
            }
          }
        } catch (e) {
          this.log('Camera device.images error:', e.message);
        }

        // ── Strategy 2: images.getImages() — match by UUID or deviceId ───────
        // Handles cases where ownerUri is an app URI (e.g. UniFi Protect:
        // ownerUri = “homey:app:com.ubnt.unifiprotect”, Sonos album art), not a device URI.
        if (!imageUrl) {
          // Helper: search a flat images object for our device
          const findInImages = (allImages) => Object.values(allImages).find(
            (img) => (imageId && img.id === imageId) ||
                     (img.ownerUri && img.ownerUri.includes(deviceId))
          );

          // Strategy 2a: SDK call (works on Homey ≥ v2)
          let sdkImages = null;
          try {
            sdkImages = await this.homeyApi.images.getImages();
            this.log(`Camera ${deviceId} SDK images: ${Object.keys(sdkImages).length} entries`);
          } catch (e) {
            this.log(`Camera getImages SDK error (${e.message}) — will try REST fallback`);
          }

          if (sdkImages) {
            const found = findInImages(sdkImages);
            if (found) {
              imageId  = found.id;
              imageUrl = `${this.homeyBaseUrl}/api/image/${found.id}`;
              this.log('Camera: found via SDK getImages():', imageUrl);
            }
          }

          // Strategy 2b: Direct REST call — works on early 2016 Homey where the SDK
          // throws “missing_scopes” but the HTTP endpoint is still accessible.
          if (!imageUrl) {
            try {
              const token = await this._getOwnerToken();
              const restRes = await this._nodeFetch(
                `${this.homeyBaseUrl}/api/manager/images/image`,
                {
                  headers: token ? { Authorization: `Bearer ${token}` } : {},
                  agent:   this.homeyBaseUrl.startsWith('https') ? this._httpsAgent : undefined,
                }
              );
              if (restRes.ok) {
                const restImages = await restRes.json();
                this.log(`Camera ${deviceId} REST images: ${Object.keys(restImages).length} entries`);
                const found = findInImages(restImages);
                if (found) {
                  imageId  = found.id;
                  imageUrl = `${this.homeyBaseUrl}/api/image/${found.id}`;
                  this.log('Camera: found via REST images fallback:', imageUrl);
                }
              } else {
                this.log(`Camera REST images fallback HTTP ${restRes.status}`);
              }
            } catch (e) {
              this.log('Camera REST images fallback error:', e.message);
            }
          }
        }

        if (!imageUrl) {
          this.log(`Camera ${deviceId}: no image found`);
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'No camera image available' }));
          return;
        }

        // ── Fetch the image from Homey ────────────────────────────────────────
        // Uses node-fetch so we can: (a) log the status code for diagnosis,
        // (b) disable TLS verification for self-signed certs on Homey Pro,
        // (c) fall back to query-param auth if Bearer header returns 401/403.
        const token = await this._getOwnerToken();
        this.log(`Camera fetching: ${imageUrl} (token=${token ? 'yes' : 'NO'})`);

        const fetchImage = async (url, useBearer) => {
          const fetchOpts = {
            headers: (useBearer && token) ? { Authorization: `Bearer ${token}` } : {},
            // Reuse the shared HTTPS agent (connection pooling, no TLS cert check)
            agent: url.startsWith('https') ? this._httpsAgent : undefined,
          };
          return this._nodeFetch(url, fetchOpts);
        };

        try {
          let imgRes = await fetchImage(imageUrl, true);
          this.log(`Camera response status: ${imgRes.status} for ${imageUrl}`);

          // If Bearer auth failed, retry with token as query param
          if ((imgRes.status === 401 || imgRes.status === 403) && token) {
            const sep = imageUrl.includes('?') ? '&' : '?';
            const urlWithToken = `${imageUrl}${sep}authorization=${encodeURIComponent(token)}`;
            this.log(`Camera retrying with query-param token: ${urlWithToken}`);
            imgRes = await fetchImage(urlWithToken, false);
            this.log(`Camera retry response status: ${imgRes.status}`);
          }

          if (!imgRes.ok) {
            this.log(`Camera fetch failed with status ${imgRes.status}`);
            res.writeHead(502);
            res.end(JSON.stringify({ error: `Homey returned ${imgRes.status}` }));
            return;
          }

          res.setHeader('Content-Type', imgRes.headers.get('content-type') || 'image/jpeg');
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.writeHead(200);
          imgRes.body.pipe(res);
        } catch (e) {
          this.log('Camera fetch error:', e.message);
          res.writeHead(502);
          res.end();
        }
        return;
      }

      // GET /api/debug/energy — raw energy device data for classification debugging
      if (url.pathname === '/api/debug/energy' && req.method === 'GET') {
        const devices = await this.homeyApi.devices.getDevices();
        const result = Object.values(devices)
          .filter(d => d.capabilitiesObj && (
            d.capabilitiesObj.measure_power !== undefined ||
            d.capabilitiesObj.meter_power !== undefined ||
            d.capabilitiesObj['meter_power.imported'] !== undefined ||
            d.capabilitiesObj['meter_power.exported'] !== undefined ||
            d.capabilitiesObj.measure_battery !== undefined
          ))
          .map(d => ({
            id: d.id,
            name: d.name,
            class: d.class,
            virtualClass: d.virtualClass,
            energy: d.energy || null,
            capabilities: d.capabilities,
            capValues: Object.fromEntries(
              Object.entries(d.capabilitiesObj || {})
                .filter(([k]) => k.startsWith('measure_') || k.startsWith('meter_') || k.startsWith('ev'))
                .map(([k, v]) => [k, v ? v.value : null])
            ),
          }));
        res.writeHead(200);
        res.end(JSON.stringify(result, null, 2));
        return;
      }

      // GET /api/energy/history?days=7  — tägliche kWh-Werte aus Homey Insights
      if (url.pathname === '/api/energy/history' && req.method === 'GET') {
        const numDays = Math.min(parseInt(url.searchParams.get('days') || '7', 10), 14);

        // Zeitbereich: einen Tag extra für das Delta des ersten Tages
        const now      = new Date();
        const dateFrom = new Date(now.getTime() - (numDays + 1) * 24 * 60 * 60 * 1000);

        // Alle verfügbaren Insights-Log-IDs für ein Gerät ermitteln.
        // getLogs() gibt ein Objekt zurück, dessen KEYS die vollen kombinierten Strings
        // "homey:device:UUID:capId" sind – daher müssen wir Object.keys() verwenden
        // und das Präfix abschneiden, um nur den capId-Teil zu erhalten.
        const getDeviceLogIds = async (deviceId) => {
          const prefix = `homey:device:${deviceId}:`;
          // Methode 1: getLogs mit URI-Filter (gibt ggf. bereits gefiltert zurück)
          try {
            const logs = await this.homeyApi.insights.getLogs({ uri: `homey:device:${deviceId}` });
            if (logs && Object.keys(logs).length) {
              const ids = Object.keys(logs)
                .filter(k => k.startsWith(prefix))
                .map(k => k.slice(prefix.length));
              if (ids.length) {
                this.log(`getDeviceLogIds(${deviceId}) method1: [${ids.join(', ')}]`);
                return new Set(ids);
              }
            }
          } catch (_) {}
          // Methode 2: getLogs ohne Filter, manuell per Key-Präfix filtern
          try {
            const all = await this.homeyApi.insights.getLogs();
            const ids = Object.keys(all)
              .filter(k => k.startsWith(prefix))
              .map(k => k.slice(prefix.length));
            this.log(`getDeviceLogIds(${deviceId}) method2: [${ids.join(', ')}]`);
            return new Set(ids);
          } catch (_) {}
          return new Set();
        };

        // Geordnete Kandidatenliste für Grid-Import-Cap aufbauen
        const gridCapCandidates = (caps, en, logIds) => {
          const hints = [
            en.meterPowerImportedCapability,
            'meter_power.imported', 'meter_power.consumed',
            'meter_power.used',     'meter_power',
          ].filter(Boolean);
          const ordered = [];
          // Prio 1: Im Gerät UND in Insights geloggt
          for (const c of hints) if (caps[c] && logIds.has(c) && !ordered.includes(c)) ordered.push(c);
          // Prio 2: Nur in Insights geloggt
          for (const c of hints) if (logIds.has(c) && !ordered.includes(c)) ordered.push(c);
          // Prio 3: Beliebiges meter_power.* aus Insights
          for (const id of logIds) if (id.startsWith('meter_power') && !ordered.includes(id)) ordered.push(id);
          // Prio 4: Capability-basiert (kein Insights-Nachweis nötig – Fallback wenn getLogs fehlschlug)
          for (const c of hints) if (caps[c] && !ordered.includes(c)) ordered.push(c);
          // Prio 5: Letzter Ausweg
          for (const c of hints) if (!ordered.includes(c)) ordered.push(c);
          return ordered;
        };

        // Geordnete Kandidatenliste für Grid-Export-Cap (Netz-Einspeisung) aufbauen
        const gridExportCapCandidates = (caps, en, logIds) => {
          const hints = [
            en.meterPowerExportedCapability,
            'meter_power.exported', 'meter_power.returned',
          ].filter(Boolean);
          const ordered = [];
          for (const c of hints) if (caps[c] && logIds.has(c) && !ordered.includes(c)) ordered.push(c);
          for (const c of hints) if (logIds.has(c) && !ordered.includes(c)) ordered.push(c);
          for (const c of hints) if (caps[c] && !ordered.includes(c)) ordered.push(c);
          return ordered;
        };

        // Geordnete Kandidatenliste für Solar-Export-Cap aufbauen
        const solarCapCandidates = (caps, en, logIds) => {
          const hints = [
            en.meterPowerExportedCapability,
            'meter_power.exported', 'meter_power.produced',
            'meter_power.returned',  'meter_power',
          ].filter(Boolean);
          const ordered = [];
          for (const c of hints) if (caps[c] && logIds.has(c) && !ordered.includes(c)) ordered.push(c);
          for (const c of hints) if (logIds.has(c) && !ordered.includes(c)) ordered.push(c);
          for (const id of logIds) if (id.startsWith('meter_power') && !ordered.includes(id)) ordered.push(id);
          for (const c of hints) if (caps[c] && !ordered.includes(c)) ordered.push(c);
          for (const c of hints) if (!ordered.includes(c)) ordered.push(c);
          return ordered;
        };

        // Geräte klassifizieren (gleiche Logik wie /api/energy)
        const devicesAll = await this._getDevicesCache();
        const gridDevices  = [];
        const solarDevices = [];

        for (const d of Object.values(devicesAll)) {
          const caps = d.capabilitiesObj || {};
          const en   = d.energy || {};
          if (en.excluded === true) continue;
          const cls         = d.virtualClass || d.class;
          const hasExported = !!(caps['meter_power.exported']);
          const hasImported = !!(
            caps['meter_power.imported'] || caps['meter_power.consumed'] ||
            (caps['meter_power'] && hasExported)
          );
          if (en.cumulative === true || (hasImported && hasExported)) {
            const logIds        = await getDeviceLogIds(d.id);
            const capList       = gridCapCandidates(caps, en, logIds);
            const exportCapList = gridExportCapCandidates(caps, en, logIds);
            gridDevices.push({ id: d.id, capList, exportCapList, logIds: [...logIds] });
          } else if (cls === 'solarpanel' || (en.meterPowerExportedCapability && !en.homeBattery)) {
            const logIds  = await getDeviceLogIds(d.id);
            const capList = solarCapCandidates(caps, en, logIds);
            solarDevices.push({ id: d.id, capList, logIds: [...logIds] });
          }
        }

        // Tag-Buckets aufbauen (ältester zuerst)
        const dayBuckets = [];
        for (let i = numDays - 1; i >= 0; i--) {
          const d = new Date(now);
          d.setDate(d.getDate() - i);
          d.setHours(0, 0, 0, 0);
          dayBuckets.push({ ts: d.getTime(), label: d.toLocaleDateString('en-US', { weekday: 'short' }) });
        }

        // Hilfsfunktion: Insights-Rohdaten per direktem HTTP holen (umgeht SDK-Probleme).
        // Gibt { data, status, bodySnippet } zurück, damit getDailyKwh Debug-Info aufzeichnen kann.
        const getInsightsHttp = async (deviceId, capId, resolution) => {
          const token = await this._getOwnerToken();
          const headers = token ? { Authorization: `Bearer ${token}` } : {};
          const resParam = resolution ? `?resolution=${resolution}` : '';

          // Vier URL-Formate probieren:
          // Format A: URI URL-encoded + capId als Pfadsegmente (laut Homey REST-API-Docs)
          //   /api/manager/insights/log/homey%3Adevice%3AUUID/capId/entry
          // Format B: URI roh (mit Doppelpunkten) + capId
          //   /api/manager/insights/log/homey:device:UUID/capId/entry
          // Format C: vollständiger Log-Key URL-encoded als einziges Segment
          //   /api/manager/insights/log/homey%3Adevice%3AUUID%3AcapId/entry
          // Format D: vollständiger Log-Key roh als einziges Segment
          //   /api/manager/insights/log/homey:device:UUID:capId/entry
          const encodedUri = encodeURIComponent(`homey:device:${deviceId}`);
          const encodedFullId = encodeURIComponent(`homey:device:${deviceId}:${capId}`);
          const urlFormats = [
            `${this.homeyBaseUrl}/api/manager/insights/log/${encodedUri}/${capId}/entry${resParam}`,
            `${this.homeyBaseUrl}/api/manager/insights/log/homey:device:${deviceId}/${capId}/entry${resParam}`,
            `${this.homeyBaseUrl}/api/manager/insights/log/${encodedFullId}/entry${resParam}`,
            `${this.homeyBaseUrl}/api/manager/insights/log/homey:device:${deviceId}:${capId}/entry${resParam}`,
          ];

          const httpGet = (reqUrl) => new Promise((resolve) => {
            const mod = reqUrl.startsWith('https') ? require('https') : require('http');
            mod.get(reqUrl, { headers }, (res) => {
              const raw = [];
              res.on('data', (c) => raw.push(c));
              res.on('end', () => {
                const body = Buffer.concat(raw).toString();
                this.log(`Insights HTTP ${res.statusCode} [${reqUrl.slice(-60)}] body[:150]:`, body.slice(0, 150));
                try {
                  const parsed = JSON.parse(body);
                  const data = Array.isArray(parsed) ? { values: parsed } : parsed;
                  resolve({ data, status: res.statusCode, bodySnippet: body.slice(0, 80) });
                } catch (_) {
                  resolve({ data: null, status: res.statusCode, bodySnippet: body.slice(0, 80) });
                }
              });
            }).on('error', (e) => {
              this.log('Insights HTTP error:', e.message);
              resolve({ data: null, status: 0, bodySnippet: e.message });
            });
          });

          // Alle Formate der Reihe nach probieren, erstes mit Daten gewinnt
          const labels = ['A', 'B', 'C', 'D'];
          const results = [];
          for (let fi = 0; fi < urlFormats.length; fi++) {
            const r = await httpGet(urlFormats[fi]);
            results.push({ label: labels[fi], ...r });
            if (r.data && r.data.values && r.data.values.length > 0) {
              return { ...r, bodySnippet: results.map(x => `${x.label}(${x.status}):${x.bodySnippet}`).join('|') };
            }
            // Sobald ein Format > 404 (z.B. 200 oder 401) zurückgibt, nicht weiter probieren
            if (r.status !== 404 && r.status !== 0) break;
          }
          const best = results.find(r => r.data && r.data.values) || results[0];
          return { ...(best || { data: null, status: 0 }), bodySnippet: results.map(x => `${x.label}(${x.status}):${x.bodySnippet.slice(0,20)}`).join('|') };
        };

        // Hilfsfunktion: tägliche kWh – probiert alle capList-Kandidaten der Reihe nach
        const getDailyKwh = async (deviceId, capList) => {
          const dbgLog = [];
          const hasSdk = this.homeyApi.insights &&
            typeof this.homeyApi.insights.getLogEntries === 'function';

          for (const capId of capList) {
            let entries = null;

            // Methode 1: homeyApi.insights SDK.
            // Die API erwartet den vollständigen Log-Key als "id" –
            // NICHT nur den Cap-Namen. Fehlermeldung "Not Found: LogLocal with ID meter_power"
            // tritt auf, wenn nur der kurze Name ohne Präfix übergeben wird.
            if (hasSdk) {
              // Homey Insights resolution-Strings verwenden camelCase mit Großbuchstabe:
              // 'last14Days', 'last7Days', 'last31Days' – NICHT 'last14days' (lowercase).
              const fullId = `homey:device:${deviceId}:${capId}`;
              for (const res of ['last14Days', 'last7Days', 'last31Days']) {
                try {
                  const r = await this.homeyApi.insights.getLogEntries({
                    uri: `homey:device:${deviceId}`, id: fullId, resolution: res,
                  });
                  const cnt = r && r.values ? r.values.length : 0;
                  dbgLog.push(`sdk:${capId}:${res}:${cnt}`);
                  if (cnt > 1) { entries = r; break; }
                } catch (e) {
                  // fullId fehlgeschlagen – kurzen Cap-Namen als Fallback probieren
                  try {
                    const r2 = await this.homeyApi.insights.getLogEntries({
                      uri: `homey:device:${deviceId}`, id: capId, resolution: res,
                    });
                    const cnt = r2 && r2.values ? r2.values.length : 0;
                    dbgLog.push(`sdk2:${capId}:${res}:${cnt}`);
                    if (cnt > 1) { entries = r2; break; }
                  } catch (e2) { dbgLog.push(`sdk:${capId}:${res}:err(${e2.message.slice(0,40)})`); }
                }
                if (entries) break;
              }
            }

            // Methode 2: direkter HTTP-Call
            if (!entries || entries.values.length < 2) {
              for (const res of ['last14Days', 'last7Days', '']) {
                const { data: r, status: httpStatus, bodySnippet } = await getInsightsHttp(deviceId, capId, res || null);
                const cnt = r && r.values ? r.values.length : 0;
                dbgLog.push(`http:${capId}:${res||'noRes'}:${cnt}(${httpStatus} ${bodySnippet ? bodySnippet.slice(0,40) : ''})`);
                if (cnt > 1) { entries = r; break; }
              }
            }

            if (!entries || !entries.values || entries.values.length < 2) continue; // nächsten Kandidaten probieren

          // Pro Tag: Maximum nehmen (= letzter Wert des Tages bei kumulativem Zähler)
          const maxPerDay = {};
          for (const entry of entries.values) {
            if (entry.v === null || entry.v === undefined) continue;
            const dateStr = new Date(entry.t).toLocaleDateString('en-CA'); // YYYY-MM-DD
            if (maxPerDay[dateStr] === undefined || entry.v > maxPerDay[dateStr]) {
              maxPerDay[dateStr] = entry.v;
            }
          }
            this.log('maxPerDay:', JSON.stringify(maxPerDay));

            // Tägliche Deltas berechnen
            const result = [];
            for (let i = 0; i < dayBuckets.length; i++) {
              const dayStr  = new Date(dayBuckets[i].ts).toLocaleDateString('en-CA');
              const prevStr = new Date(dayBuckets[i].ts - 24 * 60 * 60 * 1000).toLocaleDateString('en-CA');
              const vEnd    = maxPerDay[dayStr];
              const vStart  = maxPerDay[prevStr];
              if (vEnd !== undefined && vStart !== undefined && vEnd >= vStart) {
                const delta = parseFloat((vEnd - vStart).toFixed(2));
                // Initialisierungs-Artefakt: Insights startete bei 0 obwohl der physische
                // Zähler schon bei einem hohen Wert war → erstes Delta = kumulativer Zählerstand.
                // Erkennbar: vStart < 1 (Insights-Reset) aber delta riesig (> 1000 kWh).
                if (vStart < 1 && delta > 1000) {
                  this.log(`getDailyKwh: Init-Artefakt gefiltert ${dayStr}: vStart=${vStart}, delta=${delta}`);
                  result.push(null);
                } else {
                  result.push(delta);
                }
              } else {
                result.push(null);
              }
            }

            // Ausreisser-Filter: Werte die >100× den Median überschreiten sind
            // wahrscheinlich Mess-Artefakte (Reset, Überlauf o.ä.)
            const nonNull = result.filter(v => v !== null && v > 0);
            if (nonNull.length >= 2) {
              const sorted = [...nonNull].sort((a, b) => a - b);
              const median = sorted[Math.floor(sorted.length / 2)];
              const capVal = Math.max(median * 100, 10000); // 100× Median oder abs. 10 000 kWh
              for (let i = 0; i < result.length; i++) {
                if (result[i] !== null && result[i] > capVal) {
                  this.log(`getDailyKwh: Ausreisser gefiltert Tag ${i}: ${result[i]} > ${capVal} (Median ${median})`);
                  result[i] = null;
                }
              }
            }

            this.log(`getDailyKwh OK: ${deviceId}/${capId}`, dbgLog.join(' '));
            return { data: result, dbg: dbgLog }; // Erster erfolgreicher Kandidat gewinnt
          }

          // Alle Kandidaten fehlgeschlagen
          this.log(`getDailyKwh FAIL: ${deviceId} caps=[${capList.join(',')}]`, dbgLog.join(' '));
          return { data: null, dbg: dbgLog };
        };

        // #7 Aggregieren — alle Geräte parallel abfragen (Promise.all)
        const gridKwh   = new Array(numDays).fill(0);
        const exportKwh = new Array(numDays).fill(0);
        const solarKwh  = new Array(numDays).fill(0);
        let hasData = false;
        const debugLog = [];

        // Aufgaben-Liste aufbauen: [{ type, device }]
        const tasks = [
          ...gridDevices.map((d) => ({ type: 'grid',   device: d, capList: d.capList })),
          ...gridDevices
            .filter((d) => d.exportCapList && d.exportCapList.length)
            .map((d) => ({ type: 'export', device: d, capList: d.exportCapList })),
          ...solarDevices.map((d) => ({ type: 'solar',  device: d, capList: d.capList })),
        ];

        // #B Concurrency-Limit: max. 4 parallele Insights-Queries
        // verhindert Rate-Limiting der Homey Insights-API bei vielen Geräten
        const _pLimit = (n) => {
          let active = 0;
          const queue = [];
          const run = () => {
            while (active < n && queue.length) {
              active++;
              const { fn, resolve, reject } = queue.shift();
              fn().then(resolve, reject).finally(() => { active--; run(); });
            }
          };
          return (fn) => new Promise((resolve, reject) => {
            queue.push({ fn, resolve, reject });
            run();
          });
        };
        const limit = _pLimit(4);

        const taskResults = await Promise.all(
          tasks.map((t) => limit(async () => {
            const result = await getDailyKwh(t.device.id, t.capList);
            return { type: t.type, device: t.device, ...result };
          }))
        );

        for (const r of taskResults) {
          const { type, device, data, dbg } = r;
          if (type === 'grid') {
            debugLog.push({ type: 'grid', capList: device.capList, logIds: device.logIds, dbg });
            if (data) { hasData = true; data.forEach((v, i) => { if (v !== null) gridKwh[i] += v; }); }
          } else if (type === 'export') {
            if (data) { hasData = true; data.forEach((v, i) => { if (v !== null) exportKwh[i] += v; }); }
          } else if (type === 'solar') {
            debugLog.push({ type: 'solar', capList: device.capList, logIds: device.logIds, dbg });
            if (data) { hasData = true; data.forEach((v, i) => { if (v !== null) solarKwh[i] += v; }); }
          }
        }

        const dbgToken = await this._getOwnerToken();
        this.log(`Energy history: ${gridDevices.length} Grid, ${solarDevices.length} Solar, hasData=${hasData}`);
        res.writeHead(200);
        res.end(JSON.stringify({
          labels:   dayBuckets.map((b) => b.label),
          grid:     gridKwh.map((v) => parseFloat(v.toFixed(2))),
          export:   exportKwh.map((v) => parseFloat(v.toFixed(2))),
          solar:    solarKwh.map((v) => parseFloat(v.toFixed(2))),
          numDays,
          hasData,
          _debug: {
            homeyBaseUrl:  this.homeyBaseUrl,
            hasToken:      !!dbgToken,
            gridDevices:  gridDevices.map((d) => ({ id: d.id, capList: d.capList, logIds: d.logIds })),
            solarDevices: solarDevices.map((d) => ({ id: d.id, capList: d.capList, logIds: d.logIds })),
            log: debugLog,
          },
        }));
        return;
      }

      // GET /api/energy
      if (url.pathname === '/api/energy' && req.method === 'GET') {
        const devices = await this._getDevicesCache(); // #17
        const result = [];

        for (const d of Object.values(devices)) {
          const cls  = d.virtualClass || d.class;
          const caps = d.capabilitiesObj || {};
          const en   = d.energy || {};

          // Skip devices excluded from energy reporting (Homey "Exclude from Energy" setting)
          if (en.excluded === true) continue;

          // Detect energy type — check class first, then energy config, then capabilities
          // meter_power.exported (not .returned) is specific to real grid/energy meters
          const hasExportedCap = !!(caps['meter_power.exported']);
          const hasImportedCap = !!(caps['meter_power.imported'] || caps['meter_power.consumed']
                                    || (caps['meter_power'] && hasExportedCap));

          let type = null;
          if (cls === 'solarpanel' || en.meterPowerExportedCapability && !en.homeBattery)
            type = 'solar';
          else if (en.homeBattery === true || cls === 'battery')
            type = 'battery';
          else if (en.cumulative === true || (hasImportedCap && hasExportedCap))
            type = 'grid';
          else if (cls === 'evcharger' || en.evCharger === true)
            type = 'ev';
          else if (caps.measure_power !== undefined)
            type = 'consumer';

          if (!type) continue;

          let power = caps.measure_power
            ? Math.round(caps.measure_power.value || 0) : null;
          // Batterie-Vorzeichen invertieren wenn das Gerät positive Werte beim Entladen
          // meldet (z.B. GoodWe SMILE-G3, Fronius Symo Hybrid).
          if (type === 'battery' && power !== null && this.homey.settings.get('batteryInvertSign') === true) {
            power = -power;
          }
          const soc = caps.measure_battery
            ? Math.round(caps.measure_battery.value || 0) : null;

          const impCap = en.meterPowerImportedCapability || 'meter_power.imported';
          const expCap = en.meterPowerExportedCapability || 'meter_power.exported';
          const meterImported = caps[impCap]
            ? parseFloat((caps[impCap].value || 0).toFixed(2))
            : (caps.meter_power ? parseFloat((caps.meter_power.value || 0).toFixed(2)) : null);
          const meterExported = caps[expCap]
            ? parseFloat((caps[expCap].value || 0).toFixed(2)) : null;

          // Manche Zähler liefern den Netzfluss als eigene Sub-Capability
          // (measure_power.grid, negativ = Einspeisung) und melden über
          // measure_power stattdessen den Hausverbrauch. Wo das vorliegt,
          // ist es die genaueste Quelle — kein Ableiten nötig.
          const netGridW = caps['measure_power.grid']
            ? Math.round(caps['measure_power.grid'].value || 0) : null;

          result.push({
            id: d.id, name: d.name, type, power, soc,
            netGridW,
            // Ganzhaus-Messgerät laut Homey-Spec: measure_power ist der
            // Hausverbrauch, nicht der Netzfluss. cumulativeImported/Exported
            // markieren dasselbe bei Geräten ohne explizites cumulative-Flag.
            cumulative: en.cumulative === true
              || !!(en.cumulativeImportedCapability || en.cumulativeExportedCapability),
            meterImported, meterExported, available: d.available,
            icon: this._buildIconUrl(d.iconOverride || (d.iconObj ? d.iconObj.url : null)),
          });
        }

        const byType = (t) => result.filter((d) => d.type === t);
        const sum    = (arr) => arr.reduce((s, d) => s + (d.power || 0), 0);
        const solarW   = Math.round(sum(byType('solar')));
        const batteryW = Math.round(sum(byType('battery')));
        const bats     = byType('battery').filter((d) => d.soc !== null);

        // Cumulative meters (P1 / smart meters with en.cumulative=true) report
        // measure_power as TOTAL HOME CONSUMPTION — not net grid power.
        // Per the Homey energy spec, gridW must be derived from the energy balance.
        // Non-cumulative grid devices (e.g. current clamps without cumulative flag)
        // do report net grid power via measure_power and are summed directly.
        // Reihenfolge der Genauigkeit:
        //   1. Zähler mit eigener measure_power.grid — exakter Netzfluss,
        //      measure_power desselben Geräts ist dann der Hausverbrauch.
        //   2. Als Ganzhaus markierter Zähler — measure_power ist der
        //      Hausverbrauch, der Netzfluss wird aus der Bilanz abgeleitet.
        //   3. Sonst meldet measure_power den Netzfluss (klassischer Fall).
        const gridDevices   = byType('grid');
        const meterWithNet  = gridDevices.find((d) => d.netGridW !== null);
        const cumulativeMeter = gridDevices.find((d) => d.cumulative);

        let gridW;
        let homeW;
        if (meterWithNet) {
          gridW = meterWithNet.netGridW;
          homeW = Math.round(meterWithNet.power || 0);
        } else if (cumulativeMeter) {
          const cumulativeHomeW = Math.round(sum(gridDevices.filter((d) => d.cumulative)));
          gridW = cumulativeHomeW - solarW + batteryW;
          homeW = cumulativeHomeW;
        } else {
          gridW = Math.round(sum(gridDevices));
          homeW = Math.round(solarW + gridW - batteryW);
        }

        res.writeHead(200);
        res.end(JSON.stringify({
          devices: result,
          summary: {
            solarW,
            batteryW,
            gridW,
            homeW,
            batterySoc: bats.length
              ? Math.round(bats.reduce((s, d) => s + d.soc, 0) / bats.length)
              : null,
          },
        }));
        return;
      }

      // POST /api/device/:id/capability/:cap
      const capMatch = url.pathname.match(/^\/api\/device\/([^/]+)\/capability\/([^/]+)$/);
      if (capMatch && req.method === 'POST') {
        const [, deviceId, capability] = capMatch;
        const body = await this._readBody(req);
        const { value } = JSON.parse(body);
        const device = await this.homeyApi.devices.getDevice({ id: deviceId });
        await device.setCapabilityValue({ capabilityId: capability, value });
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Nicht gefunden' }));
    } catch (err) {
      this.error('API Fehler:', err.message);
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  _handleSSE(req, res) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.writeHead(200);
    res.write('data: {"type":"connected"}\n\n');
    this.sseClients.add(res);
    req.on('close', () => this.sseClients.delete(res));
  }

  _broadcastSSE(data) {
    const msg = `data: ${JSON.stringify(data)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(msg);
      } catch (_) {
        this.sseClients.delete(client);
      }
    }
  }

  _serveStatic(res, pathname, req) {
    if (pathname === '/' || pathname === '') {
      pathname = '/index.html';
    }
    // Browser und WebViews holen /favicon.ico ungefragt. Ohne diese Zeile gab es
    // dort ein 404 bei jedem Seitenaufruf — eine Log-Zeile und ein
    // Unterressourcen-Fehler pro Aufruf. Das App-Symbol liegt als PNG vor, und
    // PNG an dieser Adresse versteht jeder Client; ein eigenes .ico braucht es nicht.
    if (pathname === '/favicon.ico') {
      pathname = '/icon-192.png';
    }

    const filePath = path.join(__dirname, 'dashboard', pathname);
    const ext = path.extname(filePath).toLowerCase();
    const contentTypes = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json',
    };

    // #6 Cache-Control nach Dateityp:
    // JS/CSS: no-cache (Browser validiert immer via ETag → 304 wenn unverändert,
    //   sofort frisch nach App-Update ohne langen max-age-Stale-Window)
    // Bilder: 24 h (ändern sich praktisch nie)
    const cacheControl = {
      '.html': 'no-cache',
      '.css':  'no-cache',
      '.js':   'no-cache',
      '.png':  'public, max-age=86400',
      '.svg':  'public, max-age=86400',
      '.ico':  'public, max-age=86400',
    };

    const _sendStatic = (data, ct, etag, cc) => {
      // #6 ETag-basierte 304-Antwort
      if (etag && req && req.headers && req.headers['if-none-match'] === etag) {
        res.writeHead(304);
        res.end();
        return;
      }
      res.setHeader('Content-Type', ct);
      if (cc) res.setHeader('Cache-Control', cc);
      if (etag) res.setHeader('ETag', etag);
      res.writeHead(200);
      res.end(data);
    };

    // #H In-Memory-Cache mit mtime-Invalidierung:
    // Beim ersten Treffer wird die Datei-Änderungszeit (mtime) geprüft.
    // Ändert sich die mtime (z.B. nach homey app run hot-reload), wird die
    // gecachte Version verworfen und die Datei neu gelesen.
    if (this._staticCache.has(filePath)) {
      const cached = this._staticCache.get(filePath);
      fs.stat(filePath, (statErr, stat) => {
        if (!statErr && stat && stat.mtimeMs !== cached.mtime) {
          // Datei hat sich verändert → Cache-Eintrag löschen und neu einlesen
          this._staticCache.delete(filePath);
          this._serveStatic(res, pathname, req);
          return;
        }
        const cc = cacheControl[ext] || 'no-cache';
        _sendStatic(cached.data, cached.ct, cached.etag, cc);
      });
      return;
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ct   = contentTypes[ext] || 'application/octet-stream';
      const etag = '"' + crypto.createHash('md5').update(data).digest('hex').slice(0, 16) + '"';
      const cc   = cacheControl[ext] || 'no-cache';
      // mtime parallel zur Datei speichern für spätere Invalidierungs-Checks (#H)
      fs.stat(filePath, (sErr, stat) => {
        this._staticCache.set(filePath, { data, ct, etag, mtime: stat ? stat.mtimeMs : 0 });
      });
      _sendStatic(data, ct, etag, cc);
    });
  }

  // #14 Body-Limit (10 KB) verhindert Speicher-DoS durch riesige POST-Bodies
  _readBody(req, maxBytes = 10240) {
    return new Promise((resolve, reject) => {
      let body = '';
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new Error('Request body too large'));
          req.destroy();
          return;
        }
        body += chunk;
      });
      req.on('end', () => resolve(body));
      req.on('error', reject);
    });
  }

  // ── HA WebSocket-Protokoll ────────────────────────────────────────────────
  // Shelly Wall Display prüft /api/websocket mit dem HA Auth-Handshake
  // Eine Quelle fuer HTTP /api/config und den WebSocket-Befehl get_config.
  // components darf nicht leer bleiben: ein echtes Home Assistant meldet dort
  // die geladenen Komponenten, und ein leeres Feld faellt bei einer strengen
  // Pruefung auf.
  // Die laufende App-Version, fuer die Log-Meldungen. Ohne sie liess sich aus
  // einem Log-Auszug nicht ablesen, welcher Stand geantwortet hat — die
  // Meldungen waren ueber mehrere Versionen hinweg wortgleich.
  _appVersion() {
    try {
      return (this.homey.manifest && this.homey.manifest.version) || 'unbekannt';
    } catch (_) {
      return 'unbekannt';
    }
  }

  // Ein gemeinsamer Ausgang fuer alle JSON-Antworten unter /auth.
  //
  // Bis 1.3.81 gingen sie chunked hinaus, weil keine Laenge gesetzt war. Der
  // eingebaute Client des Shelly X2i wartete danach exakt neun Sekunden und
  // legte auf (Issue 20) — das Verhalten eines HTTP-Stacks, der das Chunk-Ende
  // nicht auswertet und stattdessen auf das Verbindungsende wartet. Bis 1.3.76
  // kam dieses Ende nach fuenf Sekunden von selbst und der Client meldete einen
  // Reset; seit keepAliveTimeout 65 s bleibt die Verbindung offen und er laeuft
  // in sein eigenes Timeout. Derselbe Fehler, zwei Gesichter.
  //
  // Ein echtes Home Assistant schickt hier Content-Length, 'application/json'
  // ohne charset und keine CORS-Header. Genau das wird nachgebildet: die
  // CORS-Header setzt _handleRequest fuer jede Antwort, unter /auth muessen sie
  // also wieder weg. Das Dashboard ruft diese Pfade nicht auf, es ist davon
  // nicht betroffen.
  _sendAuthJson(res, obj, status) {
    const rumpf = Buffer.from(JSON.stringify(obj), 'utf8');
    res.removeHeader('Access-Control-Allow-Origin');
    res.removeHeader('Access-Control-Allow-Methods');
    res.removeHeader('Access-Control-Allow-Headers');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Length', rumpf.length);
    res.writeHead(status || 200);
    res.end(rumpf);
  }

  // Maskiert Text fuer ein HTML-Attribut. redirect_uri ist auf bekannte Schemata
  // begrenzt, Pfad und Query darin sind aber frei waehlbar.
  _escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Die Anmeldeseite fuer /auth/authorize.
  //
  // Der Sprung auf homeassistant://… passiert ausschliesslich, wenn der Benutzer
  // tippt — nie von selbst. Das ist der Kern: ein Android-WebView reicht eine
  // Navigation, die waehrend des Ladens und ohne Benutzergeste ausgeloest wird,
  // haeufig nicht an shouldOverrideUrlLoading weiter. Die App bekommt den
  // Callback dann nie zu sehen, und der WebView versucht das fremde Schema
  // selbst zu laden und scheitert. Genau so verhielt sich 1.3.71/1.3.72: die
  // Seite kam an, der Code wurde ausgestellt, ein /auth/token folgte nie.
  // Die echte Anmeldeseite von Home Assistant navigiert ebenfalls nie von
  // selbst — dort tippt der Benutzer auf "Log in".
  //
  // Darum ein schlichter Link, kein Skript: er funktioniert mit und ohne
  // JavaScript, und ein angetippter Link ist die Navigationsart, die ein
  // WebView am zuverlaessigsten an die App weiterreicht.
  _authorizePage(target) {
    const attr = this._escapeHtml(target);
    // Ohne '&&' geschrieben: dieselbe Zeichenkette steht einmal in einem
    // HTML-Attribut (dort muesste '&' als '&amp;' maskiert werden) und einmal
    // in einem <script>-Block (dort waere '&amp;' kaputt). Mit 'if' passt sie
    // unveraendert in beide Zusammenhaenge.
    const melde = (pfad) => "try{if(navigator.sendBeacon)navigator.sendBeacon('"
      + pfad + "')}catch(e){}";
    return '<!DOCTYPE html><html><head><meta charset="utf-8">'
      + '<title>Home Assistant</title>'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<style>body{font-family:Roboto,Noto,sans-serif;margin:0;display:flex;'
      + 'align-items:center;justify-content:center;min-height:100vh;'
      + 'background:#fafafa;color:#212121}'
      + '.box{text-align:center;padding:24px;max-width:320px}'
      + '.t{font-size:20px;margin:0 0 8px}'
      + '.s{font-size:14px;opacity:.7;margin:0 0 28px}'
      + '.b{display:block;padding:14px 24px;min-height:44px;box-sizing:border-box;'
      + 'background:#03a9f4;color:#fff;text-decoration:none;border-radius:4px;'
      + 'font-size:16px;text-transform:uppercase;letter-spacing:.5px}'
      + '@media (prefers-color-scheme:dark){body{background:#111;color:#e1e1e1}}'
      // Der Browser laedt dieses Hintergrundbild erst, wenn der Knopf
      // gedrueckt wird — ein Meldepunkt fuer den Druck, ganz ohne Skript.
      + '.b:active{background-image:url(/auth/tapped.gif)}'
      + '</style></head><body><div class="box">'
      + '<p class="t">Home Assistant</p>'
      + '<p class="s">Tap to finish signing in.</p>'
      + '<a class="b" href="' + attr + '" onclick="' + melde('/auth/tapped') + '">Log in</a>'
      + '<img src="/auth/shown.gif" alt="" width="1" height="1">'
      + '</div>'
      // Zwei kurze Meldungen an den eigenen Server, damit im Log steht, ob die
      // Seite erschienen ist und ob der Knopf getroffen wurde. sendBeacon ist
      // genau dafuer gedacht und ueberlebt die folgende Navigation; fehlt es,
      // passiert schlicht nichts. Der Sprung selbst bleibt eine reine
      // Link-Navigation — daran aendert der Melder nichts.
      + '<script>' + melde('/auth/shown') + '<\/script>'
      + '</body></html>';
  }

  // Begrenzt die Weiterleitung auf das, was ein Display-Client wirklich
  // braucht: das eigene App-Schema und Adressen auf diesem Server. Ohne diese
  // Pruefung waere /auth/authorize eine offene Weiterleitung.
  _isAllowedRedirect(uri) {
    if (typeof uri !== 'string' || uri.length === 0 || uri.length > 500) return false;
    // Steuer- und Leerzeichen sowie Zeichen, die in HTML Struktur bilden, werden
    // verworfen. Browser entfernen Tab und Zeilenumbruch beim Auflösen, ein Ziel
    // sieht danach also anders aus als bei der Prüfung.
    if (/[\u0000-\u0020\u007f<>"'\\]/.test(uri)) return false;
    // Eigene App-Schemata der Home-Assistant-Clients
    if (/^homeassistant:\/\//i.test(uri)) return true;
    if (/^ha:\/\//i.test(uri)) return true;
    // Relative Pfade: gegen eine feste Herkunft auflösen und prüfen, dass sie
    // dort auch landen. Eine Präfixprüfung allein genügt nicht — der Browser
    // behandelt den Backslash wie einen Schrägstrich, "/\\fremd.example/x" führt
    // also nach draussen, obwohl das zweite Zeichen kein Schrägstrich ist.
    if (uri.charAt(0) !== '/') return false;
    try {
      return new URL(uri, 'http://homey.invalid').origin === 'http://homey.invalid';
    } catch (_) {
      return false;
    }
  }

  _haConfig() {
    const port = this.homey.settings.get('port') || DEFAULT_PORT;
    const host = this._getLanIP() || 'homey.local';
    return {
      components: ['api', 'auth', 'config', 'frontend', 'history', 'http',
                   'lovelace', 'person', 'system_log', 'websocket_api'],
      config_dir: '/config',
      elevation: 0,
      latitude: 0,
      longitude: 0,
      location_name: 'Homey',
      time_zone: 'Europe/Amsterdam',
      unit_system: { length: 'km', mass: 'g', temperature: '°C', volume: 'L', pressure: 'Pa', wind_speed: 'm/s', accumulated_precipitation: 'mm' },
      currency: 'EUR',
      country: 'CH',
      language: 'en',
      config_source: 'storage',
      safe_mode: false,
      recovery_mode: false,
      state: 'RUNNING',
      external_url: null,
      internal_url: `http://${host}:${port}`,
      allowlist_external_dirs: [],
      allowlist_external_urls: [],
      version: HA_VERSION,
    };
  }

  _handleWebSocket(ws, req) {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    this.log(`WS connect: ${pathname}`);


    // Schritt 1: auth_required senden
    ws.send(JSON.stringify({ type: 'auth_required', ha_version: HA_VERSION }));

    let authenticated = false;

    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }

      // WS messages are too frequent to log (fires on every device update)

      // Schritt 2: Auth-Request → immer akzeptieren
      if (msg.type === 'auth') {
        authenticated = true;
        ws.send(JSON.stringify({ type: 'auth_ok', ha_version: HA_VERSION }));
        return;
      }

      if (!authenticated) {
        ws.send(JSON.stringify({ type: 'auth_invalid', message: 'Not authenticated' }));
        return;
      }

      // Alle anderen Commands → generisches OK
      // Home-Assistant-Clients rufen direkt nach auth_ok get_config und
      // get_states auf und arbeiten mit dem Ergebnis weiter. Ein result:null
      // laesst einen Client, der ein Objekt oder eine Liste erwartet, auflaufen.
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ id: msg.id, type: 'pong' }));
        return;
      }
      if (msg.type === 'get_config') {
        ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: this._haConfig() }));
        return;
      }
      if (msg.type === 'get_states') {
        ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: [] }));
        return;
      }
      if (msg.type === 'get_services' || msg.type === 'get_panels') {
        ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: {} }));
        return;
      }

      if (msg.id) {
        ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: null }));
      }
    });

    ws.on('error', (err) => this.error('WS error:', err.message));
  }

  // Homey App-API: GET /api/app/com.shellywalldisplay.homey/info
  // Gibt URL, Port, Geräte und Zonen zurück (alles in einem Call, um Mixed-Content zu vermeiden)
  async onGet(args) {
    // Homey OS kann onGet() ohne Argument aufrufen → safe default
    const { query } = (args || {});
    const port = this.homey.settings.get('port') || DEFAULT_PORT;
    const url = this.homey.settings.get('currentUrl') || null;

    let devices = [];
    let zones = [];
    if (this.homeyApi) {
      try {
        const devMap = await this._getDevicesCache();
        devices = Object.values(devMap).map((d) => ({
          id:   d.id,
          name: d.name,
          zone: d.zone,
          class: d.class,
          icon: this._buildIconUrl(d.iconOverride || (d.iconObj ? d.iconObj.url : null)),
        }));
      } catch (_) {}
      try {
        zones = await this._getZonesCache();
      } catch (_) {}
    }

    const enabledDevices = this.homey.settings.get('enabledDevices') || null;
    return { url, port, devices, zones, enabledDevices };
  }

  async onPost(args) {
    const { body } = (args || {});
    const { key, value } = body || {};
    const allowed = ['port', 'enabledDevices'];
    if (!allowed.includes(key)) throw new Error('Not allowed');
    this.homey.settings.set(key, value);
    return { ok: true };
  }

  // Baut eine absolute Icon-URL aus verschiedenen Homey-Formaten:
  // - Absolute URL ("http...")           → unverändert (via icon-proxy)
  // - Relativer Pfad ("/api/icon/...")   → homeyBaseUrl + Pfad (via icon-proxy)
  // - Interne Icon-Name ("garage-door")  → /device-icons/{name}.svg (eigener Server, kein Proxy)
  // Returns the Homey's LAN IP base URL (e.g. http://192.168.1.10) so that
  // debug URLs can be opened directly from a browser on the same network.
  // Falls back to homeyBaseUrl (127.0.0.1) if no external interface is found.
  _getExternalBaseUrl(reqLocalAddress) {
    // Prefer the IP the client actually connected to (most reliable)
    if (reqLocalAddress && reqLocalAddress !== '127.0.0.1' && reqLocalAddress !== '::1') {
      const clean = reqLocalAddress.replace(/^::ffff:/, '');
      if (clean !== '127.0.0.1') {
        const proto = this.homeyBaseUrl.startsWith('https') ? 'https' : 'http';
        return `${proto}://${clean}`;
      }
    }
    // Fallback: first non-loopback IPv4 interface
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          const proto = this.homeyBaseUrl.startsWith('https') ? 'https' : 'http';
          return `${proto}://${iface.address}`;
        }
      }
    }
    return this.homeyBaseUrl;
  }

  _buildIconUrl(iconUrl) {
    if (!iconUrl) return null;
    if (iconUrl.startsWith('http')) return iconUrl;
    if (iconUrl.startsWith('/') && this.homeyBaseUrl) return this.homeyBaseUrl + iconUrl;
    // Interner Homey-Icon-Name → wird vom eigenen Dashboard-Server ausgeliefert
    return `/device-icons/${iconUrl}.svg`;
  }

  // #8 Prüft ob ein Origin-Header von einem lokalen Netzwerk stammt
  _isLocalOrigin(origin) {
    try {
      const host = new URL(origin).hostname;
      return host === 'localhost' || host === '127.0.0.1' || host === '::1' ||
        /^10\./.test(host) || /^192\.168\./.test(host) ||
        /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host);
    } catch (_) { return false; }
  }

  // Device-Cache mit 60 s TTL — wird sofort durch device.update-Events invalidiert.
  // Speichert nur Plain-Objects (nicht die rohen SDK-DeviceInstance-Objekte),
  // um Prototype-Ketten, EventEmitter-Referenzen und internen SDK-State zu vermeiden.
  _initWeatherLocation() {
    try {
      const lat = this.homey.settings.get('weatherLat');
      const lon = this.homey.settings.get('weatherLon');
      if (lat != null && lon != null) return; // already set
      const homeyLat = this.homey.geolocation.getLatitude();
      const homeyLon = this.homey.geolocation.getLongitude();
      if (homeyLat == null || homeyLon == null) return;
      this.homey.settings.set('weatherLat', homeyLat);
      this.homey.settings.set('weatherLon', homeyLon);
      this.log('Weather location auto-set from Homey geolocation:', homeyLat, homeyLon);
    } catch (e) {
      this.error('Could not auto-set weather location:', e.message);
    }
  }

  async _getDevicesCache() {
    const now = Date.now();
    // 5-min TTL — makeCapabilityInstance + device.update keep values fresh in real-time.
    // A full getDevices() refresh is only needed as a safety net for structural changes
    // (capabilities added/removed) that aren't reflected by the live-update path.
    if (this._deviceCache && now - this._deviceCacheTs < 300000) {
      return this._deviceCache;
    }
    const raw = await this.homeyApi.devices.getDevices();
    const devices = {};
    for (const [id, d] of Object.entries(raw)) {
      devices[id] = {
        id:              d.id,
        name:            d.name,
        zone:            d.zone,
        class:           d.class,
        virtualClass:    d.virtualClass || null,
        available:       d.available,
        capabilities:    d.capabilities,
        capabilitiesObj: d.capabilitiesObj,
        energy:          d.energy || null,
        iconOverride:    d.iconOverride || null,
        iconObj:         d.iconObj     || null,
        images:          d.images      || null,
      };
    }
    this._deviceCache   = devices;
    this._deviceCacheTs = now;
    return devices;
  }

  // Zones-Cache mit 30 min TTL — Zonen ändern sich sehr selten. (#11)
  async _getZonesCache() {
    const now = Date.now();
    if (this._zonesCache && now - this._zonesCacheTs < 1800000) {
      return this._zonesCache;
    }
    const raw = await this.homeyApi.zones.getZones();
    this._zonesCache   = Object.values(raw).map((z) => ({
      id:     z.id,
      name:   z.name,
      parent: z.parent || null,
    }));
    this._zonesCacheTs = now;
    return this._zonesCache;
  }

  // Debounce-Wrapper für _updateFlowSettingsCache (5 s).
  // flow.update feuert bei jeder Ausführung → fasst Bursts zu einem einzigen Aufruf zusammen.
  _scheduleFlowCacheUpdate() {
    clearTimeout(this._flowCacheTimer);
    this._flowCacheTimer = setTimeout(
      () => this._updateFlowSettingsCache().catch((e) => this.error('Flow-Cache Fehler:', e.message)),
      5000
    );
  }

  // Debounce-Wrapper für _updateMoodSettingsCache (5 s).
  _scheduleMoodCacheUpdate() {
    clearTimeout(this._moodCacheTimer);
    this._moodCacheTimer = setTimeout(
      () => this._updateMoodSettingsCache().catch((e) => this.error('Mood-Cache Fehler:', e.message)),
      5000
    );
  }

  // Debounce-Wrapper für _updateDeviceSettingsCache (3 s).
  // Schützt vor Burst-Fetches beim Pairen mehrerer Geräte gleichzeitig.
  _scheduleDeviceCacheUpdate() {
    clearTimeout(this._deviceCacheTimer);
    this._deviceCacheTimer = setTimeout(
      () => this._updateDeviceSettingsCache().catch((e) => this.error('Device-Cache Fehler:', e.message)),
      3000
    );
  }

  // ── Per-device capability subscriptions ──────────────────────────────────────
  // homey-api V3 does NOT have a manager-level capability-value event.
  // Real-time updates require device.makeCapabilityInstance(capId, cb) which
  // activates the per-device socket subscription (homey:device:<UUID>).
  // Without makeCapabilityInstance the socket namespace is never joined and
  // no capability events arrive — only the 30-second fallback poll would fire.

  _subscribeDeviceCapabilities(device) {
    const caps = Object.keys(device.capabilitiesObj || {});
    if (!this._capDebounceTimers)  this._capDebounceTimers  = {};
    if (!this._capDebouncePayload) this._capDebouncePayload = {};

    for (const capabilityId of caps) {
      try {
        device.makeCapabilityInstance(capabilityId, (value) => {
          const id = device.id;
          // Always patch cache in-place (no debounce needed for cache)
          const cached = this._deviceCache && this._deviceCache[id];
          if (cached && cached.capabilitiesObj && cached.capabilitiesObj[capabilityId]) {
            cached.capabilitiesObj[capabilityId].value = value;
          }
          // SSE filter — skip devices not visible in any profile
          if (this._relevantDeviceIds !== null && !this._relevantDeviceIds.has(id)) return;

          // Accumulate capability changes for this device
          if (!this._capDebouncePayload[id]) this._capDebouncePayload[id] = {};
          this._capDebouncePayload[id][capabilityId] = value;

          // Schedule a single SSE broadcast for this device (debounce 80 ms)
          if (this._capDebounceTimers[id]) return;
          this._capDebounceTimers[id] = setTimeout(() => {
            const updates = this._capDebouncePayload[id];
            delete this._capDebounceTimers[id];
            delete this._capDebouncePayload[id];
            this._broadcastSSE({ type: 'device.capability.update', deviceId: id, updates });
          }, 80);
        });
      } catch (_) {
        // Some capabilities don't support makeCapabilityInstance — skip silently
      }
    }
  }

  async _subscribeAllDeviceCapabilities() {
    if (!this.homeyApi) return;
    const devMap = await this.homeyApi.devices.getDevices();
    let devCount = 0;
    for (const device of Object.values(devMap)) {
      this._subscribeDeviceCapabilities(device);
      devCount++;
    }
    this.log(`Capability subscriptions active for ${devCount} devices`);
  }

  // Berechnet die Vereinigungsmenge aller Geräte die in irgendeinem Profil sichtbar sind.
  // Wird bei App-Start und bei jeder Profil-Änderung aufgerufen.
  // Ergebnis: Set<deviceId> oder null (= kein Filter, alle Geräte relevant).
  _buildRelevantDeviceIds() {
    const defaultDevices = this.homey.settings.get('defaultProfileDevices') || [];
    const profiles       = this.homey.settings.get('displayProfiles')       || [];

    const relevant = new Set();

    // Hilfsfunktion: Geräteliste eines Profils auswerten
    const addDevices = (devs) => {
      if (!Array.isArray(devs) || devs.length === 0) {
        // Leeres Array = kein Filter = alle Geräte → kein SSE-Filtering möglich
        this._relevantDeviceIds = null;
        return false; // Signal: Abbruch, null gesetzt
      }
      if (devs.includes('__none__')) return true; // Profil zeigt nichts → nichts hinzufügen
      for (const id of devs) relevant.add(id);
      return true;
    };

    // Default-Profil
    if (!addDevices(defaultDevices)) return; // null gesetzt → fertig

    // IP-Profile
    for (const profile of profiles) {
      if (!addDevices(profile.devices || [])) return; // null gesetzt → fertig
    }

    this._relevantDeviceIds = relevant;
    this.log(`SSE-Filter: ${relevant.size} relevante Geräte aus ${1 + profiles.length} Profil(en)`);
  }

  // Owner-API-Token mit 5 min TTL cachen — wird an mehreren Stellen benötigt,
  // ändert sich aber selten. Vermeidet wiederholte API-Calls pro Request.
  async _getOwnerToken() {
    const now = Date.now();
    if (this._ownerToken && now - this._ownerTokenTs < 300000) return this._ownerToken;
    this._ownerToken   = await this.homey.api.getOwnerApiToken().catch(() => null);
    this._ownerTokenTs = now;
    return this._ownerToken;
  }

  // Gibt die LAN-IP der Homey zurück (bevorzugt 10.x / 192.168.x, überspringt Loopback + Docker)
  _getLanIP() {
    // Hat jemand eine Adresse von Hand eingetragen, gilt die. Das ist der
    // Ausweg fuer Aufbauten, die keine Regel richtig trifft.
    const manuell = (this.homey.settings.get('serverHost') || '').trim();
    if (manuell) return manuell;

    // Eine Homey mit Kabel UND WLAN hat zwei Adressen. Frueher sammelte diese
    // Funktion beide ein und schob jede neue per unshift nach vorne — es gewann
    // also die zuletzt aufgezaehlte Schnittstelle, und in welcher Reihenfolge
    // das Betriebssystem sie nennt, ist willkuerlich. Ein Melder bekam so
    // dauerhaft die WLAN-Adresse, obwohl sein Kabel die feste war.
    //
    // Kabel schlaegt jetzt WLAN: es ist die stabilere Verbindung, und wer
    // beides angeschlossen hat, meint in aller Regel das Kabel.
    const rang = (name) => {
      if (/^(eth|en|end|enp|eno)/i.test(name)) return 0;   // Kabel
      if (/^(wlan|wl|wlp|wifi|wlx)/i.test(name)) return 2; // WLAN
      return 1;                                            // alles andere
    };

    const kandidaten = [];
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name]) {
        if (iface.family !== 'IPv4' || iface.internal) continue;
        const ip = iface.address;
        // 172.x.x.x ist ueblicherweise eine Docker-Bruecke und nie gemeint.
        if (ip.startsWith('172.')) continue;
        const privat = ip.startsWith('10.') || ip.startsWith('192.168.');
        kandidaten.push({ ip, rang: rang(name), privat: privat ? 0 : 1 });
      }
    }

    // Erst Schnittstellenart, dann Heimnetz vor allem anderen.
    kandidaten.sort((a, b) => (a.rang - b.rang) || (a.privat - b.privat));
    return kandidaten.length ? kandidaten[0].ip : null;
  }

  // ── Homey Settings-page API (works via cloud relay too) ─────────────
  async onApi(method, endpoint, body) {
    // Normalise: some SDK versions omit the leading slash
    const ep = endpoint.startsWith('/') ? endpoint : '/' + endpoint;
    if (method === 'GET') {
      // GET /debug/logs
      if (ep === '/debug/logs') {
        return this._getLogEntries();
      }

      // GET /debug/images
      if (ep === '/debug/images') {
        const allImages  = await this.homeyApi.images.getImages();
        const allDevices = await this.homeyApi.devices.getDevices();
        const cameras = Object.values(allDevices)
          .filter(d => d.class === 'camera' && Array.isArray(d.images) && d.images.length)
          .map(d => ({ id: d.id, name: d.name, images: d.images }));
        const speakers = Object.values(allDevices)
          .filter(d => (d.class === 'speaker' || d.class === 'mediaplayer') && Array.isArray(d.images) && d.images.length)
          .map(d => ({ id: d.id, name: d.name, images: d.images }));
        return { homeyImages: allImages, cameras, speakers };
      }

      // GET /debug/cover/<deviceId>
      const coverMatch = ep.match(/^\/debug\/cover\/([^/]+)$/);
      if (coverMatch) {
        const deviceId = coverMatch[1];
        const isUuid = (s) => typeof s === 'string' && s.length > 20 && s.includes('-');
        const resolveUrl = (raw) => {
          if (!raw) return null;
          if (raw.startsWith('http')) return raw;
          if (raw.startsWith('/'))    return `${this.homeyBaseUrl}${raw}`;
          return null;
        };
        const cached = this._deviceCache && this._deviceCache[deviceId];
        const device = cached || await this.homeyApi.devices.getDevice({ id: deviceId });
        const imgs   = device ? device.images : null;
        let resolved = null;
        let rawEntry = null;
        if (Array.isArray(imgs)) {
          for (const entry of imgs) {
            if (entry && entry.imageObj && isUuid(entry.imageObj.id)) {
              rawEntry = entry.imageObj;
              resolved = resolveUrl(entry.imageObj.url) || `${this.homeyBaseUrl}/api/image/${entry.imageObj.id}`;
              break;
            }
          }
        }
        const token = await this._getOwnerToken();
        const extBase = this._getExternalBaseUrl(null);
        const resolvedExternal = resolved
          ? resolved.replace(this.homeyBaseUrl, extBase)
          : null;
        return {
          deviceId,
          deviceName:   device ? device.name : null,
          homeyBaseUrl: extBase,
          rawImageObj:  rawEntry,
          resolvedUrl:  resolvedExternal,
          hasToken:     !!token,
          hint: resolvedExternal
            ? 'Open resolvedUrl in browser (append ?authorization=<token> if 401)'
            : 'No image found in device.images',
        };
      }
    }
    throw new Error('Not found');
  }

  async onUninit() {
    if (this._sseHeartbeat)   clearInterval(this._sseHeartbeat);
    if (this._flowCacheTimer)   clearTimeout(this._flowCacheTimer);
    if (this._deviceCacheTimer) clearTimeout(this._deviceCacheTimer);
    // Pro-Gerät-Debounce-Timer aus _subscribeDeviceCapabilities aufräumen
    for (const t of Object.values(this._capDebounceTimers || {})) clearTimeout(t);
    this._capDebounceTimers  = {};
    this._capDebouncePayload = {};
    if (this.wss)    this.wss.close();
    if (this.server) this.server.close();
  }

}

// High-frequency polling paths that should not appear in the debug log buffer
// Frontend-Routen, die ein echtes Home Assistant mit der Dashboard-Seite beantwortet
ShellyWallDisplayApp.PANEL_PATHS = new Set([
  '/lovelace', '/config', '/history', '/logbook', '/profile',
  '/map', '/energy', '/todo', '/calendar', '/media-browser',
  '/developer-tools',
]);

ShellyWallDisplayApp.SILENT_PATHS = new Set([
  '/api/devices', '/api/energy', '/api/zones', '/api/flows',
  '/api/settings', '/api/client-ip', '/ping', '/api/moods',
  '/api/debug/logs', '/api/ev', '/api/ev-image',
]);

module.exports = ShellyWallDisplayApp;
