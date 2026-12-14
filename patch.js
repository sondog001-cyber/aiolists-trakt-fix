const fs = require('fs');

function replaceOnce(file, search, replacement) {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(search)) throw new Error(`Patch target not found in ${file}: ${search.slice(0,120)}`);
  fs.writeFileSync(file, text.replace(search, replacement));
}

const traktFile = '/usr/src/app/src/integrations/trakt.js';
const apiFile = '/usr/src/app/src/routes/api.js';
const scriptFile = '/usr/src/app/public/script.js';

// 1) Add Trakt Device Code helpers.
replaceOnce(
  traktFile,
  "async function authenticateTrakt(code, userConfig) {",
  `async function startTraktDeviceAuth() {
  const response = await axios.post('https://api.trakt.tv/oauth/device/code', {
    client_id: TRAKT_CLIENT_ID
  }, {
    headers: { 'Content-Type': 'application/json' },
    timeout: 10000
  });

  return response.data;
}

async function pollTraktDeviceAuth(deviceCode) {
  try {
    const response = await axios.post('https://api.trakt.tv/oauth/device/token', {
      code: deviceCode,
      client_id: TRAKT_CLIENT_ID
    }, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 10000,
      validateStatus: () => true
    });

    if (response.status === 200) {
      const tokens = {
        accessToken: response.data.access_token,
        refreshToken: response.data.refresh_token,
        expiresAt: Date.now() + (response.data.expires_in * 1000)
      };
      const userSettings = await getTraktUserSettings(tokens.accessToken);
      return {
        status: 'authorized',
        uuid: userSettings.uuid,
        username: userSettings.username,
        ...tokens
      };
    }

    if (response.status === 400) return { status: 'pending' };
    if (response.status === 404) return { status: 'invalid' };
    if (response.status === 409) return { status: 'used' };
    if (response.status === 410) return { status: 'expired' };
    if (response.status === 418) return { status: 'denied' };
    if (response.status === 429) return { status: 'slow_down' };

    return {
      status: 'error',
      httpStatus: response.status,
      details: response.data
    };
  } catch (error) {
    return { status: 'error', details: error.message };
  }
}

async function authenticateTrakt(code, userConfig) {`
);

replaceOnce(
  traktFile,
  "  authenticateTrakt,\n",
  "  authenticateTrakt,\n  startTraktDeviceAuth,\n  pollTraktDeviceAuth,\n"
);

// 2) Import helpers into API routes.
replaceOnce(
  apiFile,
  "const { initTraktApi, authenticateTrakt, getTraktAuthUrl, fetchTraktLists, fetchPublicTraktListDetails, validateTraktApi } = require('../integrations/trakt');",
  "const { initTraktApi, authenticateTrakt, startTraktDeviceAuth, pollTraktDeviceAuth, getTraktAuthUrl, fetchTraktLists, fetchPublicTraktListDetails, validateTraktApi } = require('../integrations/trakt');"
);

// 3) Make Render-provided Upstash env vars the default persistence credentials.
replaceOnce(
  apiFile,
  "      req.userConfig = await decompressConfig(configHash);\n      req.configHash = configHash;",
  `      req.userConfig = await decompressConfig(configHash);
      req.configHash = configHash;

      if (!req.userConfig.upstashUrl && process.env.UPSTASH_REDIS_REST_URL) {
        req.userConfig.upstashUrl = process.env.UPSTASH_REDIS_REST_URL;
      }
      if (!req.userConfig.upstashToken && process.env.UPSTASH_REDIS_REST_TOKEN) {
        req.userConfig.upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN;
      }`
);

// 4) Add Device Code endpoints before old PIN auth route.
replaceOnce(
  apiFile,
  "  router.post('/:configHash/trakt/auth', async (req, res) => {",
  `  router.post('/:configHash/trakt/device/start', async (req, res) => {
    try {
      const device = await startTraktDeviceAuth();
      res.json({ success: true, ...device });
    } catch (error) {
      console.error('Error starting Trakt device auth:', error.response?.data || error.message);
      res.status(500).json({ error: 'Failed to start Trakt device authorization' });
    }
  });

  router.post('/:configHash/trakt/device/poll', async (req, res) => {
    try {
      const { deviceCode } = req.body;
      if (!deviceCode) return res.status(400).json({ error: 'Device code is required' });

      const result = await pollTraktDeviceAuth(deviceCode);
      if (result.status !== 'authorized') {
        return res.status(result.status === 'pending' || result.status === 'slow_down' ? 202 : 400)
          .json({ success: false, status: result.status, details: result.details || null });
      }

      const userConfig = req.userConfig;
      userConfig.traktAccessToken = result.accessToken;
      userConfig.traktRefreshToken = result.refreshToken;
      userConfig.traktExpiresAt = result.expiresAt;
      userConfig.traktUuid = result.uuid;
      userConfig.traktUsername = result.username;

      if (userConfig.upstashUrl && userConfig.upstashToken && userConfig.traktUuid) {
        await saveTraktTokens(userConfig, {
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          expiresAt: result.expiresAt
        });
      }

      const newConfigHash = await compressConfig(createConfigForStorage(userConfig));
      res.json({
        success: true,
        status: 'authorized',
        configHash: newConfigHash,
        uuid: result.uuid,
        username: result.username,
        persistent: !!(userConfig.upstashUrl && userConfig.upstashToken)
      });
    } catch (error) {
      console.error('Error polling Trakt device auth:', error.response?.data || error.message);
      res.status(500).json({ error: 'Failed to complete Trakt device authorization' });
    }
  });

  router.post('/:configHash/trakt/auth', async (req, res) => {`
);

// 5) Replace Connect button behavior with Device Code Flow.
const oldLogin = `    // Trakt login button click handler
    elements.traktLoginBtn.addEventListener('click', async function(e) {
      e.preventDefault();
      try {
        if (!state.configHash) {
          showNotification('connections', 'Please wait for configuration to load', 'error');
          return;
        }
        
        // First, check the server to determine if we need PIN flow or redirect flow
        const response = await fetch(\`/\${state.configHash}/trakt/login\`, {
          method: 'GET',
          headers: {
            'Accept': 'application/json'
          }
        });
        
        if (!response.ok) {
          throw new Error(\`Server error: \${response.status}\`);
        }
        
        const data = await response.json();
        
        if (data.requiresManualAuth) {
          // PIN flow - open in new tab and show PIN input
          const newTab = window.open(data.authUrl, '_blank');
          if (!newTab) {
            showNotification('connections', 'Please allow popups or manually visit the Trakt authorization page', 'warning');
          } else {
            showNotification('connections', 'Please authorize the app in the new tab and enter the PIN below', 'info');
          }
          
          // Show PIN input container
          elements.traktLoginBtn.style.setProperty('display', 'none', 'important');
          elements.traktPinContainer.style.setProperty('display', 'flex', 'important');
          elements.traktPin.focus();
          
        } else {
          // Redirect flow - redirect directly
          showNotification('connections', 'Redirecting to Trakt for authorization...', 'info');
          window.location.href = data.authUrl;
        }
        
      } catch (error) {
        console.error('Trakt Login Error:', error);
        showNotification('connections', \`Trakt Login Error: \${error.message}\`, 'error', true);
      }
    });`;

const newLogin = `    // Trakt Device Code login flow
    elements.traktLoginBtn.addEventListener('click', async function(e) {
      e.preventDefault();
      if (!state.configHash) {
        showNotification('connections', 'Please wait for configuration to load', 'error');
        return;
      }

      // Open synchronously so popup blockers do not swallow the verification page.
      const authWindow = window.open('about:blank', '_blank');

      try {
        const response = await fetch(\`/\${state.configHash}/trakt/device/start\`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        });
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.error || 'Failed to start Trakt authorization');

        elements.traktLoginBtn.style.setProperty('display', 'none', 'important');
        elements.traktPinContainer.style.setProperty('display', 'flex', 'important');
        elements.traktPin.value = data.user_code || '';
        elements.traktPin.readOnly = true;
        elements.traktPin.dataset.deviceCode = data.device_code;
        elements.traktPin.dataset.expiresAt = String(Date.now() + ((data.expires_in || 600) * 1000));
        elements.submitTraktPin.querySelector('b').textContent = 'Check Authorization';

        if (authWindow) {
          authWindow.location.href = data.verification_url;
        } else {
          await navigator.clipboard?.writeText(data.user_code || '');
        }

        showNotification(
          'connections',
          \`Enter code \${data.user_code} at \${data.verification_url}. This page will check automatically.\`,
          'info',
          true
        );

        const intervalMs = Math.max((data.interval || 5) * 1000, 5000);
        const poll = async () => {
          if (!elements.traktPin.dataset.deviceCode) return;
          if (Date.now() >= Number(elements.traktPin.dataset.expiresAt || 0)) {
            elements.traktPin.dataset.deviceCode = '';
            showNotification('connections', 'Trakt authorization expired. Click Connect to Trakt and try again.', 'error', true);
            return;
          }
          const done = await handleTraktPinSubmit(true);
          if (!done && elements.traktPin.dataset.deviceCode) {
            setTimeout(poll, intervalMs);
          }
        };
        setTimeout(poll, intervalMs);
      } catch (error) {
        if (authWindow && !authWindow.closed) authWindow.close();
        console.error('Trakt Device Login Error:', error);
        showNotification('connections', \`Trakt Login Error: \${error.message}\`, 'error', true);
      }
    });`;

