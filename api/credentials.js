"use strict";

// POST /api/credentials  (pop-up, signature de l'extension vérifiée)
// Identifiant / mot de passe OneStock servant à générer le token (POST /login), par environnement et site.
// { action: "get", site_id, env }                        -> { configured, user_id, updated_at, environment, site_id, token_source }
// { action: "set", site_id, env, user_id, password }     -> teste le login puis enregistre (mot de passe chiffré enc:v1)
// { action: "clear", site_id, env }                      -> supprime les identifiants du site
// Le mot de passe et le token ne sont jamais renvoyés au navigateur.

const { endpoint } = require("../lib/http");
const db = require("../lib/db");
const onestock = require("../lib/onestock");
const secret = require("../lib/secret");

function bad(code, message, status = 400) {
  return Object.assign(new Error(message), { status, code });
}

async function describe(siteId, env) {
  const cfg = await onestock.siteConfig(siteId, env);
  const user = cfg.raw.onestock_user;
  return {
    configured: onestock.hasCredentials(cfg),
    user_id: user ? user.value : null,
    level: user ? user.level : null, // "site" ou "common" (identifiants communs à tous les sites)
    updated_at: user ? user.updated_at : null,
    environment: cfg.ctx.environment,
    site_id: cfg.ctx.site_id,
  };
}

module.exports = endpoint(async (req) => {
  const siteId = onestock.resolveSiteId(req.site_id);
  const ctx = onestock.context(siteId, req.env);

  if (req.action === "set") {
    const user = typeof req.user_id === "string" ? req.user_id.trim() : "";
    const password = typeof req.password === "string" ? req.password : "";
    if (!user || user.length > 200) throw bad("invalid_user", "Identifiant manquant ou invalide");
    if (!password || password.length > 500) throw bad("invalid_password", "Mot de passe manquant ou invalide");
    if (!secret.enabled()) {
      throw bad("encryption_key_missing", "SETTINGS_ENCRYPTION_KEY n'est pas définie sur le serveur : le mot de passe ne peut pas être enregistré chiffré", 500);
    }
    // Test du login avant enregistrement (erreur 401 login_failed si refusé)
    const cfg = await onestock.siteConfig(siteId, req.env);
    await onestock.login({ apiRoot: cfg.api_root, ctx, user, password, logs: cfg.api_logs });
    await db.setSettings(ctx, {
      onestock_user: { value: user, scope: "global" },
      onestock_password: { value: secret.encrypt(password), scope: "global" },
    });
    onestock.clearConfigCache();
    onestock.clearLoginCache();
    return { data: { ...(await describe(siteId, req.env)), saved: true } };
  }

  if (req.action === "clear") {
    await db.setSettings(ctx, {
      onestock_user: { value: "", scope: "global" },
      onestock_password: { value: "", scope: "global" },
    });
    onestock.clearConfigCache();
    onestock.clearLoginCache();
  }
  return { data: await describe(siteId, req.env) };
});
