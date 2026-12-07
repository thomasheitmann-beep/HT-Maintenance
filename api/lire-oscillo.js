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
const nombre = (x) => { const n = typeof x === "number" ? x : parseFloat(String(x ?? "").replace(",", ".")); return Number.isFinite(n) ? n : null; };

function consigne({ sens, table }) {
  const lignes = (Array.isArray(table) ? table : []).slice(0, 16)
    .map((t) => `- ${String(t.v).replace(".", ",")} V : L1 ${etat(t.l && t.l[0])}, L2 ${etat(t.l && t.l[1])}, L3 ${etat(t.l && t.l[2])}`).join("\n");
  const ouverture = sens !== "fermeture";
  return `Tu es technicien de maintenance HTA. L'image est une capture d'oscilloscope (ou une photo de son écran) prise pendant la mesure du temps ${ouverture ? "d'OUVERTURE" : "de FERMETURE"} d'un disjoncteur HTA.

La voie qui suit les contacts est reliée à une boîte de mesure : sa tension de sortie code l'état des trois pôles selon ce tableau :
${lignes}

Une seconde voie peut être présente sur la bobine de commande : elle marque l'instant de l'ordre (apparition de la tension d'une bobine d'émission ou de fermeture, ou disparition de la tension d'une bobine à manque).

Travail demandé, dans cet ordre :
1. Calibres : lis le temps/division et le calibre en tension de chaque voie. Repère le point de déclenchement (petit repère en haut de l'écran) : c'est le zéro de temps de l'écran.
2. Curseurs : si des curseurs de temps sont affichés, lis leur valeur et l'écart Δt entre eux (souvent noté Δ, dt ou 1/Δt). Sur une capture de fermeture, le technicien place en général le Δ entre le premier contact et la fermeture définitive. Ne le prends pas pour argent comptant : vérifie qu'il correspond aux fronts de la trace.
3. Paliers : suis la voie des contacts de gauche à droite et relève CHAQUE palier, y compris les paliers très courts dus aux rebonds (un pôle qui se ferme, se rouvre puis se referme). Pour chaque palier, donne l'instant de son début en ms par rapport au zéro de l'écran (compte les divisions et sous-divisions, multiplie par le calibre) et sa tension en V. Le premier élément est le niveau de départ.
4. ${ouverture ? "Ouverture : la tension descend par paliers jusqu'au niveau « tous ouverts »." : "Fermeture : la tension monte par paliers jusqu'au niveau « tous fermés », souvent avec des rebonds. Chaque pôle compte à son PREMIER contact ; la fermeture définitive est le début du dernier palier « tous fermés » après lequel la trace ne redescend plus."}
5. Si la voie de la bobine est présente et lisible, donne l'instant de l'ordre (en ms, même zéro). Sinon null. À un calibre de temps lent (plusieurs ms par division), les paliers entre pôles ne sont pas lisibles : relève alors seulement l'ordre et le premier changement des contacts.

Règles : n'invente rien ; ne donne un instant que si tu le vois ; nombres décimaux avec un point ; mets dans "incertains" les clés douteuses ("t0", "l1", "l2", "l3", "definitif").
Réponds UNIQUEMENT avec un objet JSON valide, sans texte autour :
{"calibre": "ex. 500 µs/div", "curseurs": {"t1": nombre ou null, "t2": nombre ou null, "delta": nombre ou null} ou null, "ordre": nombre ou null, "paliers": [{"t": 0.0, "v": 0.0}], "premier": "L1|L2|L3|null", "ecarts": {"l1": 0, "l2": 0, "l3": 0} ou null, "definitif": nombre ou null (ms après le premier pôle), "t0": nombre ou null (ms entre l'ordre et le premier pôle), "sequence": "ex. 0 → 4 → 0 → 4 → 12,8 V", "incertains": [], "commentaire": "remarque utile (rebonds, curseurs, lecture difficile…), sinon chaîne vide"}`;
}