replaceOnce(scriptFile, oldLogin, newLogin);

// 6) Repurpose old PIN submit handler as Device Code poll.
const oldSubmit = `  async function handleTraktPinSubmit() {
    const pin = elements.traktPin.value.trim();
    if (!pin) return showNotification('connections', 'Please enter your Trakt PIN', 'error');
    try {
      const response = await fetch(\`/\${state.configHash}/trakt/auth\`, {
        method: 'POST', 
        headers: { 'Content-Type': 'application/json' }, 
        body: JSON.stringify({ code: pin }) 
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        throw new Error(data.error || data.details || 'Trakt auth failed');
      }

      if (data.configHash) {
          state.configHash = data.configHash;
          
                updateURL();
      updateStremioButtonHref();
      
      showNotification('connections', \`Successfully connected to Trakt as \${data.username || 'user'}!\`, 'success');
      await loadConfiguration(); 
      } else {
          throw new Error("Received success from server but no new config hash.");
      }
      
    } catch (error) { 
      console.error('Trakt Error:', error); 
      showNotification('connections', \`Trakt Error: \${error.message}\`, 'error', true);
      // Hide PIN container on error, keep login button visible
      elements.traktPinContainer.style.setProperty('display', 'none', 'important');
      elements.traktPin.value = ''; // Clear the PIN field
    }
  }`;

const newSubmit = `  async function handleTraktPinSubmit(silentPending = false) {
    const deviceCode = elements.traktPin.dataset.deviceCode;
    if (!deviceCode) {
      if (!silentPending) showNotification('connections', 'Start Trakt authorization first.', 'error');
      return false;
    }

    try {
      const response = await fetch(\`/\${state.configHash}/trakt/device/poll\`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceCode })
      });
      const data = await response.json();

      if (response.status === 202) {
        if (!silentPending) showNotification('connections', 'Still waiting for Trakt authorization...', 'info');
        return false;
      }

      if (!response.ok || !data.success) {
        const terminal = ['expired', 'denied', 'invalid', 'used'].includes(data.status);
        if (terminal) elements.traktPin.dataset.deviceCode = '';
        throw new Error(data.status || data.error || 'Trakt authorization failed');
      }

      state.configHash = data.configHash;
      elements.traktPin.dataset.deviceCode = '';
      elements.traktPin.readOnly = false;
      elements.traktPin.value = '';
      updateURL();
      updateStremioButtonHref();
      showNotification(
        'connections',
        \`Successfully connected to Trakt as \${data.username || 'user'}!\${data.persistent ? ' Persistence is enabled.' : ''}\`,
        'success',
        true
      );
      await loadConfiguration();
      return true;
    } catch (error) {
      console.error('Trakt Device Auth Error:', error);
      if (!silentPending) showNotification('connections', \`Trakt Error: \${error.message}\`, 'error', true);
      return false;
    }
  }`;

replaceOnce(scriptFile, oldSubmit, newSubmit);

// Clean cancel behavior for device flow.
replaceOnce(
  scriptFile,
  "    elements.traktPin.value = '';\n    showNotification('connections', 'Trakt authentication cancelled', 'info');",
  "    elements.traktPin.value = '';\n    elements.traktPin.readOnly = false;\n    elements.traktPin.dataset.deviceCode = '';\n    showNotification('connections', 'Trakt authentication cancelled', 'info');"
);

console.log('Applied AIOLists Trakt Device Code Flow patch successfully.');

// 7) Fix manifest generation for Upstash-backed Trakt auth.
// Upstream checks the manifest cache before initTraktApi(), so a pre-auth/search-only
// manifest can be reused even after Trakt is connected and its tokens live in Upstash.
replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `async function createAddon(userConfig) {
  const startTime = Date.now();
  
  // Check manifest cache first (if enabled)`,
  `async function createAddon(userConfig) {
  const startTime = Date.now();

  // Hydrate Trakt tokens from Upstash BEFORE computing/reading the manifest cache.
  // This makes Trakt catalogs participate in the cache key and prevents stale
  // search-only manifests after OAuth succeeds.
  await initTraktApi(userConfig);
  
  // Check manifest cache first (if enabled)`
);

replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `  }
  
  await initTraktApi(userConfig);
  const manifest = {`,
  `  }
  
  const manifest = {`
);

console.log('Applied AIOLists manifest cache hydration fix successfully.');

// 8) Trust the known media type for built-in Trakt virtual catalogs.
// Upstream re-probes these catalogs to infer hasMovies/hasShows, and if that
// probe returns no metadata the manifest silently drops Recommended Movies/Shows.
replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `} else if (listSourceInfo.source === 'trakt') { // This now only handles private trakt
      let metadata = userConfig.listsMetadata[currentListId] || userConfig.listsMetadata[listSourceInfo.originalId] || {};
      sourceHasMovies = metadata.hasMovies === true;
      sourceHasShows = metadata.hasShows === true;

        if (listSourceInfo.source === 'trakt' && (typeof metadata.hasMovies !== 'boolean' || typeof metadata.hasShows !== 'boolean' || metadata.errorFetching) && traktAccessToken) {`,
  `} else if (listSourceInfo.source === 'trakt') { // This now only handles private trakt
      let metadata = userConfig.listsMetadata[currentListId] || {};

      // Built-in Trakt virtual catalogs already declare their media type.
      // Do not make manifest visibility depend on a live metadata probe.
      if (currentListId === 'trakt_recommendations_movies' ||
          currentListId === 'trakt_trending_movies' ||
          currentListId === 'trakt_popular_movies') {
        sourceHasMovies = true;
        sourceHasShows = false;
      } else if (currentListId === 'trakt_recommendations_shows' ||
                 currentListId === 'trakt_trending_shows' ||
                 currentListId === 'trakt_popular_shows') {
        sourceHasMovies = false;
        sourceHasShows = true;
      } else if (currentListId === 'trakt_watchlist') {
        sourceHasMovies = true;
        sourceHasShows = true;
      } else {
        sourceHasMovies = metadata.hasMovies === true;
        sourceHasShows = metadata.hasShows === true;
      }

        if (listSourceInfo.source === 'trakt' &&
            !currentListId.startsWith('trakt_recommendations_') &&
            !currentListId.startsWith('trakt_trending_') &&
            !currentListId.startsWith('trakt_popular_') &&
            currentListId !== 'trakt_watchlist' &&
            (typeof metadata.hasMovies !== 'boolean' || typeof metadata.hasShows !== 'boolean' || metadata.errorFetching) &&
            traktAccessToken) {`
);

console.log('Applied AIOLists Trakt virtual catalog manifest fix successfully.');

// 9) Harden Trakt recommendation catalogs for current Trakt API + stale N/A type overrides.
replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `    } else if (listId.startsWith('trakt_recommendations_')) {
        effectiveItemTypeForEndpoint = listId.endsWith('_movies') ? 'movie' : (listId.endsWith('_shows') ? 'series' : null);
        if (!effectiveItemTypeForEndpoint) { 
            console.error(\`[TraktIntegration] Invalid recommendations list ID: \${listId}\`);
            return null; 
        }
        requestUrl = \`\${TRAKT_API_URL}/recommendations/\${effectiveItemTypeForEndpoint === 'series' ? 'shows' : 'movies'}\`;
        if (genre && !isMetadataCheck) params.genres = genre.toLowerCase().replace(/\\s+/g, '-');`,
  `    } else if (listId.startsWith('trakt_recommendations_')) {
        effectiveItemTypeForEndpoint = listId.endsWith('_movies') ? 'movie' : (listId.endsWith('_shows') ? 'series' : null);
        if (!effectiveItemTypeForEndpoint) {
            console.error(\`[TraktIntegration] Invalid recommendations list ID: \${listId}\`);
            return null;
        }
        requestUrl = \`\${TRAKT_API_URL}/recommendations/\${effectiveItemTypeForEndpoint === 'series' ? 'shows' : 'movies'}/\`;
        // Current Trakt recommendations endpoints support limit + filters, but not page.
        params = { limit, extended: 'full' };
        if (genre && !isMetadataCheck) params.genres = genre.toLowerCase().replace(/\\s+/g, '-');`
);

replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `           } else if (listId.startsWith('trakt_recommendations_') || listId.startsWith('trakt_popular_')) {
              if (effectiveItemTypeForEndpoint === 'movie' && entry.ids && entry.title && typeof entry.year === 'number') {
                  resolvedStremioType = 'movie';
                  itemDataForDetails = entry;
              } else if (effectiveItemTypeForEndpoint === 'series' && entry.ids && entry.title && typeof entry.year === 'number') {
                  resolvedStremioType = 'series';
                  itemDataForDetails = entry;
              } else {
                  return null;
              }`,
  `           } else if (listId.startsWith('trakt_recommendations_') || listId.startsWith('trakt_popular_')) {
              // Trakt recommendation responses are direct media objects today, but
              // accept nested movie/show forms too for compatibility.
              const candidate = effectiveItemTypeForEndpoint === 'movie'
                ? (entry.movie || entry)
                : (entry.show || entry);
              if (candidate && candidate.ids && candidate.title) {
                  resolvedStremioType = effectiveItemTypeForEndpoint;
                  itemDataForDetails = candidate;
              } else {
                  return null;
              }`
);

