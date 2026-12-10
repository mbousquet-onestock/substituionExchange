# Prompt : gestion du token OneStock (identifiant / mot de passe → /login)

> Copier tout le bloc ci-dessous dans la session du script à modifier.
> Adapter si besoin la section « À adapter » en fin de prompt.

---

Modifie la gestion du token OneStock de ce script. Le nouveau fonctionnement est le suivant : **le token n'est plus jamais configuré ni lu tel quel**. Il est **toujours généré par `POST {api_root}/v3/login`** à partir d'un identifiant et d'un mot de passe enregistrés **par environnement et par site** dans la table Postgres `settings`. Ce token est ensuite utilisé pour **tous** les appels aux API OneStock.

## 1. Ce qu'il faut supprimer

- Toute lecture d'un token configuré : clé `onestock_token` dans `settings`, variable d'environnement, API Settings d'une autre application (`SETTINGS_API_URL` / `SETTINGS_API_KEY`), saisie manuelle d'un token.
- Ne pas supprimer les lignes `onestock_token` existantes de la table : elles sont simplement ignorées.

## 2. Stockage (table `settings` partagée entre applications)

Table existante, à ne pas recréer :

```sql
settings(extension_id text, environment text, site_id text, key text, value text, updated_at timestamptz,
         scope text GENERATED (… 'global' si extension_id = '*' …),
         PRIMARY KEY (extension_id, environment, site_id, key))
```

Clés utilisées, toutes avec `extension_id = '*'` (portée globale, partagées entre applications) :

