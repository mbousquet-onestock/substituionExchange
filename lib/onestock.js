"use strict";

// Proxy vers les API OneStock.
// - token généré par POST /login avec l'identifiant / mot de passe OneStock enregistrés pour le site
//   (onglet caché de la pop-up ou /config.html), jamais exposé au navigateur
// - site_id et token sont injectés dans le body de chaque appel
// - chaque appel est journalisé en base (table api_logs, si le paramètre api_logs du site vaut "on"), token masqué

const db = require("./db");
const secret = require("./secret");

// Identifiant de cette extension dans la table settings (partagée entre applicatifs)
const EXTENSION_ID = (process.env.EXTENSION_ID || "substitution").trim();
// Environnements OneStock acceptés et environnement par défaut
const ENVIRONMENTS = (process.env.ONESTOCK_ENVIRONMENTS || "qualif,prod").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const DEFAULT_ENV = (process.env.ONESTOCK_ENV || ENVIRONMENTS[0] || "qualif").toLowerCase();
db.setLegacyEnvironment(DEFAULT_ENV);
// Route de l'API par défaut par environnement (modifiable par site dans /config.html ; ONESTOCK_API_ROOT force la valeur)
const ENV_API_ROOTS = { qualif: "https://api-qualif.onestock-retail.com", prod: "https://api.onestock-retail.com" };
function defaultApiRoot(env) {
  return (process.env.ONESTOCK_API_ROOT || ENV_API_ROOTS[env] || ENV_API_ROOTS.qualif).replace(/\/+$/, "");
}
const DEFAULT_API_ROOT = defaultApiRoot(DEFAULT_ENV);
// Statuts de ligne de commande éligibles à la substitution : "*" = tous
const DEFAULT_SUBSTITUTION_STATES = process.env.DEFAULT_SUBSTITUTION_STATES || "*";
// Statut appliqué aux lignes substituées (doit exister dans le diagramme d'états OneStock)
const DEFAULT_SUBSTITUTED_STATE = process.env.DEFAULT_SUBSTITUTED_STATE || "substituted";
// Journalisation des appels API OneStock (table api_logs) : "on" / "off", réglable par site dans /config.html
const DEFAULT_API_LOGS = process.env.DEFAULT_API_LOGS === "off" ? "off" : "on";
// Durée de cache (secondes) de la configuration d'un site par instance serveur
const SETTINGS_CACHE_MS = Math.max(0, Number(process.env.SETTINGS_CACHE_SECONDS ?? 30)) * 1000;
// Transport des GET avec body : "xget" (recommandé par la doc OneStock) ou "override" (POST + X-HTTP-Method-Override)
const GET_TRANSPORT = process.env.ONESTOCK_GET_TRANSPORT === "override" ? "override" : "xget";
const MAX_LOGGED_RESPONSE = 4000;
// Langue par défaut (repli des fiches articles) si non configurée pour le site
const DEFAULT_LANG = (process.env.DEFAULT_LANG || "fr").toLowerCase();

// Écritures autorisées uniquement pour les traitements serveur (jamais via le proxy du navigateur)
const INTERNAL_ALLOWED = [
  { method: "POST", pattern: /^\/v3\/orders$/ },
  { method: "PATCH", pattern: /^\/v3\/line_item_groups$/ },
];

