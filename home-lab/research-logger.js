(function (root) {
  'use strict';
  const queueKey = 'home-lab-research-events-v1';
  const allowedTypes = new Set([
    'dashboard_opened','section_opened','device_selected','device_state_changed','scenario_started','task_attempted','session_completed',
    'ai_recommendation_displayed','ai_explanation_requested','information_access_inspected',
    'permission_inspected','permission_granted','permission_denied','recommendation_accepted',
    'recommendation_rejected','clarification_requested','action_modified','action_cancelled','confirmation_requested',
    'security_safeguard_inspected','decision_reversed','scenario_completed'
  ]);
  const allowedFields = new Set([
    'scenarioId','scenarioName','condition','authorityLevel','section','deviceId','deviceName',
    'userAction','aiAction','informationAccessedByAI','permissionStatus','userDecision',
    'previousState','newState','secondsSinceScenarioStart','metadata'
  ]);
  let session = null, inFlight = false, retryTimer = null, retryMs = 1000;
  try { const saved = JSON.parse(sessionStorage.getItem('home-lab-session-v1') || 'null'); if (saved && saved.consented && saved.sessionToken) session = saved; } catch (_) {}
  const statusNode = () => document.getElementById('research-status');
  function config() { return root.HOME_LAB_CONFIG || {}; }
  function showStatus(value) {
    const n = statusNode(); if (!n) return; n.textContent = value;
    n.dataset.state = value.toLowerCase().replace(/[^a-z]+/g,'-');
  }
  function currentQueue() {
    if (!session) return [];
    try { return JSON.parse(localStorage.getItem(queueKey + ':' + session.sessionId) || '[]'); }
    catch (_) { showStatus('Queue unavailable'); return []; }
  }
  function saveQueue(items) {
    try { localStorage.setItem(queueKey + ':' + session.sessionId, JSON.stringify(items)); return true; }
    catch (_) { showStatus('Storage full — data pending'); return false; }
  }
  function status() {
    if (session && session.dataMode === 'Synthetic test') return 'Synthetic test · local only';
    if (!config().eventsEndpoint) return 'Not configured';
    if (!session || !session.consented) return 'Waiting for consent';
    if (inFlight) return 'Sending';
    if (currentQueue().length) return 'Pending';
    return 'Ready';
  }
  async function beginSession(options) {
    if (!options || options.consent !== true || !options.consentVersion) throw new Error('Research logging requires explicit versioned consent.');
    const endpoint = config().eventsEndpoint;
    const dataMode = options.dataMode === 'Synthetic test' ? 'Synthetic test' : 'Production';
    if (!endpoint && dataMode !== 'Synthetic test') { showStatus('Not configured'); throw new Error('Live research collection is not configured. Start a labelled synthetic test instead.'); }
    const requested = {
      participantId: options.participantId || 'P-' + crypto.randomUUID(),
      sessionId: 'S-' + crypto.randomUUID(),
      condition: String(options.condition || 'unassigned').slice(0,48),
      authorityLevel: String(options.authorityLevel || 'unassigned').slice(0,48),
      consentVersion: String(options.consentVersion).slice(0,32),
      dataMode
    };
    if (dataMode === 'Synthetic test') {
      session = { ...requested, sessionToken: null, consented: true };
      try { sessionStorage.setItem('home-lab-session-v1', JSON.stringify(session)); } catch (_) {}
      showStatus('Synthetic test · local only');
      return { participantId: session.participantId, sessionId: session.sessionId };
    }
    const response = await fetch(endpoint.replace(/\/$/, '') + '/api/research/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, ...requested })
    });
    if (!response.ok) throw new Error('Session setup failed; no event was recorded.');
    const grant = await response.json();
    if (!grant.sessionToken) throw new Error('Backend did not return a session token.');
    session = { ...requested, participantId: grant.participantId || requested.participantId, sessionId: grant.sessionId || requested.sessionId, sessionToken: grant.sessionToken, consented: true };
    try { sessionStorage.setItem('home-lab-session-v1', JSON.stringify(session)); } catch (_) {}
    showStatus(status());
    return { participantId: session.participantId, sessionId: session.sessionId };
  }
  function track(input) {
    if (!session || !session.consented || (!config().eventsEndpoint && session.dataMode !== 'Synthetic test') || !input || !allowedTypes.has(input.eventType)) return false;
    const event = {
      eventId: crypto.randomUUID(), participantId: session.participantId, sessionId: session.sessionId,
      timestampUtc: new Date().toISOString(), condition: session.condition,
      authorityLevel: session.authorityLevel, dataMode: session.dataMode,
      eventType: input.eventType
    };
    for (const key of allowedFields) if (input[key] !== undefined) event[key] = input[key];
    if (typeof event.metadata === 'string' || (event.metadata && typeof event.metadata !== 'object')) return false;
    if (event.metadata && JSON.stringify(event.metadata).length > 1000) return false;
    const items = currentQueue();
    if (items.length >= 2000) { showStatus('Pending queue full'); return false; }
    items.push(event);
    if (!saveQueue(items)) return false;
    showStatus(status());
    if (session.dataMode !== 'Synthetic test') scheduleFlush(200);
    return event.eventId;
  }
  function scheduleFlush(delay) {
    clearTimeout(retryTimer); retryTimer = setTimeout(flush, delay);
  }
  async function flush() {
    const endpoint = config().eventsEndpoint;
    if (session && session.dataMode === 'Synthetic test') { showStatus('Synthetic test · local only'); return; }
    if (!endpoint || !session || !session.consented || inFlight || !navigator.onLine) { showStatus(status()); return; }
    const items = currentQueue(); if (!items.length) { showStatus('Sent'); return; }
    const batch = items.slice(0, 10); inFlight = true; showStatus('Sending');
    try {
      const response = await fetch(endpoint.replace(/\/$/, '') + '/api/research/events', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + session.sessionToken },
        body: JSON.stringify({ schemaVersion: 1, participantId: session.participantId, sessionId: session.sessionId,
          condition: session.condition, authorityLevel: session.authorityLevel, dataMode: session.dataMode, consentVersion: session.consentVersion, events: batch }),
        keepalive: true
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const ack = await response.json();
      const accepted = new Set(Array.isArray(ack.acceptedEventIds) ? ack.acceptedEventIds : []);
      if (!accepted.size) throw new Error('Missing event acknowledgement');
      saveQueue(currentQueue().filter(item => !accepted.has(item.eventId)));
      retryMs = 1000;
      showStatus(currentQueue().length ? 'Pending' : 'Sent');
      if (currentQueue().length) scheduleFlush(250);
    } catch (_) {
      retryMs = Math.min(retryMs * 2, 30000);
      showStatus(navigator.onLine ? 'Pending — retrying' : 'Offline — pending');
      scheduleFlush(retryMs);
    } finally { inFlight = false; }
  }
  root.addEventListener('online', () => scheduleFlush(100));
  root.addEventListener('pagehide', () => { if (currentQueue().length) flush(); });
  function events() { return session ? currentQueue().slice() : []; }
  function clearSyntheticTestData() { if (!session || session.dataMode !== 'Synthetic test') return false; try { localStorage.removeItem(queueKey + ':' + session.sessionId); sessionStorage.removeItem('home-lab-session-v1'); sessionStorage.removeItem('home-lab-study-state-v1'); session = null; showStatus(config().eventsEndpoint ? 'Not configured' : 'Not configured'); return true; } catch (_) { return false; } }
  function sessionInfo() { return session ? { participantId:session.participantId,sessionId:session.sessionId,condition:session.condition,authorityLevel:session.authorityLevel,dataMode:session.dataMode } : null; }
  root.HomeLabResearch = { beginSession, track, flush, status, events, sessionInfo, clearSyntheticTestData };
  showStatus(status());
})(window);