// Force canonical Stremio types for the two recommendation catalogs even if an
// earlier UI config stored a literal "N/A" custom media type.
replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `    const sourceIsStructurallyMergeable = sourceHasMovies && sourceHasShows;
    const customUserDefinedType = customMediaTypeNames?.[currentListId];`,
  `    const sourceIsStructurallyMergeable = sourceHasMovies && sourceHasShows;
    let customUserDefinedType = customMediaTypeNames?.[currentListId];

    if (currentListId === 'trakt_recommendations_movies') {
      customUserDefinedType = 'movie';
      sourceHasMovies = true;
      sourceHasShows = false;
    } else if (currentListId === 'trakt_recommendations_shows') {
      customUserDefinedType = 'series';
      sourceHasMovies = false;
      sourceHasShows = true;
    }`
);

console.log('Applied current Trakt recommendations compatibility fix successfully.');

// 10) Make Trakt Watchlist a Library catalog and add robust recommendation diagnostics/fallback.
replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `    if (currentListId === 'trakt_recommendations_movies') {
      customUserDefinedType = 'movie';
      sourceHasMovies = true;
      sourceHasShows = false;
    } else if (currentListId === 'trakt_recommendations_shows') {
      customUserDefinedType = 'series';
      sourceHasMovies = false;
      sourceHasShows = true;
    }`,
  `    if (currentListId === 'trakt_recommendations_movies') {
      customUserDefinedType = 'movie';
      sourceHasMovies = true;
      sourceHasShows = false;
    } else if (currentListId === 'trakt_recommendations_shows') {
      customUserDefinedType = 'series';
      sourceHasMovies = false;
      sourceHasShows = true;
    } else if (currentListId === 'trakt_watchlist') {
      customUserDefinedType = 'library';
      sourceHasMovies = true;
      sourceHasShows = true;
    }`
);

replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `  const allKnownTypes = new Set(['movie', 'series', 'all']);`,
  `  const allKnownTypes = new Set(['movie', 'series', 'all', 'library']);`
);

replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `    if (requestUrl) { 
        const response = await axios.get(requestUrl, { headers, params });
        if (Array.isArray(response.data)) {
            rawTraktEntries = response.data;
        }
    }`,
  `    if (requestUrl) {
        const response = await axios.get(requestUrl, { headers, params, validateStatus: () => true });

        if (listId.startsWith('trakt_recommendations_')) {
          console.log('[TRAKT RECS] response', {
            listId,
            url: requestUrl,
            status: response.status,
            count: Array.isArray(response.data) ? response.data.length : null,
            sampleKeys: Array.isArray(response.data) && response.data[0] ? Object.keys(response.data[0]) : []
          });
        }

        if (response.status >= 200 && response.status < 300 && Array.isArray(response.data)) {
          rawTraktEntries = response.data;
        } else if (response.status === 401 && !isPublicImport) {
          // One retry after forcing token initialization/refresh.
          const ready = await initTraktApi(userConfig);
          if (ready && userConfig.traktAccessToken) {
            headers['Authorization'] = \`Bearer \${userConfig.traktAccessToken}\`;
            const retry = await axios.get(requestUrl, { headers, params, validateStatus: () => true });
            if (listId.startsWith('trakt_recommendations_')) {
              console.log('[TRAKT RECS] retry', {
                listId,
                status: retry.status,
                count: Array.isArray(retry.data) ? retry.data.length : null
              });
            }
            if (retry.status >= 200 && retry.status < 300 && Array.isArray(retry.data)) {
              rawTraktEntries = retry.data;
            }
          }
        } else {
          console.error('[TraktIntegration] Non-success response', {
            listId,
            status: response.status,
            data: response.data
          });
        }
    }`
);

console.log('Applied Trakt recommendation diagnostics and Library watchlist type fix successfully.');

// 11) Add end-to-end catalog diagnostics and allow TMDB IDs when IMDb is absent.
replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `        const imdbId = itemDataForDetails.ids?.imdb;
        if (!imdbId) return null; 
  
        return {
          imdb_id: imdbId, tmdb_id: itemDataForDetails.ids?.tmdb, title: itemDataForDetails.title,`,
  `        const imdbId = itemDataForDetails.ids?.imdb;
        const tmdbId = itemDataForDetails.ids?.tmdb;
        if (!imdbId && !tmdbId) return null;

        return {
          id: imdbId || (tmdbId ? \`tmdb:\${tmdbId}\` : null),
          imdb_id: imdbId || null, tmdb_id: tmdbId, title: itemDataForDetails.title,`
);

replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `    let metas = await convertToStremioFormat(enrichedResult, userConfig.rpdbApiKey, metadataConfig);
    const convertEndTime = Date.now();`,
  `    let metas = await convertToStremioFormat(enrichedResult, userConfig.rpdbApiKey, metadataConfig);
    const convertEndTime = Date.now();

    if (id === 'trakt_recommendations_movies' || id === 'trakt_recommendations_shows') {
      console.log('[TRAKT RECS] catalog pipeline', {
        id,
        rawCount: itemsResult?.allItems?.length || 0,
        enrichedCount: enrichedItems?.length || 0,
        convertedCount: metas?.length || 0,
        requestedType: type,
        sample: metas?.[0] ? { id: metas[0].id, type: metas[0].type, name: metas[0].name } : null
      });
    }`
);

console.log('Applied Trakt recommendation pipeline diagnostics and TMDB ID fallback successfully.');

// 12) Follow the current Trakt web app recommendation endpoints.
// The official Trakt web client now requests /movies/recommendations and
// /shows/recommendations. The legacy /recommendations/movies and
// /recommendations/shows routes can return HTTP 200 with an empty array.
replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `        requestUrl = \`\${TRAKT_API_URL}/recommendations/\${effectiveItemTypeForEndpoint === 'series' ? 'shows' : 'movies'}/\`;
        // Current Trakt recommendations endpoints support limit + filters, but not page.
        params = { limit, extended: 'full' };`,
  `        requestUrl = \`\${TRAKT_API_URL}/\${effectiveItemTypeForEndpoint === 'series' ? 'shows' : 'movies'}/recommendations\`;
        // Current Trakt recommendations endpoints support limit + filters, but not page.
        params = { limit, extended: 'full' };`
);

console.log('Applied current Trakt recommendation endpoint path fix successfully.');

// 13) Use the same private production recommendation service as the current Trakt web client.
// Trakt's current web app targets Environment.production_private = https://apiz.trakt.tv
// and requests /movies/recommendations or /shows/recommendations with these defaults.
replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `        requestUrl = \`\${TRAKT_API_URL}/\${effectiveItemTypeForEndpoint === 'series' ? 'shows' : 'movies'}/recommendations\`;
        // Current Trakt recommendations endpoints support limit + filters, but not page.
        params = { limit, extended: 'full' };`,
  `        requestUrl = \`https://apiz.trakt.tv/\${effectiveItemTypeForEndpoint === 'series' ? 'shows' : 'movies'}/recommendations\`;
        // Match the current Trakt web client's recommendation request defaults.
        params = {
          limit,
          extended: 'full,images,colors',
          ignore_collected: true,
          ignore_watched: true
        };`
);

console.log('Applied Trakt web-client private recommendation service fix successfully.');

// 14) Supported fallback: if direct recommendations are unavailable/empty,
// resolve any user Smart List whose source is "recommendations".
replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `        requestUrl = \`https://apiz.trakt.tv/\${effectiveItemTypeForEndpoint === 'series' ? 'shows' : 'movies'}/recommendations\`;
        // Match the current Trakt web client's recommendation request defaults.
        params = {
          limit,
          extended: 'full,images,colors',
          ignore_collected: true,
          ignore_watched: true
        };`,
  `        // Use the documented/public recommendation API first. The private
        // apiz.trakt.tv service is restricted to Trakt's own web client.
        requestUrl = \`\${TRAKT_API_URL}/recommendations/\${effectiveItemTypeForEndpoint === 'series' ? 'shows' : 'movies'}/\`;
        params = {
          limit,
          extended: 'full',
          ignore_collected: true,
          ignore_watched: true
        };`
);

replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `        if (response.status >= 200 && response.status < 300 && Array.isArray(response.data)) {
          rawTraktEntries = response.data;
        } else if (response.status === 401 && !isPublicImport) {`,
  `        if (response.status >= 200 && response.status < 300 && Array.isArray(response.data)) {
          rawTraktEntries = response.data;

          // Current public recommendation endpoints can return [] even when
          // Trakt's website has personalized recommendations. Try a supported
          // Smart List source="recommendations" fallback if the user has one.
          if (listId.startsWith('trakt_recommendations_') && rawTraktEntries.length === 0) {
            try {
              const smartListsResponse = await axios.get(
                \`\${TRAKT_API_URL}/users/me/smart-lists\`,
                { headers, timeout: 10000, validateStatus: () => true }
              );

              const wantedMediaType = effectiveItemTypeForEndpoint === 'series' ? 'shows' : 'movies';
              const smartLists = Array.isArray(smartListsResponse.data) ? smartListsResponse.data : [];
              const match = smartLists.find((list) =>
                list &&
                list.source === 'recommendations' &&
                (list.media_type === wantedMediaType || list.media_type === 'media')
              );

              console.log('[TRAKT RECS] smart-list discovery', {
                status: smartListsResponse.status,
                totalSmartLists: smartLists.length,
                matchingRecommendationList: match ? {
                  name: match.name,
                  slug: match.ids?.slug,
                  media_type: match.media_type
                } : null
              });

              if (match?.ids?.slug) {
                const smartItemsResponse = await axios.get(
                  \`\${TRAKT_API_URL}/smart-lists/\${encodeURIComponent(match.ids.slug)}/items\`,
                  {
                    headers,
                    params: { page, limit, extended: 'full' },
                    timeout: 10000,
                    validateStatus: () => true
                  }
                );

                console.log('[TRAKT RECS] smart-list items', {
                  slug: match.ids.slug,
                  status: smartItemsResponse.status,
                  count: Array.isArray(smartItemsResponse.data) ? smartItemsResponse.data.length : null
                });

                if (
                  smartItemsResponse.status >= 200 &&
                  smartItemsResponse.status < 300 &&
                  Array.isArray(smartItemsResponse.data)
                ) {
                  rawTraktEntries = smartItemsResponse.data;
                }
              }
            } catch (smartListError) {
              console.error('[TRAKT RECS] smart-list fallback failed:', smartListError.message);
            }
          }
        } else if (response.status === 401 && !isPublicImport) {`
);

console.log('Applied supported Trakt Smart List recommendations fallback successfully.');










// 15) Add a one-click Smart List initializer because Trakt's current web UI
// only exposes Trending / Anticipated / Popular even though the API contract
// accepts source="recommendations" for Smart Lists.
replaceOnce(
  '/usr/src/app/src/routes/api.js',
  "const path = require('path');",
  "const path = require('path');\nconst axios = require('axios');"
);

replaceOnce(
  '/usr/src/app/src/routes/api.js',
  "const { defaultConfig, staticGenres, TMDB_BEARER_TOKEN, TMDB_REDIRECT_URI, TRAKT_REDIRECT_URI } = require('../config');",
  "const { defaultConfig, staticGenres, TMDB_BEARER_TOKEN, TMDB_REDIRECT_URI, TRAKT_REDIRECT_URI, TRAKT_CLIENT_ID } = require('../config');"
);

replaceOnce(
  '/usr/src/app/src/routes/api.js',
  "  router.post('/:configHash/trakt/device/start', async (req, res) => {",
  `  router.post('/:configHash/trakt/recommendation-smart-lists/init', async (req, res) => {
    try {
      const ready = await initTraktApi(req.userConfig);
      if (!ready || !req.userConfig.traktAccessToken) {
        return res.status(401).json({ success: false, error: 'Trakt is not connected.' });
      }

      const headers = {
        'Content-Type': 'application/json',
        'trakt-api-version': '2',
        'trakt-api-key': TRAKT_CLIENT_ID,
        'Authorization': \`Bearer \${req.userConfig.traktAccessToken}\`
      };

      const existingResponse = await axios.get(
        'https://api.trakt.tv/users/me/smart-lists',
        { headers, timeout: 10000, validateStatus: () => true }
      );

      if (existingResponse.status < 200 || existingResponse.status >= 300) {
        return res.status(existingResponse.status || 500).json({
          success: false,
          error: 'Unable to read Trakt Smart Lists.',
          details: existingResponse.data
        });
      }

      const existing = Array.isArray(existingResponse.data) ? existingResponse.data : [];
      const wanted = [
        { name: 'AIOLists Recommended Movies', source: 'recommendations', media_type: 'movies', privacy: 'private' },
        { name: 'AIOLists Recommended Shows', source: 'recommendations', media_type: 'shows', privacy: 'private' }
      ];

      const results = [];

      for (const definition of wanted) {
        const found = existing.find((list) =>
          list &&
          list.source === 'recommendations' &&
          list.media_type === definition.media_type
        );

        if (found) {
          results.push({
            media_type: definition.media_type,
            status: 'exists',
            name: found.name,
            slug: found.ids?.slug || null
          });
          continue;
        }

        const createResponse = await axios.post(
          'https://api.trakt.tv/users/me/smart-lists',
          definition,
          { headers, timeout: 10000, validateStatus: () => true }
        );

        if (createResponse.status === 201) {
          results.push({
            media_type: definition.media_type,
            status: 'created',
            name: createResponse.data?.name || definition.name,
            slug: createResponse.data?.ids?.slug || null
          });
        } else {
          results.push({
            media_type: definition.media_type,
            status: 'failed',
            httpStatus: createResponse.status,
            details: createResponse.data
          });
        }
      }

      const failed = results.filter(r => r.status === 'failed');
      if (failed.length) {
        const firstStatus = failed[0].httpStatus || 500;
        return res.status(firstStatus).json({
          success: false,
          error: firstStatus === 403
            ? 'Trakt rejected Smart List creation. This feature may require Trakt VIP.'
            : 'One or more recommendation Smart Lists could not be created.',
          results
        });
      }

      manifestCache.clear();
      res.json({ success: true, results });
    } catch (error) {
      console.error('[TRAKT RECS] Smart List initialization failed:', error.response?.data || error.message);
      res.status(500).json({
        success: false,
        error: 'Failed to initialize recommendation Smart Lists.',
        details: error.response?.data || error.message
      });
    }
  });

  router.post('/:configHash/trakt/device/start', async (req, res) => {`
);

replaceOnce(
  '/usr/src/app/public/script.js',
  "        elements.traktPersistenceContainer.style.setProperty('display', 'flex', 'important');",
  `        elements.traktPersistenceContainer.style.setProperty('display', 'flex', 'important');

        let initRecommendationListsBtn = document.getElementById('initTraktRecommendationListsBtn');
        if (!initRecommendationListsBtn) {
          initRecommendationListsBtn = document.createElement('button');
          initRecommendationListsBtn.id = 'initTraktRecommendationListsBtn';
          initRecommendationListsBtn.type = 'button';
          initRecommendationListsBtn.className = 'connection-btn trakt-btn action-btn';
          initRecommendationListsBtn.textContent = 'Create Recommendation Smart Lists';
          initRecommendationListsBtn.style.marginTop = '8px';
          initRecommendationListsBtn.addEventListener('click', initializeTraktRecommendationLists);
          elements.traktPersistenceContainer.insertAdjacentElement('afterend', initRecommendationListsBtn);
        }
        initRecommendationListsBtn.style.setProperty('display', 'inline-flex', 'important');`
);

replaceOnce(
  '/usr/src/app/public/script.js',
  "        elements.traktPersistenceContainer.style.setProperty('display', 'none', 'important');",
  `        elements.traktPersistenceContainer.style.setProperty('display', 'none', 'important');
        const initRecommendationListsBtn = document.getElementById('initTraktRecommendationListsBtn');
        if (initRecommendationListsBtn) {
          initRecommendationListsBtn.style.setProperty('display', 'none', 'important');
        }`
);

replaceOnce(
  '/usr/src/app/public/script.js',
  "  function handleTraktPinCancel() {",
  `  async function initializeTraktRecommendationLists() {
    const button = document.getElementById('initTraktRecommendationListsBtn');
    if (!state.configHash) {
      showNotification('connections', 'Configuration is still loading.', 'error');
      return;
    }

    const originalText = button?.textContent;
    if (button) {
      button.disabled = true;
      button.textContent = 'Creating Recommendation Lists...';
    }

    try {
      const response = await fetch(\`/\${state.configHash}/trakt/recommendation-smart-lists/init\`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await response.json();

      if (!response.ok || !data.success) {
        const detail = Array.isArray(data.results)
          ? data.results.map(r => \`\${r.media_type}: \${r.status}\${r.httpStatus ? ' (' + r.httpStatus + ')' : ''}\`).join(', ')
          : '';
        throw new Error(\`\${data.error || 'Failed to create Trakt Smart Lists'}\${detail ? ' — ' + detail : ''}\`);
      }

      showNotification(
        'connections',
        'Recommendation Smart Lists are ready. Open Recommended Movies/Shows in Stremio again.',
        'success',
        true
      );
    } catch (error) {
      console.error('Recommendation Smart List initialization error:', error);
      showNotification('connections', error.message, 'error', true);
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = originalText || 'Create Recommendation Smart Lists';
      }
    }
  }

  function handleTraktPinCancel() {`
);

console.log('Applied Trakt Recommendation Smart List initializer button successfully.');