// Recalcule les instants à partir des paliers relevés : chaque tension est rattachée à la ligne la plus proche du tableau.
function analyserPaliers(paliers, table, fermeture) {
  const pts = (Array.isArray(paliers) ? paliers : []).map((p) => ({ t: nombre(p && p.t), v: nombre(p && p.v) }))
    .filter((p) => p.t !== null && p.v !== null).sort((a, b) => a.t - b.t);
  const lignes = (Array.isArray(table) ? table : []).map((l) => ({ v: nombre(l.v), l: Array.isArray(l.l) ? l.l.map((x) => (x ? 1 : 0)) : null }))
    .filter((l) => l.v !== null && l.l && l.l.length === 3);
  if (pts.length < 2 || lignes.length < 2) return null;
  const etats = pts.map((p) => { let m = lignes[0]; for (const l of lignes) if (Math.abs(l.v - p.v) < Math.abs(m.v - p.v)) m = l; return { t: p.t, e: m.l }; });
  const cible = fermeture ? 1 : 0;
  const depart = etats[0].e;
  if (depart.some((x) => x === cible)) return null; // le relevé doit partir de l'état opposé (tous ouverts / tous fermés)
  const instants = [0, 1, 2].map((k) => { const x = etats.find((s) => s.e[k] === cible); return x ? x.t : null; });
  if (instants.some((x) => x === null)) return null;
  const t1 = Math.min(...instants);
  const r3 = (x) => Math.round(x * 1000) / 1000;
  let definitif = null;
  for (let i = etats.length - 1; i >= 0 && etats[i].e.every((x) => x === cible); i--) definitif = etats[i].t;
  if (definitif === null) return null;
  const premier = ["L1", "L2", "L3"][instants.indexOf(t1)];
  return { t1, premier, ecarts: { l1: r3(instants[0] - t1), l2: r3(instants[1] - t1), l3: r3(instants[2] - t1) }, definitif: r3(definitif - t1) };
}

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
        max_tokens: 4000,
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
    let ec = out.ecarts && typeof out.ecarts === "object" ? { l1: nombre(out.ecarts.l1), l2: nombre(out.ecarts.l2), l3: nombre(out.ecarts.l3) } : null;
    let premier = /^L[123]$/.test(String(out.premier || "")) ? out.premier : null;
    let definitif = nombre(out.definitif), t0 = nombre(out.t0);
    const notes = [String(out.commentaire || "")].filter(Boolean);
    const fermeture = sens === "fermeture";
    const calc = analyserPaliers(out.paliers, table, fermeture);
    if (calc) {
      // Les instants recalculés depuis les paliers priment sur l'arithmétique du modèle.
      ec = calc.ecarts; premier = calc.premier;
      if (fermeture) definitif = calc.definitif;
      const ordre = nombre(out.ordre);
      if (ordre !== null && calc.t1 >= ordre) t0 = Math.round((calc.t1 - ordre) * 1000) / 1000;
    }
    const delta = out.curseurs && typeof out.curseurs === "object" ? nombre(out.curseurs.delta) : null;
    if (fermeture && delta !== null && delta > 0) {
      const ms = delta;
      if (definitif === null) { definitif = ms; notes.push(`Fermeture définitive prise sur le Δ curseurs (${String(ms).replace(".", ",")} ms).`); }
      else if (Math.abs(definitif - ms) > Math.max(0.1, 0.15 * ms)) notes.push(`Δ curseurs ${String(ms).replace(".", ",")} ms ≠ fermeture définitive relevée ${String(definitif).replace(".", ",")} ms : à vérifier.`);
    }
    res.status(200).json({
      premier,
      ecarts: ec && (ec.l1 !== null || ec.l2 !== null || ec.l3 !== null) ? ec : null,
      definitif,
      t0,
      calibre: String(out.calibre || ""),
      sequence: String(out.sequence || ""),
      incertains: (Array.isArray(out.incertains) ? out.incertains : []).filter((k) => ["t0", "l1", "l2", "l3", "definitif"].includes(k)),
      commentaire: notes.join(" "),
      paliers: Array.isArray(out.paliers) ? out.paliers.slice(0, 60) : [],
    });
  } catch (e) {
    res.status(500).json({ erreur: "Lecture impossible pour le moment, réessayez." });
  }
}