| key | contenu |
|---|---|
| `onestock_user` | identifiant OneStock (en clair) |
| `onestock_password` | mot de passe, **chiffré** `enc:v1` |
| `onestock_generated_token` | dernier token généré, **chiffré** `enc:v1` (écrit par l'application) |
| `onestock_api_root` | route de l'API (ex. `https://api-qualif.onestock-retail.com`) |

Résolution par site : valeur du site (`site_id = {site}`) en priorité, sinon valeur commune (`site_id = ''` ou `'*'`), dans le même `environment` (`qualif`, `prod`…). Requête type :

```sql
SELECT key, value, updated_at FROM settings
WHERE environment = $1 AND key = ANY($2) AND extension_id = '*' AND site_id IN ($3, '', '*')
ORDER BY (site_id = $3) DESC, updated_at DESC
```

Écriture : `INSERT … ON CONFLICT (extension_id, environment, site_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`.

## 3. Chiffrement (format `enc:v1`, compatible avec les autres applications)

`SETTINGS_ENCRYPTION_KEY` (variable d'environnement, **obligatoire**) : 64 caractères hex, ou 32 octets en base64, sinon phrase secrète hachée en SHA-256. Format : `enc:v1:` + base64(iv 12 octets | tag 16 octets | texte chiffré), AES-256-GCM. Une valeur sans préfixe `enc:v1:` est lue telle quelle (ancienne valeur en clair).

```js
const crypto = require("crypto");
const PREFIX = "enc:v1:";
function key() {
  const v = String(process.env.SETTINGS_ENCRYPTION_KEY || "").trim();
  if (!v) throw Object.assign(new Error("SETTINGS_ENCRYPTION_KEY n'est pas définie"), { code: "encryption_key_missing" });
  if (/^[\da-f]{64}$/i.test(v)) return Buffer.from(v, "hex");
  const b64 = Buffer.from(v, "base64");
  if (b64.length === 32 && /^[A-Za-z0-9+/=_-]+$/.test(v)) return b64;
  return crypto.createHash("sha256").update(v).digest();
}
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), data]).toString("base64");
}
function decrypt(stored) {
  if (typeof stored !== "string" || !stored.startsWith(PREFIX)) return stored;
  const buf = Buffer.from(stored.slice(PREFIX.length), "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}
```

## 4. Génération du token

```
POST {api_root}/v3/login
Content-Type: application/json
{ "site_id": "<site>", "user_id": "<onestock_user>", "password": "<mot de passe déchiffré>" }
→ 200 { "token": "..." }
```

- Réponse sans `token` ou statut ≠ 2xx → erreur `login_failed` (HTTP 401 si OneStock a répondu 400/401, sinon 502), avec le message OneStock.
- Le token obtenu est utilisé dans **le body** de chaque appel OneStock (`{ site_id, token, ... }`), comme avant.

## 5. Obtention du token pour un appel (`resolveToken(env, site, force)`)

1. Pas d'identifiant ou pas de mot de passe pour le site (ni au niveau commun) → refuser l'appel avec l'erreur `credentials_missing` (HTTP 401, `{ error, code: "credentials_missing", site_id, env, auth_error: true }`). Aucun appel OneStock n'est fait.
2. Cache mémoire de l'instance, clé `{env}|{site}|{user}`, durée `LOGIN_TOKEN_TTL_SECONDS` (défaut 3000 s, minimum 60) → réutilisé s'il est valide. Mettre en cache **la promesse** pour que les appels simultanés ne déclenchent qu'un seul login ; la retirer du cache si elle échoue.
3. Sinon, `onestock_generated_token` en base (sauf si `force`) → déchiffré et réutilisé (partage entre instances / fonctions serverless). **S'il ne se déchiffre pas** (clé changée, valeur altérée) → nouveau login, pas d'erreur.
4. Sinon → login (§4), puis enregistrement du token chiffré dans `onestock_generated_token` (`extension_id = '*'`, même environnement et site). Un échec d'enregistrement est seulement journalisé, il ne bloque pas l'appel.

## 6. Expiration

Si un appel OneStock répond **401**, générer un nouveau token (`force = true` : ignorer cache mémoire et token en base) et **rejouer l'appel une seule fois**. Le résultat du second essai est renvoyé tel quel.

## 7. Saisie des identifiants

Endpoint serveur (ex. `POST /api/credentials`, protégé comme les autres endpoints du script) avec trois actions :
- `get` → `{ configured, user_id, level: "site" | "common" | null, updated_at, token_generated_at }` (jamais le mot de passe ni le token) ;
- `set { user, password }` → vérifier que `SETTINGS_ENCRYPTION_KEY` est définie (sinon `encryption_key_missing`), **tester le login** sur le site ; si et seulement si il réussit, enregistrer `onestock_user`, `onestock_password` chiffré et `onestock_generated_token` chiffré, puis vider les caches (configuration + tokens). Pour le niveau commun (`site_id` vide), demander un site de test pour le login ;
- `clear` → vider `onestock_user`, `onestock_password` et `onestock_generated_token` du site, puis vider les caches.

Côté interface : formulaire identifiant / mot de passe (bouton afficher/masquer, champ mot de passe jamais prérempli). Quand le serveur renvoie `code: "credentials_missing"`, ouvrir automatiquement ce formulaire avec un message invitant à saisir les identifiants ; après enregistrement réussi, relancer le chargement.

## 8. Règles de sécurité (impératives)

- Le mot de passe et le token **ne sont jamais renvoyés au navigateur**, ni écrits en clair dans les logs, le journal des appels ou les messages d'erreur : masquer `password` et `token` (`"***"`) dans les requêtes et réponses journalisées, y compris la réponse de `/login`.
- Dans un diagnostic, n'afficher qu'une empreinte du token : longueur, 4 premiers / 4 derniers caractères, SHA-256 tronqué à 12 caractères.
- Dans tout affichage des lignes `settings`, masquer `onestock_password`, `onestock_generated_token` (et l'ancien `onestock_token`).

## 9. Vérifications attendues

1. Site sans identifiant → `credentials_missing`, aucun appel OneStock, formulaire ouvert automatiquement.
2. Mauvais mot de passe → `login_failed`, rien n'est enregistré.
3. Bon mot de passe → identifiants enregistrés (mot de passe `enc:v1:…`), `onestock_generated_token` créé, appels OK.
4. Redémarrage du serveur → le token en base est réutilisé (pas de nouveau login).
5. Token expiré (401) → un seul nouveau login, appel rejoué, nouveau token enregistré.
6. `onestock_generated_token` altéré → nouveau login automatique.
7. Identifiants isolés par environnement et par site ; repli sur le niveau commun.
8. Aucune trace du mot de passe ni du token dans les logs et réponses HTTP.

## À adapter

- Nom de l'application / `extension_id` du script, endpoints existants et leur protection (signature, clé d'admin…).
- Emplacement de l'interface de saisie (pop-up, page d'administration…).
- Variables d'environnement : `POSTGRES_URL`, `SETTINGS_ENCRYPTION_KEY` (obligatoire), `LOGIN_TOKEN_TTL_SECONDS` (optionnelle). Supprimer `SETTINGS_API_URL` / `SETTINGS_API_KEY` si elles ne servent plus.