// 16) Diagnose whether the connected OAuth account actually has watch history.
// This distinguishes "wrong/empty account" from "Trakt recommendations unavailable to third-party API".
replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `              if (match?.ids?.slug) {
                const smartItemsResponse = await axios.get(`,
  `              if (match?.ids?.slug) {
                const smartItemsResponse = await axios.get(`
);

replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `                if (
                  smartItemsResponse.status >= 200 &&
                  smartItemsResponse.status < 300 &&
                  Array.isArray(smartItemsResponse.data)
                ) {
                  rawTraktEntries = smartItemsResponse.data;
                }
              }
            } catch (smartListError) {`,
  `                if (
                  smartItemsResponse.status >= 200 &&
                  smartItemsResponse.status < 300 &&
                  Array.isArray(smartItemsResponse.data)
                ) {
                  rawTraktEntries = smartItemsResponse.data;
                }
              }

              if (rawTraktEntries.length === 0) {
                try {
                  const [settingsDiag, movieHistoryDiag, showHistoryDiag] = await Promise.all([
                    axios.get(
                      \`\${TRAKT_API_URL}/users/settings\`,
                      { headers, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/history/movies\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/history/shows\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    )
                  ]);

                  console.log('[TRAKT DIAG] connected account', {
                    settingsStatus: settingsDiag.status,
                    username: settingsDiag.data?.user?.username || null,
                    name: settingsDiag.data?.user?.name || null,
                    uuid: settingsDiag.data?.user?.ids?.uuid || null,
                    movieHistoryStatus: movieHistoryDiag.status,
                    movieHistoryCount: Number(movieHistoryDiag.headers?.['x-pagination-item-count'] ?? (Array.isArray(movieHistoryDiag.data) ? movieHistoryDiag.data.length : 0)),
                    showHistoryStatus: showHistoryDiag.status,
                    showHistoryCount: Number(showHistoryDiag.headers?.['x-pagination-item-count'] ?? (Array.isArray(showHistoryDiag.data) ? showHistoryDiag.data.length : 0))
                  });
                } catch (diagError) {
                  console.error('[TRAKT DIAG] failed:', diagError.message);
                }
              }
            } catch (smartListError) {`
);

console.log('Applied connected-account and watch-history diagnostics successfully.');


// 17) Expand diagnostics to the recommendation-driving signals that Trakt's
// current web client exposes: favorites/activity/subgenres, not only history.
replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `                  const [settingsDiag, movieHistoryDiag, showHistoryDiag] = await Promise.all([
                    axios.get(
                      \`\${TRAKT_API_URL}/users/settings\`,
                      { headers, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/history/movies\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/history/shows\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    )
                  ]);\n\n                  console.log('[TRAKT DIAG] connected account', {
                    settingsStatus: settingsDiag.status,
                    username: settingsDiag.data?.user?.username || null,
                    name: settingsDiag.data?.user?.name || null,
                    uuid: settingsDiag.data?.user?.ids?.uuid || null,
                    movieHistoryStatus: movieHistoryDiag.status,
                    movieHistoryCount: Number(movieHistoryDiag.headers?.['x-pagination-item-count'] ?? (Array.isArray(movieHistoryDiag.data) ? movieHistoryDiag.data.length : 0)),
                    showHistoryStatus: showHistoryDiag.status,
                    showHistoryCount: Number(showHistoryDiag.headers?.['x-pagination-item-count'] ?? (Array.isArray(showHistoryDiag.data) ? showHistoryDiag.data.length : 0))
                  });`,
  `                  const [
                    settingsDiag,
                    movieHistoryDiag,
                    showHistoryDiag,
                    watchedMoviesDiag,
                    watchedShowsDiag,
                    ratedMoviesDiag,
                    ratedShowsDiag,
                    favoriteMoviesDiag,
                    favoriteShowsDiag,
                    watchlistMoviesDiag,
                    watchlistShowsDiag
                  ] = await Promise.all([
                    axios.get(
                      \`\${TRAKT_API_URL}/users/settings\`,
                      { headers, params: { extended: 'browsing' }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/history/movies\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/history/shows\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/watched/movies\`,
                      { headers, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/watched/shows\`,
                      { headers, params: { extended: 'noseasons' }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/ratings/movies\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/ratings/shows\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/favorites/movies/rank\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/favorites/shows/rank\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/watchlist/movies/rank\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    ),
                    axios.get(
                      \`\${TRAKT_API_URL}/users/me/watchlist/shows/rank\`,
                      { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                    )
                  ]);

                  const totalFrom = (response) => Number(
                    response.headers?.['x-pagination-item-count'] ??
                    (Array.isArray(response.data) ? response.data.length : 0)
                  );

                  console.log('[TRAKT DIAG] connected account', {
                    settingsStatus: settingsDiag.status,
                    displayName: settingsDiag.data?.user?.username || null,
                    profileName: settingsDiag.data?.user?.name || null,
                    usernameSlug: settingsDiag.data?.user?.ids?.slug || null,
                    uuid: settingsDiag.data?.user?.ids?.uuid || null,
                    vip: settingsDiag.data?.user?.vip ?? null,
                    favoriteGenres: settingsDiag.data?.browsing?.genres?.favorites || [],
                    movieHistoryStatus: movieHistoryDiag.status,
                    movieHistoryCount: totalFrom(movieHistoryDiag),
                    showHistoryStatus: showHistoryDiag.status,
                    showHistoryCount: totalFrom(showHistoryDiag),
                    watchedMoviesStatus: watchedMoviesDiag.status,
                    watchedMoviesCount: Array.isArray(watchedMoviesDiag.data) ? watchedMoviesDiag.data.length : 0,
                    watchedShowsStatus: watchedShowsDiag.status,
                    watchedShowsCount: Array.isArray(watchedShowsDiag.data) ? watchedShowsDiag.data.length : 0,
                    ratedMoviesStatus: ratedMoviesDiag.status,
                    ratedMoviesCount: totalFrom(ratedMoviesDiag),
                    ratedShowsStatus: ratedShowsDiag.status,
                    ratedShowsCount: totalFrom(ratedShowsDiag),
                    favoriteMoviesStatus: favoriteMoviesDiag.status,
                    favoriteMoviesCount: totalFrom(favoriteMoviesDiag),
                    favoriteShowsStatus: favoriteShowsDiag.status,
                    favoriteShowsCount: totalFrom(favoriteShowsDiag),
                    watchlistMoviesStatus: watchlistMoviesDiag.status,
                    watchlistMoviesCount: totalFrom(watchlistMoviesDiag),
                    watchlistShowsStatus: watchlistShowsDiag.status,
                    watchlistShowsCount: totalFrom(watchlistShowsDiag)
                  });`
);

console.log('Applied expanded Trakt recommendation-signal diagnostics successfully.');


// 18) Compare the public API view of the website username directly against "me".
replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `                    watchlistShowsStatus: watchlistShowsDiag.status,
                    watchlistShowsCount: totalFrom(watchlistShowsDiag)
                  });`,
  `                    watchlistShowsStatus: watchlistShowsDiag.status,
                    watchlistShowsCount: totalFrom(watchlistShowsDiag)
                  });

                  try {
                    const explicitUser = 'jarvis-15647299';
                    const encodedUser = encodeURIComponent(explicitUser);

                    const [
                      explicitProfileDiag,
                      explicitMovieHistoryDiag,
                      explicitShowHistoryDiag,
                      explicitWatchedMoviesDiag,
                      explicitWatchedShowsDiag,
                      explicitRatedMoviesDiag,
                      explicitRatedShowsDiag,
                      explicitFavoriteMoviesDiag,
                      explicitFavoriteShowsDiag,
                      explicitWatchlistMoviesDiag,
                      explicitWatchlistShowsDiag,
                      explicitSmartListsDiag
                    ] = await Promise.all([
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}\`,
                        { headers, params: { extended: 'full' }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/history/movies\`,
                        { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/history/shows\`,
                        { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/watched/movies\`,
                        { headers, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/watched/shows\`,
                        { headers, params: { extended: 'noseasons' }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/ratings/movies\`,
                        { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/ratings/shows\`,
                        { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/favorites/movies/rank\`,
                        { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/favorites/shows/rank\`,
                        { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/watchlist/movies/rank\`,
                        { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/watchlist/shows/rank\`,
                        { headers, params: { page: 1, limit: 1 }, timeout: 10000, validateStatus: () => true }
                      ),
                      axios.get(
                        \`\${TRAKT_API_URL}/users/\${encodedUser}/smart-lists\`,
                        { headers, timeout: 10000, validateStatus: () => true }
                      )
                    ]);

                    console.log('[TRAKT DIAG] explicit username', {
                      requestedUser: explicitUser,
                      profileStatus: explicitProfileDiag.status,
                      profileUsername: explicitProfileDiag.data?.username || null,
                      profileName: explicitProfileDiag.data?.name || null,
                      profileSlug: explicitProfileDiag.data?.ids?.slug || null,
                      profileUuid: explicitProfileDiag.data?.ids?.uuid || null,
                      movieHistoryStatus: explicitMovieHistoryDiag.status,
                      movieHistoryCount: totalFrom(explicitMovieHistoryDiag),
                      showHistoryStatus: explicitShowHistoryDiag.status,
                      showHistoryCount: totalFrom(explicitShowHistoryDiag),
                      watchedMoviesStatus: explicitWatchedMoviesDiag.status,
                      watchedMoviesCount: Array.isArray(explicitWatchedMoviesDiag.data) ? explicitWatchedMoviesDiag.data.length : 0,
                      watchedShowsStatus: explicitWatchedShowsDiag.status,
                      watchedShowsCount: Array.isArray(explicitWatchedShowsDiag.data) ? explicitWatchedShowsDiag.data.length : 0,
                      ratedMoviesStatus: explicitRatedMoviesDiag.status,
                      ratedMoviesCount: totalFrom(explicitRatedMoviesDiag),
                      ratedShowsStatus: explicitRatedShowsDiag.status,
                      ratedShowsCount: totalFrom(explicitRatedShowsDiag),
                      favoriteMoviesStatus: explicitFavoriteMoviesDiag.status,
                      favoriteMoviesCount: totalFrom(explicitFavoriteMoviesDiag),
                      favoriteShowsStatus: explicitFavoriteShowsDiag.status,
                      favoriteShowsCount: totalFrom(explicitFavoriteShowsDiag),
                      watchlistMoviesStatus: explicitWatchlistMoviesDiag.status,
                      watchlistMoviesCount: totalFrom(explicitWatchlistMoviesDiag),
                      watchlistShowsStatus: explicitWatchlistShowsDiag.status,
                      watchlistShowsCount: totalFrom(explicitWatchlistShowsDiag),
                      smartListsStatus: explicitSmartListsDiag.status,
                      smartListsCount: Array.isArray(explicitSmartListsDiag.data) ? explicitSmartListsDiag.data.length : 0
                    });
                  } catch (explicitDiagError) {
                    console.error('[TRAKT DIAG] explicit username failed:', explicitDiagError.message);
                  }`
);

