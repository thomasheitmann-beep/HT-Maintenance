// Fonction serveur Vercel : lecture d'une capture d'oscilloscope (temps de manœuvre d'un disjoncteur) par l'IA Claude.
// Même sécurité que /api/lire-plaque : clé côté serveur (ANTHROPIC_API_KEY), utilisateurs autorisés uniquement.
import crypto from "node:crypto";

const PROJET_FIREBASE = "ht-maintenance";
const EMAILS_AUTORISES = (process.env.ALLOWED_EMAILS || "thomas.heitmann@orange.fr,mel_0701@hotmail.fr,dimitri.rougeboux@erd-btp.fr")
  .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
const MODELE = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";

let certificats = null, certificatsExpirent = 0;
async function certificatsGoogle() {
  if (certificats && Date.now() < certificatsExpirent) return certificats;
  const r = await fetch("https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com");
  if (!r.ok) throw new Error("certificats Google indisponibles");
  certificats = await r.json();
  const m = /max-age=(\d+)/.exec(r.headers.get("cache-control") || "");
  certificatsExpirent = Date.now() + (m ? Number(m[1]) * 1000 : 3600000);
  return certificats;
}
const b64url = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
async function verifierJeton(jeton) {
  const [h, p, sig] = String(jeton || "").split(".");
  if (!h || !p || !sig) throw new Error("jeton absent");
  const entete = JSON.parse(b64url(h).toString("utf8"));
  const charge = JSON.parse(b64url(p).toString("utf8"));
  if (entete.alg !== "RS256") throw new Error("algorithme invalide");
  const cert = (await certificatsGoogle())[entete.kid];
  if (!cert) throw new Error("certificat inconnu");
  const ok = crypto.createVerify("RSA-SHA256").update(`${h}.${p}`).verify(crypto.createPublicKey(cert), b64url(sig));
  if (!ok) throw new Error("signature invalide");
  const maintenant = Math.floor(Date.now() / 1000);
  if (charge.aud !== PROJET_FIREBASE || charge.iss !== `https://securetoken.google.com/${PROJET_FIREBASE}`) throw new Error("projet invalide");
  if (!(charge.exp > maintenant) || !(charge.iat <= maintenant + 300)) throw new Error("jeton expiré");
  return charge;
}

const etat = (x) => (x ? "fermé" : "ouvert");
function consigne({ sens, table }) {
  const lignes = (Array.isArray(table) ? table : []).slice(0, 16)
    .map((t) => `- ${String(t.v).replace(".", ",")} V : L1 ${etat(t.l && t.l[0])}, L2 ${etat(t.l && t.l[1])}, L3 ${etat(t.l && t.l[2])}`).join("\n");
  const ouverture = sens !== "fermeture";
  return `Tu es technicien de maintenance HTA. L'image est une capture d'oscilloscope (ou une photo de son écran) prise pendant la mesure du temps ${ouverture ? "d'OUVERTURE" : "de FERMETURE"} d'un disjoncteur HTA.

La voie qui suit les contacts est reliée à une boîte de mesure : sa tension de sortie code l'état des trois pôles selon ce tableau :
${lignes}

Une seconde voie peut être présente sur la bobine de commande : elle marque l'instant de l'ordre (apparition de la tension d'une bobine d'émission ou de fermeture, ou disparition de la tension d'une bobine à manque).

Travail demandé :
1. Lis le calibre de temps (temps/division), le calibre en tension de chaque voie et, s'ils sont affichés, l'écart entre curseurs.
2. Sur la voie des contacts, repère chaque palier de tension, associe-le à la ligne du tableau la plus proche (en t'aidant des niveaux extrêmes du tableau pour étalonner l'échelle) et déduis l'instant où chaque pôle change d'état.
3. ${ouverture ? "Ouverture : la tension descend par paliers." : "Fermeture : la tension monte par paliers ; s'il y a des rebonds (un pôle se rouvre puis se referme), retiens pour chaque pôle son PREMIER contact, et donne séparément l'instant où les trois pôles sont définitivement fermés."}
4. Écarts : temps de chaque pôle moins celui du premier pôle (0 pour le premier), en millisecondes.
5. Si la voie de la bobine est présente et lisible : t0 = délai entre l'ordre et le premier changement sur la voie des contacts, en millisecondes. Sinon t0 = null. À un calibre de temps lent (plusieurs ms par division), les écarts entre pôles ne sont pas lisibles : renvoie alors seulement t0 et ecarts = null.

Règles : n'invente rien ; un pôle dont l'instant n'est pas lisible reçoit null ; nombres décimaux avec un point ; mets dans "incertains" les clés douteuses ("t0", "l1", "l2", "l3", "definitif").
Réponds UNIQUEMENT avec un objet JSON valide, sans texte autour :
{"premier": "L1|L2|L3|null", "ecarts": {"l1": 0, "l2": 0, "l3": 0} ou null, "definitif": nombre ou null, "t0": nombre ou null, "calibre": "ex. 500 µs/div", "sequence": "ex. 12,8 → 11 → 4 → 0 V", "incertains": [], "commentaire": "remarque utile (rebonds, lecture difficile…), sinon chaîne vide"}`;
}

