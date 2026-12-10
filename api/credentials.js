"use strict";

// POST /api/credentials  (pop-up, signature de l'extension vérifiée)
// Identifiant / mot de passe OneStock servant à générer le token (POST /login), par environnement et site.
// { action: "get", site_id, env }                        -> état (configured, user_id, token_generated_at…)
// { action: "set", site_id, env, user_id, password }     -> teste le login puis enregistre (mot de passe chiffré enc:v1)
// { action: "verify", site_id, env, user_id, password }  -> compare aux valeurs enregistrées (identique oui / non)
// { action: "clear", site_id, env }                      -> supprime les identifiants et le token généré du site
// Le mot de passe et le token ne sont jamais renvoyés au navigateur.

const { endpoint } = require("../lib/http");
const onestock = require("../lib/onestock");
const credentials = require("../lib/credentials");

module.exports = endpoint(async (req) => {
  const siteId = onestock.resolveSiteId(req.site_id);
  if (req.action === "set") {
    const st = await credentials.save({ siteId, env: req.env, user: req.user_id, password: req.password });
    return { data: { ...st, saved: true } };
  }
  if (req.action === "verify") {
    return { data: await credentials.verify({ siteId, env: req.env, user: req.user_id, password: req.password }) };
  }
  if (req.action === "clear") return { data: await credentials.clear({ siteId, env: req.env }) };
  return { data: await credentials.describe(siteId, req.env) };
});