console.log('Applied explicit Trakt website-username diagnostics successfully.');


// 19) Recommendation paging: fetch up to Trakt's supported 100-result pool,
// but return 40 items per Stremio scroll page using the request's skip value.
// Other AIOLists catalogs keep their existing page size.
replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `        params = {
          limit,
          extended: 'full',
          ignore_collected: true,
          ignore_watched: true
        };`,
  `        params = {
          limit: isMetadataCheck ? 1 : 100,
          extended: 'full',
          ignore_collected: true,
          ignore_watched: true
        };`
);

replaceOnce(
  '/usr/src/app/src/integrations/trakt.js',
  `      const initialItems = rawTraktEntries.map(entry => {`,
  `      if (listId.startsWith('trakt_recommendations_') && !isMetadataCheck) {
        const recommendationPageSize = 40;
        rawTraktEntries = rawTraktEntries.slice(skip, skip + recommendationPageSize);
        console.log('[TRAKT RECS] page', {
          listId,
          skip,
          pageSize: recommendationPageSize,
          returned: rawTraktEntries.length
        });
      }

      const initialItems = rawTraktEntries.map(entry => {`
);

console.log('Applied 40-item Trakt recommendation scrolling successfully.');


// 20) Make AIOLists catalog-only so full metadata is resolved by the user's
// dedicated metadata addon (e.g. AIOMetadata). Catalog responses still contain
// the required Stremio meta previews; AIOLists simply stops advertising a meta resource.
replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `    resources: ['catalog', 'meta'],`,
  `    resources: ['catalog'],`
);

console.log('Applied catalog-only manifest for external metadata addon handoff successfully.');


// 21) A catalog-only Stremio addon must not register a meta handler.
// The SDK validates that every registered handler is declared in manifest.resources.
{
  const addonBuilderFile = '/usr/src/app/src/addon/addonBuilder.js';
  let source = fs.readFileSync(addonBuilderFile, 'utf8');
  const metaHandlerStart = source.indexOf("  builder.defineMetaHandler(async ({ type, id }) => {");
  const afterMetaHandler = source.indexOf("\n  const endTime = Date.now();", metaHandlerStart);

  if (metaHandlerStart === -1 || afterMetaHandler === -1) {
    throw new Error('Could not locate AIOLists meta handler for catalog-only patch');
  }

  source = source.slice(0, metaHandlerStart) + source.slice(afterMetaHandler);
  fs.writeFileSync(addonBuilderFile, source);
}

console.log('Removed AIOLists meta handler for AIOMetadata handoff successfully.');


// 22) Use the user's AIOMetadata instance to decorate Trakt recommendation and watchlist
// catalog cards (poster art, ratings overlays, backgrounds, etc.).
// Configure with AIOMETA_USER_UUID on Render. The host defaults to the
// user's existing aiometadata.fortheweak.cloud deployment.
replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  "const axios = require('axios');",
  `const axios = require('axios');

const AIOMETA_BASE_URL = (process.env.AIOMETA_BASE_URL || 'https://aiometadata.fortheweak.cloud').replace(/\\/+$/, '');
const AIOMETA_USER_UUID = (process.env.AIOMETA_USER_UUID || '').trim();
const AIOMETA_CACHE_TTL_MS = 5 * 60 * 1000;
const AIOMETA_CONCURRENCY = 6;
const aioMetaPreviewCache = new Map();

async function enrichCatalogItemsWithAioMeta(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return items || [];
  }

  if (!AIOMETA_USER_UUID) {
    console.warn('[AIOMETA] AIOMETA_USER_UUID is not available at runtime');
    return items;
  }

  const results = new Array(items.length);
  let cursor = 0;
  let attempted = 0;
  let succeeded = 0;
  let posterChanged = 0;
  const statusCounts = {};

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;

      const item = items[index];
      const itemId = item?.id || item?.imdb_id;
      const itemType = item?.type === 'series' ? 'series' : 'movie';

      if (!itemId || (!String(itemId).startsWith('tt') && !String(itemId).startsWith('tmdb:'))) {
        results[index] = item;
        continue;
      }

      const cacheKey = \`\${itemType}:\${itemId}\`;
      const cached = aioMetaPreviewCache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp) < AIOMETA_CACHE_TTL_MS) {
        results[index] = { ...item, ...cached.meta, id: itemId, type: item.type,
          poster: cached.meta.poster || item.poster,
          background: cached.meta.background || item.background || item.backdrop };
        continue;
      }

      try {
        const url = \`\${AIOMETA_BASE_URL}/stremio/\${encodeURIComponent(AIOMETA_USER_UUID)}/meta/\${itemType}/\${encodeURIComponent(itemId)}.json\`;
        attempted++;
        const response = await axios.get(url, {
          timeout: 10000,
          validateStatus: () => true
        });
        statusCounts[response.status] = (statusCounts[response.status] || 0) + 1;

        const meta = response.status >= 200 && response.status < 300
          ? response.data?.meta
          : null;

        if (meta) {
          succeeded++;
          if (meta.poster && meta.poster !== item.poster) posterChanged++;
          aioMetaPreviewCache.set(cacheKey, { meta, timestamp: Date.now() });
          results[index] = { ...item, ...meta, id: itemId, type: item.type,
          poster: meta.poster || item.poster,
          background: meta.background || item.background || item.backdrop };
        } else {
          results[index] = item;
        }
      } catch (error) {
        console.warn('[AIOMETA] Preview enrichment failed', {
          id: itemId,
          type: itemType,
          error: error.message
        });
        results[index] = item;
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(AIOMETA_CONCURRENCY, items.length) }, () => worker())
  );

  console.log('[AIOMETA] Meta fetch summary', {
    configured: true,
    requested: items.length,
    attempted,
    succeeded,
    posterChanged,
    statusCounts
  });

  return results;
}`
);

replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `    const { enrichItemsWithMetadata } = require('../utils/metadataFetcher');
    const enrichedItems = await enrichItemsWithMetadata(
      itemsResult.allItems, 
      metadataSource, 
      hasTmdbOAuth, 
      tmdbLanguage, 
      tmdbBearerToken
    );
    const enrichEndTime = Date.now();`,
  `    const { enrichItemsWithMetadata } = require('../utils/metadataFetcher');
    const useAioMetaForCatalog =
      String(id || '').startsWith('trakt_recommendations_') || id === 'trakt_watchlist';

    if (useAioMetaForCatalog) {
      console.log('[AIOMETA] Routing decision', {
        id,
        configured: !!AIOMETA_USER_UUID,
        useAioMetaForCatalog
      });
    }

    let enrichedItems;
    if (useAioMetaForCatalog) {
      const previewItems = id === 'trakt_watchlist'
        ? await enrichItemsWithMetadata(itemsResult.allItems, metadataSource, hasTmdbOAuth, tmdbLanguage, tmdbBearerToken)
        : itemsResult.allItems;
      // Keep the Trakt identity even if baseline metadata uses another ID.
      const stableItems = previewItems.map((item, index) => ({
        ...item, id: itemsResult.allItems[index].id || itemsResult.allItems[index].imdb_id,
        type: itemsResult.allItems[index].type
      }));
      enrichedItems = await enrichCatalogItemsWithAioMeta(stableItems);
      console.log('[AIOMETA] Catalog enrichment', {
        id,
        requested: itemsResult.allItems.length,
        enriched: enrichedItems.filter((item, index) =>
          item && itemsResult.allItems[index] && item.poster !== itemsResult.allItems[index].poster
        ).length
      });
    } else {
      enrichedItems = await enrichItemsWithMetadata(
        itemsResult.allItems,
        metadataSource,
        hasTmdbOAuth,
        tmdbLanguage,
        tmdbBearerToken
      );
    }
    const enrichEndTime = Date.now();`
);