// Routes autorisées via le proxy (lecture seule)
const ALLOWED = [
  { method: "GET", pattern: /^\/v[1-4]\/orders\/[^/?#]+$/ },
  { method: "GET", pattern: /^\/v[1-4]\/items$/ },
  { method: "GET", pattern: /^\/v[1-4]\/line_item_groups$/ },
];

// Noms des features produit configurées sur le site OneStock
const FEATURES = {
  name: process.env.FEATURE_NAME || "name",
  color: process.env.FEATURE_COLOR || "color",
  size: process.env.FEATURE_SIZE || "size",
};

// Champs demandés à GET /v3/orders/{id}
function orderFields() {
  const f = [FEATURES.name, FEATURES.color, FEATURES.size];
  return [
    "id", "types", "state",
    "order_items._id", "order_items.item_id", "order_items.quantity",
    "order_items.pricing_details.unit_price", "order_items.pricing_details.currency",
    ...f.map((n) => `order_items.item.features.${n}`),
    "line_item_groups.id", "line_item_groups.order_item_id", "line_item_groups.item_id",
    "line_item_groups.quantity", "line_item_groups.state",
    ...f.map((n) => `line_item_groups.item.features.${n}`),
  ];
}

// Normalise et valide une route d'API saisie dans la config.
// Le token y étant envoyé, seules les URL https en *.onestock-retail.com sont acceptées.
function normalizeApiRoot(value) {
  let url;
  try { url = new URL(String(value).trim()); } catch (e) { return null; }
  if (url.protocol !== "https:" || !/(^|\.)onestock-retail\.com$/i.test(url.hostname)) return null;
  if (url.search || url.hash || url.username || url.password) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function normalizeLang(value) {
  const v = String(value || "").trim().toLowerCase();
  return /^[a-z]{2}$/.test(v) ? v : null;
}

// Statuts : liste séparée par des virgules ("*" = tous) -> tableau normalisé, ou null si invalide
function normalizeStates(value) {
  const list = String(value || "").split(/[,;\s]+/).map((v) => v.trim()).filter(Boolean);
  if (!list.length) return [];
  if (list.includes("*")) return ["*"];
  return list.every((v) => /^[\w.-]{1,64}$/.test(v)) ? [...new Set(list)] : null;
}

// Statut unique (ex. "substituted") -> valeur normalisée, "" si vide, null si invalide
function normalizeState(value) {
  const v = String(value || "").trim();
  if (!v) return "";
  return /^[\w.-]{1,64}$/.test(v) ? v : null;
}

// "on" / "off" (accepte aussi true/false, 1/0, oui/non) -> "on" | "off", "" si vide, null si invalide
function normalizeOnOff(value) {
  const v = String(value == null ? "" : value).trim().toLowerCase();
  if (!v) return "";
  if (["on", "true", "1", "oui", "yes"].includes(v)) return "on";
  if (["off", "false", "0", "non", "no"].includes(v)) return "off";
  return null;
}

function resolveEnv(requested) {
  const env = String(requested || "").trim().toLowerCase();
  if (!env) return DEFAULT_ENV;
  if (!ENVIRONMENTS.includes(env)) {
    throw Object.assign(new Error(`Environnement inconnu : ${env}`), { status: 400, code: "env_invalid", vars: { env } });
  }
  return env;
}

// Contexte de configuration : { extension_id, environment, site_id }
function context(siteId, env) {
  return { extension_id: EXTENSION_ID, environment: resolveEnv(env), site_id: siteId || "" };
}

function defaultsFor(env) {
  return {
    api_root: defaultApiRoot(env), default_lang: DEFAULT_LANG,
    substitution_states: DEFAULT_SUBSTITUTION_STATES, substituted_state: DEFAULT_SUBSTITUTED_STATE,
    api_logs: DEFAULT_API_LOGS,
  };
}

// Contextes dont les lignes par défaut ont déjà été créées (par instance)
const seeded = new Set();

// Garantit la présence en base des paramètres (route, langue, statuts éligibles, statut des lignes substituées) :
// d'abord au niveau commun de l'environnement (site_id vide), puis pour le site.
async function ensureSiteDefaults(ctx, force) {
  const id = `${ctx.extension_id}|${ctx.environment}|${ctx.site_id}`;
  if (!force && seeded.has(id)) return;
  const defaults = defaultsFor(ctx.environment);
  await db.ensureDefaults({ ...ctx, site_id: "" }, defaults);
  if (ctx.site_id) await db.ensureDefaults(ctx, defaults);
  seeded.add(id);
}

// Configuration effective d'un site (extension > global, site > commun, sinon valeur par défaut).
// Gardée en cache SETTINGS_CACHE_SECONDS (30 s par défaut) par instance serveur.
const configCache = new Map();

function clearConfigCache() { configCache.clear(); }

async function siteConfig(siteId, env) {
  const ctx = context(siteId, env);
  const id = `${ctx.extension_id}|${ctx.environment}|${ctx.site_id}`;
  const hit = configCache.get(id);
  if (hit && hit.expires > Date.now()) return hit.promise;
  const promise = loadSiteConfig(ctx);
  configCache.set(id, { promise, expires: Date.now() + SETTINGS_CACHE_MS });
  promise.catch(() => configCache.delete(id));
  return promise;
}

async function loadSiteConfig(ctx) {
  await ensureSiteDefaults(ctx);
  const s = await db.getSettings(ctx);
  const d = defaultsFor(ctx.environment);
  return {
    ctx,
    api_root: (s.api_root && s.api_root.value) || d.api_root,
    default_lang: (s.default_lang && s.default_lang.value) || d.default_lang,
    substitution_states: normalizeStates((s.substitution_states && s.substitution_states.value) || d.substitution_states) || ["*"],
    substituted_state: (s.substituted_state && s.substituted_state.value) || d.substituted_state || "",
    api_logs: (normalizeOnOff(s.api_logs && s.api_logs.value) || d.api_logs) === "on",
    raw: s,
  };
}

// ---------- Génération du token par identifiant / mot de passe (POST /login) ----------

// Durée de vie supposée d'un token généré (renouvelé avant, et immédiatement sur un 401)
const LOGIN_TOKEN_TTL_MS = Math.max(60, Number(process.env.LOGIN_TOKEN_TTL_SECONDS || 3000)) * 1000;
const loginCache = new Map(); // env|site|user -> { promise, expires }

function loginCacheKey(ctx, user) { return `${ctx.environment}|${ctx.site_id}|${user}`; }

// POST {api_root}/v3/login { site_id, user_id, password } -> token (journalisé sans mot de passe ni token)
async function login({ apiRoot, ctx, user, password, logs }) {
  const url = `${apiRoot}/v3/login`;
  const payload = { site_id: ctx.site_id, user_id: user, password };
  const started = Date.now();
  const log = { extension_id: ctx.extension_id, environment: ctx.environment, site_id: ctx.site_id, method: "POST", url, request: redact(payload) };
  let res;
  let text;
  try {
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(payload) });
    text = await res.text();
  } catch (e) {
    const reason = e.cause ? `${e.message} (${e.cause.code || e.cause.message})` : e.message;
    if (logs) await safeLog({ ...log, duration_ms: Date.now() - started, error: reason });
    throw Object.assign(new Error(`Appel OneStock impossible : ${reason}`), { status: 502, code: "network", vars: { reason } });
  }
  let data;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text.slice(0, 300) }; }
  const safeResponse = data && data.token ? JSON.stringify({ ...data, token: "***" }) : text.slice(0, MAX_LOGGED_RESPONSE);
  if (logs) await safeLog({ ...log, status: res.status, duration_ms: Date.now() - started, response: safeResponse });
  if (res.ok && data && data.token) return String(data.token);
  const msg = (data && (data.message || data.error)) || `HTTP ${res.status}`;
  // Détail de l'appel pour le diagnostic : adresse, payload (mot de passe masqué, longueur seule), réponse brute
  const request = JSON.stringify({ ...payload, password: `*** (${String(password).length} car.)` });
  const response = (text || "").slice(0, 300) || "(vide)";
  throw Object.assign(new Error(`Connexion OneStock refusée (${res.status}) : ${msg} — POST ${url} — payload ${request} — réponse ${response}`),
    { status: res.status === 401 || res.status === 400 ? 401 : 502, auth: true, code: "login_failed",
      vars: { status: res.status, message: msg, url, request, response } });
}

