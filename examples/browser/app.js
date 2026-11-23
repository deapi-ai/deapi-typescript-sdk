// Minimal "bring your own key" page for @deapi/sdk: no framework, no bundler.
//
// The API key lives only in the memory of this tab (the <input> and the client object). It is never
// written to localStorage / sessionStorage / cookies / the URL, never logged, and errors shown on the
// page come from the SDK, whose messages never contain the key.
import { DeapiClient, DeapiError, InferenceType, JobStatus } from '../../dist/index.js';

const $ = (id) => document.getElementById(id);
const els = {
  apiKey: $('apiKey'),
  clientId: $('clientId'),
  forget: $('forget'),
  listModels: $('listModels'),
  model: $('model'),
  prompt: $('prompt'),
  price: $('price'),
  generate: $('generate'),
  cancel: $('cancel'),
  progress: $('progress'),
  result: $('result'),
  log: $('log'),
};

let client; // created lazily from the key in the input
let clientKey; // the key `client` was created with (memory only)
let waitController; // aborts waiting for the current job

function log(message) {
  const line = `[${new Date().toLocaleTimeString()}] ${message}\n`;
  els.log.textContent = line + els.log.textContent;
}

function describe(err) {
  if (err instanceof DeapiError) {
    return `${err.name}${err.statusCode ? ` (HTTP ${err.statusCode})` : ''}: ${err.message}`;
  }
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** The client for the key currently in the input (re-created when the key changes). */
function getClient() {
  const apiKey = els.apiKey.value.trim();
  if (!apiKey) throw new Error('Paste your API key first.');
  if (!client || clientKey !== apiKey) {
    // dangerouslyAllowBrowser: acceptable here because the user supplies their own key.
    client = new DeapiClient({ apiKey, dangerouslyAllowBrowser: true, logger: { warn: () => {} } });
    clientKey = apiKey;
  }
  return client;
}

function forgetKey() {
  waitController?.abort(new Error('Key forgotten'));
  void client?.close();
  client = undefined;
  clientKey = undefined;
  els.apiKey.value = '';
  log('Key forgotten.');
}

/** Run a button action with the buttons disabled and errors shown in the log. */
function action(button, fn) {
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await fn();
    } catch (err) {
      if (err?.name !== 'AbortError') log(describe(err));
    } finally {
      button.disabled = false;
    }
  });
}

action(els.listModels, async () => {
  const page = await getClient().models.list({ inference_types: [InferenceType.TXT2IMG], limit: 50 });
  els.model.replaceChildren(
    ...page.data.map((m) => {
      const option = document.createElement('option');
      option.value = m.slug;
      option.textContent = `${m.name} (${m.slug})`;
      return option;
    }),
  );
  log(`${page.data.length} text-to-image model(s) loaded.`);
});

function imageParams() {
  const model = els.model.value;
  if (!model) throw new Error('Pick a model first ("List text-to-image models").');
  const prompt = els.prompt.value.trim();
  if (!prompt) throw new Error('Enter a prompt.');
  // width / height / steps / seed are filled from the model card by the SDK.
  return { prompt, model };
}

action(els.price, async () => {
  const quote = await getClient().images.generatePrice(imageParams());
  log(`Price: ${quote.price ?? 'n/a'}${quote.is_estimated ? ' (estimated)' : ''}`);
});

action(els.generate, async () => {
  const c = getClient();
  const params = imageParams();
  const clientId = els.clientId.value.trim();
  els.result.replaceChildren();
  els.progress.hidden = false;
  els.progress.value = 0;
  waitController = new AbortController();
  els.cancel.disabled = false;

  let rt;
  try {
    try {
      // Open the socket before submitting so no status event is missed. Without a Client ID the
      // SDK asks the API (GET /websocket) where to connect and which channel is yours.
      rt = await c.realtime(clientId || undefined).connect();
      log('Real-time connection open.');
    } catch (err) {
      rt = undefined;
      log(`No real-time connection (${err.message}); polling instead.`);
    }
    const job = await c.images.generate(params);
    log(`Job submitted: ${job.requestId}`);

    const onProgress = (progress) => {
      if (typeof progress === 'number') els.progress.value = progress;
    };
    const result = rt
      ? await rt.wait(job, { signal: waitController.signal, onProgress: (e) => onProgress(e.progress) })
      : await job.wait({ signal: waitController.signal, onStatus: (r) => onProgress(r.progress) });

    if (result.status === JobStatus.DONE && result.result_url) {
      els.progress.value = 100;
      const img = document.createElement('img');
      img.alt = params.prompt;
      img.referrerPolicy = 'no-referrer';
      img.src = result.result_url; // a storage URL: no key needed, none is sent
      els.result.replaceChildren(img);
      log('Done.');
    } else {
      log(`Job ended with status "${result.status}"${result.error_reason ? `: ${result.error_reason}` : ''}.`);
    }
  } finally {
    els.cancel.disabled = true;
    await rt?.close();
  }
});

els.cancel.addEventListener('click', () => waitController?.abort(new Error('Stopped waiting (the job keeps running).')));
els.forget.addEventListener('click', forgetKey);
// Drop the key when the tab is hidden for good (bfcache / close): nothing is persisted anyway.
window.addEventListener('pagehide', () => {
  client = undefined;
  clientKey = undefined;
  // Also clear the field, so a back/forward-cache restore does not show the key again.
  els.apiKey.value = '';
});