replaceOnce(
  '/usr/src/app/src/addon/addonBuilder.js',
  `    let metas = await convertToStremioFormat(enrichedResult, userConfig.rpdbApiKey, metadataConfig);
    const convertEndTime = Date.now();`,
  `    const converterRpdbKey = useAioMetaForCatalog ? null : userConfig.rpdbApiKey;
    let metas = await convertToStremioFormat(enrichedResult, converterRpdbKey, metadataConfig);
    const convertEndTime = Date.now();`
);

console.log('Applied AIOMetadata recommendation-card enrichment successfully.');


// 23) Stremio's configured catalog URL is served by src/routes/api.js, not the
// SDK handler in addonBuilder.js. Apply the AIOMetadata bridge to that real
// catalog route too.
replaceOnce(
  '/usr/src/app/src/routes/api.js',
  "const path = require('path');\nconst axios = require('axios');",
  `const path = require('path');
const axios = require('axios');

const AIOMETA_BASE_URL = (process.env.AIOMETA_BASE_URL || 'https://aiometadata.fortheweak.cloud').replace(/\\/+$/, '');
const AIOMETA_USER_UUID = (process.env.AIOMETA_USER_UUID || '').trim();
const AIOMETA_API_CACHE_TTL_MS = 5 * 60 * 1000;
const AIOMETA_API_CONCURRENCY = 6;
const aioMetaApiPreviewCache = new Map();

async function enrichApiCatalogItemsWithAioMeta(items) {
  if (!Array.isArray(items) || items.length === 0) return items || [];

  if (!AIOMETA_USER_UUID) {
    console.warn('[AIOMETA API] AIOMETA_USER_UUID is not available at runtime');
    return items;
  }

  const results = new Array(items.length);
  let cursor = 0;
  let attempted = 0;
  let succeeded = 0;
  let posterChanged = 0;
  const statusCounts = {};

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;

      const item = items[index];
      const itemId = item?.id || item?.imdb_id;
      const itemType = item?.type === 'series' ? 'series' : 'movie';

      if (!itemId || (!String(itemId).startsWith('tt') && !String(itemId).startsWith('tmdb:'))) {
        results[index] = item;
        continue;
      }

      const cacheKey = \`\${itemType}:\${itemId}\`;
      const cached = aioMetaApiPreviewCache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp) < AIOMETA_API_CACHE_TTL_MS) {
        const merged = { ...item, ...cached.meta, id: itemId, type: item.type,
          poster: cached.meta.poster || item.poster,
          background: cached.meta.background || item.background || item.backdrop };
        results[index] = merged;
        if (cached.meta?.poster && cached.meta.poster !== item.poster) posterChanged++;
        continue;
      }

      try {
        attempted++;
        const url = \`\${AIOMETA_BASE_URL}/stremio/\${encodeURIComponent(AIOMETA_USER_UUID)}/meta/\${itemType}/\${encodeURIComponent(itemId)}.json\`;
        const response = await axios.get(url, {
          timeout: 10000,
          validateStatus: () => true
        });
        statusCounts[response.status] = (statusCounts[response.status] || 0) + 1;

        const meta = response.status >= 200 && response.status < 300
          ? response.data?.meta
          : null;

        if (meta) {
          succeeded++;
          if (meta.poster && meta.poster !== item.poster) posterChanged++;
          aioMetaApiPreviewCache.set(cacheKey, { meta, timestamp: Date.now() });
          results[index] = { ...item, ...meta, id: itemId, type: item.type,
          poster: meta.poster || item.poster,
          background: meta.background || item.background || item.backdrop };
        } else {
          results[index] = item;
        }
      } catch (error) {
        console.warn('[AIOMETA API] Preview enrichment failed', {
          id: itemId,
          type: itemType,
          error: error.message
        });
        results[index] = item;
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(AIOMETA_API_CONCURRENCY, items.length) }, () => worker())
  );

  console.log('[AIOMETA API] Meta fetch summary', {
    configured: true,
    requested: items.length,
    attempted,
    succeeded,
    posterChanged,
    statusCounts
  });

  return results;
}`
);

replaceOnce(
  '/usr/src/app/src/routes/api.js',
  `      // Enrich items with metadata based on user's metadata source preference
      let enrichedResult = itemsResult;
      if (itemsResult.allItems && itemsResult.allItems.length > 0) {
        const metadataSource = req.userConfig.metadataSource || 'cinemeta';
        const hasTmdbOAuth = !!(req.userConfig.tmdbSessionId && req.userConfig.tmdbAccountId);
        const tmdbLanguage = req.userConfig.tmdbLanguage || 'en-US';
        const tmdbBearerToken = req.userConfig.tmdbBearerToken;
        
        const { enrichItemsWithMetadata } = require('../utils/metadataFetcher');
        const enrichedItems = await enrichItemsWithMetadata(
          itemsResult.allItems, 
          metadataSource, 
          hasTmdbOAuth, 
          tmdbLanguage, 
          tmdbBearerToken
        );
        
        // Update the items result with enriched items
        enrichedResult = {
          ...itemsResult,
          allItems: enrichedItems
        };
      }`,
  `      // Enrich items with metadata based on user's metadata source preference.
      // Trakt recommendation and watchlist catalogs use the user's AIOMetadata instance instead.
      let enrichedResult = itemsResult;
      const useAioMetaForCatalog =
        String(catalogId || '').startsWith('trakt_recommendations_') || catalogId === 'trakt_watchlist';

      if (useAioMetaForCatalog) {
        console.log('[AIOMETA API] Routing decision', {
          id: catalogId,
          configured: !!AIOMETA_USER_UUID,
          useAioMetaForCatalog
        });
      }

      if (itemsResult.allItems && itemsResult.allItems.length > 0) {
        const metadataSource = req.userConfig.metadataSource || 'cinemeta';
        const hasTmdbOAuth = !!(req.userConfig.tmdbSessionId && req.userConfig.tmdbAccountId);
        const tmdbLanguage = req.userConfig.tmdbLanguage || 'en-US';
        const tmdbBearerToken = req.userConfig.tmdbBearerToken;
        
        let enrichedItems;
        if (useAioMetaForCatalog) {
          const { enrichItemsWithMetadata } = require('../utils/metadataFetcher');
          const previewItems = catalogId === 'trakt_watchlist'
            ? await enrichItemsWithMetadata(itemsResult.allItems, metadataSource, hasTmdbOAuth, tmdbLanguage, tmdbBearerToken)
            : itemsResult.allItems;
          // Keep the Trakt identity even if baseline metadata uses another ID.
          const stableItems = previewItems.map((item, index) => ({
            ...item, id: itemsResult.allItems[index].id || itemsResult.allItems[index].imdb_id,
            type: itemsResult.allItems[index].type
          }));
          enrichedItems = await enrichApiCatalogItemsWithAioMeta(stableItems);
        } else {
          const { enrichItemsWithMetadata } = require('../utils/metadataFetcher');
          enrichedItems = await enrichItemsWithMetadata(
            itemsResult.allItems, 
            metadataSource, 
            hasTmdbOAuth, 
            tmdbLanguage, 
            tmdbBearerToken
          );
        }
        
        enrichedResult = {
          ...itemsResult,
          allItems: enrichedItems
        };
      }`
);

replaceOnce(
  '/usr/src/app/src/routes/api.js',
  `      let metas = await convertToStremioFormat(enrichedResult, req.userConfig.rpdbApiKey, metadataConfig);  `,
  `      const converterRpdbKey = useAioMetaForCatalog ? null : req.userConfig.rpdbApiKey;
      let metas = await convertToStremioFormat(enrichedResult, converterRpdbKey, metadataConfig);  `
);

console.log('Applied AIOMetadata bridge to live API catalog route successfully.');