function hasCredentials(cfg) {
  return !!(cfg.raw.onestock_user && cfg.raw.onestock_user.value && cfg.raw.onestock_password && cfg.raw.onestock_password.value);
}

function clearLoginCache() { loginCache.clear(); }

// Enregistre le token généré dans settings (chiffré, par environnement et site, extension '*'),
// pour qu'il soit réutilisé par toutes les fonctions / instances au lieu d'un nouveau login.
async function saveGeneratedToken(ctx, token) {
  try {
    await db.setSettings(ctx, { generated_token: { value: secret.encrypt(token), scope: "global" } });
  } catch (e) {
    console.error("Enregistrement du token généré impossible :", e.message);
  }
}

// Nouveau token : POST /login avec les identifiants du site, puis enregistrement en base
async function generateToken(cfg) {
  const user = cfg.raw.onestock_user.value;
  const password = secret.decrypt(cfg.raw.onestock_password.value).value;
  const token = await login({ apiRoot: cfg.api_root, ctx: cfg.ctx, user, password, logs: cfg.api_logs });
  await saveGeneratedToken(cfg.ctx, token);
  return token;
}

// Token OneStock du site, en clair, utilisé par tous les appels aux API OneStock.
// Il est toujours généré par POST /login avec l'identifiant / mot de passe enregistrés pour le site :
//   1. token de cette instance (cache mémoire, LOGIN_TOKEN_TTL_SECONDS) ;
//   2. sinon token généré enregistré en base pour le site (partagé entre instances) ;
//   3. sinon nouveau login (puis enregistrement).
// force = true (OneStock a répondu 401 : token expiré) : nouveau login.
// Sans identifiants : erreur credentials_missing (la pop-up ouvre alors l'onglet de connexion).
function resolveToken(cfg, force) {
  if (!hasCredentials(cfg)) {
    return Promise.reject(Object.assign(
      new Error(`Aucun identifiant OneStock enregistré pour le site ${cfg.ctx.site_id} (${cfg.ctx.environment}) : saisissez-le dans l'onglet Connexion OneStock`),
      { status: 401, auth: true, code: "credentials_missing", vars: { site_id: cfg.ctx.site_id, env: cfg.ctx.environment } }));
  }
  const user = cfg.raw.onestock_user.value;
  const key = loginCacheKey(cfg.ctx, user);
  const hit = loginCache.get(key);
  if (!force && hit && hit.expires > Date.now()) {
    cfg.token_source = hit.source;
    return hit.promise;
  }
  const stored = !force && cfg.raw.generated_token && cfg.raw.generated_token.value;
  const entry = { expires: Date.now() + LOGIN_TOKEN_TTL_MS };
  if (stored) {
    entry.source = { source: "login", user, reused: true, generated_at: cfg.raw.generated_token.updated_at };
    // Token enregistré illisible (clé changée, valeur altérée) : nouvelle connexion
    entry.promise = Promise.resolve().then(() => secret.decrypt(stored).value).catch(() => generateToken(cfg));
  } else {
    entry.source = { source: "login", user, reused: false, generated_at: new Date().toISOString() };
    entry.promise = generateToken(cfg);
  }
  if (force && cfg.raw.generated_token) cfg.raw.generated_token = null; // le token en base est périmé
  loginCache.set(key, entry);
  entry.promise.catch(() => loginCache.delete(key));
  cfg.token_source = entry.source;
  return entry.promise;
}