const nombre = (x) => { const n = typeof x === "number" ? x : parseFloat(String(x ?? "").replace(",", ".")); return Number.isFinite(n) ? n : null; };

export default async function handler(req, res) {
  if (req.method !== "POST") { res.status(405).json({ erreur: "Méthode non autorisée" }); return; }
  try {
    const jeton = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const charge = await verifierJeton(jeton);
    const email = String(charge.email || "").toLowerCase();
    if (!EMAILS_AUTORISES.includes(email)) { res.status(403).json({ erreur: "Compte non autorisé à utiliser la lecture de capture." }); return; }
  } catch (e) {
    res.status(401).json({ erreur: "Session invalide ou expirée : reconnectez-vous à l'application." });
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) { res.status(500).json({ erreur: "Clé ANTHROPIC_API_KEY absente des réglages Vercel." }); return; }
  const { image, mediaType = "image/jpeg", sens = "ouverture", table = [] } = req.body || {};
  if (!image || typeof image !== "string" || image.length > 6000000) { res.status(400).json({ erreur: "Capture absente ou trop volumineuse." }); return; }
  if (!Array.isArray(table) || table.length < 2) { res.status(400).json({ erreur: "Tableau de la boîte de mesure manquant." }); return; }
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: MODELE,
        max_tokens: 1500,
        messages: [{ role: "user", content: [
          { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
          { type: "text", text: consigne({ sens, table }) },
        ] }],
      }),
    });
    const j = await r.json();
    if (!r.ok) { res.status(502).json({ erreur: `Service de lecture indisponible (${(j && j.error && j.error.message) || r.status}).` }); return; }
    const texte = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    const debut = texte.indexOf("{"), fin = texte.lastIndexOf("}");
    if (debut < 0 || fin < debut) { res.status(502).json({ erreur: "Réponse illisible, réessayez avec une capture plus nette." }); return; }
    const out = JSON.parse(texte.slice(debut, fin + 1));
    const ec = out.ecarts && typeof out.ecarts === "object" ? { l1: nombre(out.ecarts.l1), l2: nombre(out.ecarts.l2), l3: nombre(out.ecarts.l3) } : null;
    res.status(200).json({
      premier: /^L[123]$/.test(String(out.premier || "")) ? out.premier : null,
      ecarts: ec && (ec.l1 !== null || ec.l2 !== null || ec.l3 !== null) ? ec : null,
      definitif: nombre(out.definitif),
      t0: nombre(out.t0),
      calibre: String(out.calibre || ""),
      sequence: String(out.sequence || ""),
      incertains: (Array.isArray(out.incertains) ? out.incertains : []).filter((k) => ["t0", "l1", "l2", "l3", "definitif"].includes(k)),
      commentaire: String(out.commentaire || ""),
    });
  } catch (e) {
    res.status(500).json({ erreur: "Lecture impossible pour le moment, réessayez." });
  }
}