// 24) Bound dependency latency and retain last successful recommendation pools.
(function installReliabilityPatch(fs) {
 const root='/usr/src/app/';
 const p=root+'src/integrations/trakt.js';
 let s=fs.readFileSync(p,'utf8');
 function replace(s,a,b){if(!s.includes(a))throw Error('Reliability target missing: '+a.slice(0,100));return s.replace(a,b);}
 const helper=String.raw`
const recCache = new Map();
const REC_MAX_AGE = 24 * 60 * 60 * 1000;
function recKey(userConfig, listId, genre) {
  if (!userConfig.traktUuid || !userConfig.traktAccessToken) return null;
  return require('crypto').createHash('sha256').update(JSON.stringify([userConfig.traktUuid,userConfig.upstashUrl||'',userConfig.upstashToken||'',listId,genre||''])).digest('hex');
}
async function fetchReliableRecommendations({requestUrl,headers,params,userConfig,listId,genre,effectiveItemTypeForEndpoint,isMetadataCheck}) {
  const key=recKey(userConfig,listId,genre);
  let authFailed=false, refreshed=false;
  const wanted=effectiveItemTypeForEndpoint==='series'?'shows':'movies';
  const validEntries=(data,filterGenre=false)=>Array.isArray(data)?data.filter(entry=>{
    if(!entry || (wanted==='movies' && (entry.show || ['show','episode','season'].includes(entry.type))) || (wanted==='shows' && (entry.movie || entry.type==='movie')))return false;
    const item=(wanted==='shows'?entry.show:entry.movie)||entry;
    return item.title && (item.ids?.imdb||item.ids?.tmdb) && (!filterGenre||!genre||item.genres?.includes(genre.toLowerCase().replace(/\s+/g,'-')));
  }):[];
  async function get(url,query) {
    try {
      let response=await axios.get(url,{headers,params:query,timeout:5000,validateStatus:()=>true});
      if(response.status===401 && !refreshed){
        refreshed=true;
        if(await refreshTraktToken(userConfig)){
          headers.Authorization='Bearer '+userConfig.traktAccessToken;
          response=await axios.get(url,{headers,params:query,timeout:5000,validateStatus:()=>true});
        }
      }
      if(response.status===401||response.status===403)authFailed=true;
      console.log('[TRAKT RELIABILITY]',listId,response.status);
      return response.status>=200&&response.status<300?response.data:null;
    }catch(e){console.warn('[TRAKT RELIABILITY] request failed',e.code||'network');return null;}
  }
  let entries=validEntries(await get(requestUrl,params));
  if(!entries.length&&!authFailed){
    const lists=await get(TRAKT_API_URL+'/users/me/smart-lists');
    const matches=Array.isArray(lists)?lists.filter(l=>l?.source==='recommendations'&&(l.media_type===wanted||l.media_type==='media')):[];
    for(const match of matches.slice(0,2)){
      const id=match.ids?.slug||match.ids?.trakt;
      if(!id)continue;
      entries=validEntries(await get(TRAKT_API_URL+'/smart-lists/'+encodeURIComponent(id)+'/items',{page:1,limit:100,extended:'full'}),true);
      if(entries.length||authFailed)break;
    }
  }
  if(entries.length){
    if(key&&!isMetadataCheck){
      recCache.delete(key);recCache.set(key,{entries,at:Date.now()});
      while(recCache.size>100)recCache.delete(recCache.keys().next().value);
    }
    return entries;
  }
  if(authFailed){if(key)recCache.delete(key);return [];}
  const cached=key&&recCache.get(key);
  if(cached&&Date.now()-cached.at<REC_MAX_AGE){
    console.warn('[TRAKT RELIABILITY] serving last successful pool',listId);
    return cached.entries;
  }
  if(key)recCache.delete(key);
  return [];
}
`;
 s=replace(s,"async function fetchTraktListItems(",helper+"\nasync function fetchTraktListItems(");
 const start=s.indexOf("    if (requestUrl) {");
 const end=s.indexOf("      if (listId.startsWith('trakt_recommendations_') && !isMetadataCheck)",start);
 if(start<0||end<start||!s.slice(start,end).includes("smart-list fallback failed"))throw Error('Unexpected request block');
 s=s.slice(0,start)+String.raw`    if (requestUrl && listId.startsWith('trakt_recommendations_')) {
      rawTraktEntries=await fetchReliableRecommendations({requestUrl,headers,params,userConfig,listId,genre,effectiveItemTypeForEndpoint,isMetadataCheck});
    } else if(requestUrl) {
      let response=await axios.get(requestUrl,{headers,params,timeout:5000,validateStatus:()=>true});
      if(response.status===401&&!isPublicImport&&headers.Authorization&&await refreshTraktToken(userConfig)){
        headers.Authorization='Bearer '+userConfig.traktAccessToken;
        response=await axios.get(requestUrl,{headers,params,timeout:5000,validateStatus:()=>true});
      }
      if(response.status>=200&&response.status<300&&Array.isArray(response.data))rawTraktEntries=response.data;
    }

`+s.slice(end);
 // Refresh directly on a rejected token; serialize rotation within this process.
 s=replace(s,"async function refreshTraktToken(userConfig) {",String.raw`const refreshInFlight = new Map();
async function refreshTraktToken(userConfig) {
  const token=userConfig.traktRefreshToken;
  if(!token)return false;
  const key=require('crypto').createHash('sha256').update(JSON.stringify([token,userConfig.traktUuid||'',userConfig.upstashUrl||'',userConfig.upstashToken||''])).digest('hex');
  let pending=refreshInFlight.get(key);
  if(!pending){
    pending=(async()=>{
      if(!await performTraktRefresh(userConfig))return null;
      return {traktAccessToken:userConfig.traktAccessToken,traktRefreshToken:userConfig.traktRefreshToken,traktExpiresAt:userConfig.traktExpiresAt};
    })();
    refreshInFlight.set(key,pending);
    pending.finally(()=>refreshInFlight.delete(key)).catch(()=>{});
  }
  try{const tokens=await pending;if(!tokens)return false;Object.assign(userConfig,tokens);return true;}
  catch(e){console.warn('[TRAKT AUTH] refresh failed',e.code||'unknown');return false;}
}
async function performTraktRefresh(userConfig) {`);
 s=replace(s,"grant_type: 'refresh_token'\n    });","grant_type: 'refresh_token'\n    }, {timeout:5000});");
 s=replace(s,"if (response.status === 200 && response.data) {\n      const newTokens", "if (response.status === 200 && response.data?.access_token && response.data?.refresh_token && Number(response.data.expires_in)>0) {\n      const newTokens");
 const invalidStart=s.indexOf("    if (error.response?.status === 401) {",s.indexOf("async function performTraktRefresh"));
 const invalidEnd=s.indexOf("    return false;",invalidStart);
 if(invalidStart<0||invalidEnd<invalidStart)throw Error('Refresh error target missing');
 s=s.slice(0,invalidStart)+"    console.warn('[TRAKT AUTH] refresh rejected',error.response?.status||error.code||'unknown');\n"+s.slice(invalidEnd);
 s=s.replaceAll("Date.now() >= new Date(userConfig.traktExpiresAt).getTime()","Date.now() + 60000 >= new Date(userConfig.traktExpiresAt).getTime()");
 fs.writeFileSync(p,s);
 for(const f of ['src/addon/addonBuilder.js','src/routes/api.js']){
   const path=root+f;let t=fs.readFileSync(path,'utf8');
   t=replace(t,"const results = new Array(items.length);","const results = items.slice();\n  const deadline = Date.now() + 3500;");
   t=replace(t,"if (index >= items.length) return;","if (index >= items.length || Date.now() >= deadline) return;");
   t=replace(t,"const response = await axios.get(url, {\n          timeout: 10000,","const response = await axios.get(url, {\n          timeout: Math.max(1, Math.min(1500, deadline - Date.now())),");
   t=replace(t,"error: error.message\n        });","error: error.code || 'metadata unavailable'\n        });");
   // Existing watchlist baseline enrichment is optional too.
   t=t.replaceAll("await enrichItemsWithMetadata(itemsResult.allItems, metadataSource, hasTmdbOAuth, tmdbLanguage, tmdbBearerToken)\n", "await enrichItemsWithMetadata(itemsResult.allItems, metadataSource, hasTmdbOAuth, tmdbLanguage, tmdbBearerToken).catch(() => itemsResult.allItems)\n");
   if(f.endsWith('api.js')){
      t=replace(t,"  router.post('/:configHash/trakt/recommendation-smart-lists/init',",String.raw`  router.get('/:configHash/trakt/health', async (req,res) => {
    res.set('Cache-Control','no-store');
    let auth='unavailable', trakt='not_checked', metadata='not_configured';
    try{
      if(await initTraktApi(req.userConfig)){
        auth='initialized';
        const response=await axios.get('https://api.trakt.tv/users/settings',{
          headers:{'trakt-api-version':'2','trakt-api-key':TRAKT_CLIENT_ID,Authorization:'Bearer '+req.userConfig.traktAccessToken},
          timeout:5000,validateStatus:()=>true});
        trakt=response.status;
      }
    }catch(e){trakt='unreachable';}
    if(AIOMETA_USER_UUID){
      try{
        const response=await axios.get(AIOMETA_BASE_URL+'/stremio/'+encodeURIComponent(AIOMETA_USER_UUID)+'/manifest.json',{timeout:3500,validateStatus:()=>true});
        metadata=response.status;
      }catch(e){metadata='unreachable';}
    }
    res.json({addon:'ok',auth,trakt,metadata});
  });
  router.post('/:configHash/trakt/recommendation-smart-lists/init',`);
   }
   fs.writeFileSync(path,t);
 }
})(fs);