function resolveSiteId(requested) {
  const siteId = process.env.ONESTOCK_SITE_ID || requested;
  if (!/^[a-z0-9_-]{1,32}$/i.test(siteId || "")) {
    throw Object.assign(new Error("site_id manquant ou invalide"), { status: 400, code: "site_id_invalid" });
  }
  return siteId;
}

function isAllowed(method, path, internal) {
  const list = internal ? ALLOWED.concat(INTERNAL_ALLOWED) : ALLOWED;
  return list.some((r) => r.method === method && r.pattern.test(path));
}

function redact(body) {
  if (!body || typeof body !== "object") return body;
  return { ...body, ...(body.token ? { token: "***" } : {}), ...(body.password ? { password: "***" } : {}) };
}

async function safeLog(entry) {
  try {
    await db.addLog(entry);
  } catch (e) {
    console.error("Journalisation impossible :", e.message);
  }
}

// Appelle OneStock et renvoie { status, data } tel que reçu.
// internal : appel fait par un traitement serveur (autorise aussi les écritures de INTERNAL_ALLOWED)
async function call(opts) {
  const r = await callOnce(opts);
  // Token refusé (expiré) : nouveau login puis une seule nouvelle tentative
  if (r.status === 401 && r.cfg) {
    const again = await callOnce({ ...opts, forceToken: true });
    return { status: again.status, data: again.data };
  }
  return { status: r.status, data: r.data };
}

