"use strict";

// Identifiant / mot de passe OneStock d'un site (par environnement), utilisés pour générer le token (POST /login).
// Partagé par la pop-up (api/credentials.js) et la page d'administration (api/admin/config.js).
// Stockage dans settings, extension_id '*' : onestock_user, onestock_password (chiffré enc:v1)
// et onestock_generated_token (dernier token généré, chiffré).

const db = require("./db");
const onestock = require("./onestock");
const secret = require("./secret");

function bad(code, message, status = 400) {
  return Object.assign(new Error(message), { status, code });
}

// État des identifiants pour le contexte (jamais le mot de passe ni le token)
async function describe(siteId, env) {
  const cfg = await onestock.siteConfig(siteId, env);
  const user = cfg.raw.onestock_user;
  const generated = cfg.raw.generated_token;
  return {
    configured: onestock.hasCredentials(cfg),
    user_id: user ? user.value : null,
    level: user ? user.level : null, // "site" ou "common" (identifiants communs à tous les sites)
    updated_at: user ? user.updated_at : null,
    token_generated_at: generated ? generated.updated_at : null,
    environment: cfg.ctx.environment,
    site_id: cfg.ctx.site_id,
  };
}

// Teste le login puis enregistre identifiants et token généré.
// loginSiteId : site utilisé pour le test de connexion (le site lui-même, ou un site quelconque pour des
// identifiants communs saisis dans /config.html).
async function save({ siteId, env, user, password, loginSiteId }) {
  user = typeof user === "string" ? user.trim() : "";
  if (!user || user.length > 200) throw bad("invalid_user", "Identifiant manquant ou invalide");
  if (typeof password !== "string" || !password || password.length > 500) throw bad("invalid_password", "Mot de passe manquant ou invalide");
  if (!secret.enabled()) {
    throw bad("encryption_key_missing", "SETTINGS_ENCRYPTION_KEY n'est pas définie sur le serveur : le mot de passe ne peut pas être enregistré chiffré", 500);
  }
  const testSite = loginSiteId || siteId;
  if (!testSite) throw bad("site_id_invalid", "Site requis pour tester la connexion");
  const ctx = onestock.context(siteId, env);
  const testCfg = await onestock.siteConfig(testSite, env);
  const token = await onestock.login({ apiRoot: testCfg.api_root, ctx: testCfg.ctx, user, password, logs: testCfg.api_logs });
  await db.setSettings(ctx, {
    onestock_user: { value: user, scope: "global" },
    onestock_password: { value: secret.encrypt(password), scope: "global" },
  });
  // Le token obtenu par le test est conservé pour le site testé
  await db.setSettings(testCfg.ctx, { generated_token: { value: secret.encrypt(token), scope: "global" } });
  onestock.clearConfigCache();
  onestock.clearLoginCache();
  return describe(siteId, env);
}

async function clear({ siteId, env }) {
  const ctx = onestock.context(siteId, env);
  await db.setSettings(ctx, {
    onestock_user: { value: "", scope: "global" },
    onestock_password: { value: "", scope: "global" },
    generated_token: { value: "", scope: "global" },
  });
  onestock.clearConfigCache();
  onestock.clearLoginCache();
  return describe(siteId, env);
}

module.exports = { describe, save, clear };