async function callOnce(opts) {
  let { method, path, body, siteId, env, internal } = opts;
  method = String(method || "GET").toUpperCase();
  if (typeof path !== "string" || !isAllowed(method, path, internal)) {
    throw Object.assign(new Error(`Route non autorisée par le proxy : ${method} ${path}`), { status: 403, code: "route_forbidden", vars: { route: `${method} ${path}` } });
  }
  siteId = resolveSiteId(siteId);

  const cfg = await siteConfig(siteId, env);
  const token = await resolveToken(cfg, opts && opts.forceToken);

  const url = `${cfg.api_root}${path}`;
  const payload = { ...(body || {}), site_id: siteId, token };
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  let httpMethod = method;
  if (method === "GET") {
    if (GET_TRANSPORT === "override") {
      httpMethod = "POST";
      headers["X-HTTP-Method-Override"] = "GET";
    } else {
      httpMethod = "XGET";
    }
  }

  const started = Date.now();
  const log = { extension_id: cfg.ctx.extension_id, environment: cfg.ctx.environment, site_id: siteId, method: httpMethod === method ? method : `${method} (${httpMethod})`, url, request: redact(payload) };
  let res;
  let text;
  try {
    res = await fetch(url, { method: httpMethod, headers, body: JSON.stringify(payload) });
    text = await res.text();
  } catch (e) {
    const reason = e.cause ? `${e.message} (${e.cause.code || e.cause.message})` : e.message;
    if (cfg.api_logs) await safeLog({ ...log, duration_ms: Date.now() - started, error: reason });
    throw Object.assign(new Error(`Appel OneStock impossible : ${reason}`), { status: 502, code: "network", vars: { reason } });
  }

  if (cfg.api_logs) await safeLog({
    ...log,
    status: res.status,
    duration_ms: Date.now() - started,
    response: text.length > MAX_LOGGED_RESPONSE ? `${text.slice(0, MAX_LOGGED_RESPONSE)}…` : text,
  });

  let data;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text.slice(0, 1000) }; }
  return { status: res.status, data, cfg };
}

// ---------- Contexte de la pop-up : API et environnement ----------
// OneStock transmet dans onestock_data l'adresse de l'API du site (api_url, ex. https://p0038.api.qualif.onestock-retail.com)
// et ouvre la pop-up depuis le back-office (parent_url, ex. https://admin.eu1.qualif.onestock-retail.com).
//   - API : api_url du contexte (https, domaine onestock-retail.com) ;
//   - environnement : nom d'environnement connu présent dans l'adresse (…qualif… -> qualif),
//     sinon "prod" pour une adresse OneStock sans environnement (admin.onestock-retail.com, p0038.api.onestock-retail.com).

function envFromHost(origin) {
  let url;
  try { url = new URL(String(origin || "")); } catch (e) { return null; }
  if (url.protocol !== "https:" || !/(^|\.)onestock-retail\.com$/i.test(url.hostname)) return null;
  const labels = url.hostname.toLowerCase().replace(/\.onestock-retail\.com$/, "").split(/[.-]/);
  const named = ENVIRONMENTS.find((env) => env !== "prod" && labels.includes(env));
  if (named) return named;
  const known = ["qualif", "preprod", "staging", "sandbox", "dev", "test", "recette", "uat"];
  if (labels.some((l) => known.includes(l))) return null; // environnement non déclaré dans ONESTOCK_ENVIRONMENTS
  return ENVIRONMENTS.includes("prod") ? "prod" : null;
}

function fromContext(params) {
  const apiRoot = params && params.api_url ? normalizeApiRoot(params.api_url) : null;
  const env = envFromHost(params && params.api_url) || envFromHost(params && params.bo_origin);
  if (!apiRoot && !env) return null;
  return { api_root: apiRoot, env };
}

// Applique le contexte aux paramètres d'un appel de la pop-up : environnement déduit (prime sur le paramètre env),
// route de l'API du site alignée sur api_url (enregistrée dans settings pour le site si elle diffère ; le token
// généré pour l'ancienne route est alors effacé).
async function applyContext(params) {
  const c = fromContext(params);
  if (!c) return null;
  if (c.env) params.env = c.env;
  const siteId = resolveSiteId(params.site_id);
  if (!siteId || !c.api_root) return c;
  try {
    const cfg = await siteConfig(siteId, params.env);
    if (cfg.api_root !== c.api_root) {
      await db.setSettings(cfg.ctx, {
        api_root: { value: c.api_root, scope: "global" },
        generated_token: { value: "", scope: "global" },
      });
      clearConfigCache();
      clearLoginCache();
    }
  } catch (e) {
    console.error("Route de l'API du contexte non appliquée :", e.message);
  }
  return c;
}

module.exports = {
  fromContext, applyContext, envFromHost,
  call, isAllowed, siteConfig, resolveToken, login, clearLoginCache, hasCredentials, clearConfigCache, normalizeOnOff, normalizeState, ensureSiteDefaults, context, defaultsFor, resolveSiteId, resolveEnv,
  normalizeApiRoot, normalizeLang, normalizeStates, orderFields,
  EXTENSION_ID, ENVIRONMENTS, DEFAULT_ENV, DEFAULT_API_ROOT, DEFAULT_LANG,
};
