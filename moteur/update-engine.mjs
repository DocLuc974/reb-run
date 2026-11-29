// REB RUN — Moteur d'actualisation (V1 + OMS, ECDC, Africa CDC, ESCMID, Mpox
//            + API structurées : Odissé/SpF (arboviroses Réunion), ReliefWeb (alertes))
// Cinq sources désormais automatisées pour Ebola Bundibugyo :
//   1. CDC — Situation Summary (page unique, toujours "à jour")
//   2. OMS — Disease Outbreak News (bulletins numérotés ; la liste OMS n'est pas
//      lisible directement — son contenu est chargé en JavaScript après coup —
//      on sonde donc les numéros de bulletin (DONxxx) à la suite du dernier connu,
//      et on ne retient que ceux qui mentionnent "Bundibugyo").
//   3. ECDC — page de suivi dédiée à ce foyer (mise à jour ~2×/semaine), notre
//      source de référence actuelle pour les chiffres déjà publiés.
//   4. Africa CDC — page de référence ; phrasé moins homogène d'un rapport à
//      l'autre. Garde-fou explicite : si la phrase mélange cas confirmés et décès
//      "suspected"/"probable", l'extraction est REJETÉE plutôt que publiée — on
//      préfère "pas de mise à jour" à "mise à jour avec la mauvaise statistique".
//   5. ESCMID Epi Alert — bulletin scientifique (ESCMID + Centre de médecine
//      tropicale d'Amsterdam), phrasé structuré et fiable.
//
// Important : ce script tourne CÔTÉ SERVEUR (Node, via la tâche planifiée GitHub
// Actions). Le blocage CORS rencontré dans le prototype navigateur (ECDC, Africa
// CDC, Santé publique France) ne s'applique PAS ici — un serveur peut interroger
// n'importe quelle de ces pages sans restriction.
//
// Santé publique France n'est PAS automatisée : leur page Ebola est une page de
// doctrine/conduite à tenir, pas un compteur de cas chiffré (ils renvoient aux
// ministères RDC/Ouganda pour les chiffres) — on la garde en source contextuelle,
// vérifiée manuellement, conformément à la règle du cadrage ("automatique sur le
// structuré, manuel pour le reste").
//
// Logique commune : extraire un motif numérique daté, comparer à la valeur déjà
// publiée, et appliquer la règle retenue au cadrage : "le bilan le plus récent gagne".

// Peste (ajout 29/11/2026) : pas de bulletin chiffré régulier du ministère malgache ni de
// l'Institut Pasteur de Madagascar. Deux sources automatiques :
//   – OMS : tout DON dont le titre parle de peste (API + pages DON sondées), cas CONFIRMÉS seulement ;
//   – UKHSA « Outbreaks under monitoring » (hebdomadaire, un tableau par événement) : bilan
//     cumulé « Between X and Y, N confirmed cases, including M deaths ». Source de second rang
//     (l'UKHSA relaie souvent la presse) : signalé comme tel dans le libellé de la source.
// Le niveau d'alerte de la peste reste MANUEL (sauf évaluation de risque OMS récente) : une
// saison endémique produit chaque semaine des cas et des décès, la règle temporelle la
// passerait en « Urgence » sans distinguer bubonique dispersée et grappe pulmonaire.

import { readFile, writeFile } from 'node:fs/promises';
import { inflateSync, inflateRawSync, gunzipSync } from 'node:zlib';
import { fetchArboviroses } from './odisse.js';
import { fetchEpidemics } from './reliefweb.js';

const DATA_PATH = new URL('../donnees.json', import.meta.url);
const TIMEOUT_MS = 15000;
const WHO_DON_PROBE_AHEAD = 20; // nombre de bulletins à sonder après le dernier connu

// Décode les entités HTML AVANT toute extraction par motif.
// ⚠️ Bug historique (chiffres figés au 12/08/2026) : l'ECDC — comme beaucoup de sites
// institutionnels — écrit les séparateurs de milliers en espace insécable encodée
// ("6&nbsp;342 confirmed cases"). Sans décodage, le texte contient littéralement
// "6&nbsp;342" et AUCUN motif numérique ne peut correspondre : la source remontait
// "motif non trouvé" chaque jour alors que la page était parfaitement à jour.
function decodeEntities(s) {
  const NAMED = { nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'",
    thinsp: '\u2009', ensp: '\u2002', emsp: '\u2003', ndash: '\u2013', mdash: '\u2014',
    rsquo: '\u2019', lsquo: '\u2018', ldquo: '\u201c', rdquo: '\u201d', hellip: '\u2026', deg: '\u00b0' };
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&([a-z][a-z0-9]*);/gi, (m0, n) => NAMED[n.toLowerCase()] ?? m0);
}

function stripTags(html) {
  return decodeEntities(html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    // Espaces insécables/fines ramenées à l'espace normal : les motifs peuvent alors
    // utiliser \s sans se soucier de la variante typographique employée par la source.
    .replace(/[\u00a0\u2007\u2009\u202f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseFrDate(d) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(d || '');
  if (!m) return null;
  return new Date(+m[3], +m[2] - 1, +m[1]);
}

function parseEnDate(d) {
  // "17 June 2026" -> Date
  const t = Date.parse(d);
  return isNaN(t) ? null : new Date(t);
}

async function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    // Un User-Agent de navigateur réel : certains sites (dont le CSV CDC) renvoient 403
    // aux requêtes sans en-tête "navigateur" identifiable.
    return await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' } });
  } finally {
    clearTimeout(t);
  }
}

function nowStampFR() {
  const d = new Date();
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${dd}/${mm} · ${hh}:${mi}`;
}

function ddmmFromDate(d) {
  return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}`;
}

function pushSeriesPoint(data, pathogenId, dateLabel, totalCas, totalDec) {
  data.epiSeries = data.epiSeries || {};
  data.epiSeries[pathogenId] = data.epiSeries[pathogenId] || [];
  const series = data.epiSeries[pathogenId];
  const existing = series.find(p => p.date === dateLabel);
  if (existing) {
    existing.cas = totalCas;
    existing.dec = totalDec;
  } else {
    series.push({ date: dateLabel, cas: totalCas, dec: totalDec });
  }
  // Garde un historique raisonnable (30 derniers points)
  if (series.length > 30) data.epiSeries[pathogenId] = series.slice(series.length - 30);
}

function applyIfNewer(data, key, candidateDate, candidateCas, candidateDec, sourceLabel, opts = {}) {
  const current = data.cases[key] || {};
  const currentDate = parseFrDate(current.date);
  const isNewer = !currentDate || (candidateDate && candidateDate > currentDate);
  if (isNewer) {
    // Une valeur précédente approximative (« ≈ 9 000 », « > 9 millions ») est une estimation
    // éditoriale (souvent cas suspects), pas un compteur : le garde-fou de ratio ne s'y applique pas.
    const prevApprox = /[≈~<>]|env|cent|mill/i.test(String(current.cas || ''));
    // Garde-fou anti-valeur aberrante : un cumul de cas ne peut normalement pas RETOMBER
    // (compteur cumulatif) ni être divisé/multiplié par un facteur énorme — signe probable
    // d'un motif mal calé (ex. il a attrapé un sous-total au lieu du total). On rejette et
    // on remonte l'anomalie plutôt que de publier une valeur suspecte.
    const prevCas = +String(current.cas || '').replace(/[^\d]/g, '') || 0;
    const newCas = +String(candidateCas || '').replace(/[^\d]/g, '') || 0;
    if (prevCas > 0 && newCas > 0 && !prevApprox) {
      const ratio = newCas / prevCas;
      if (ratio < 0.5 || ratio > 20) {
        data._anomalies = data._anomalies || [];
        data._anomalies.push(`${sourceLabel} : valeur rejetée (${newCas} vs ${prevCas} précédemment, écart × ${ratio.toFixed(2)}) — motif probablement mal calé, vérification manuelle recommandée.`);
        return false;
      }
    }
    const dd = String(candidateDate.getDate()).padStart(2, '0');
    const mm = String(candidateDate.getMonth() + 1).padStart(2, '0');
    data.cases[key] = {
      cas: candidateCas,
      dec: candidateDec ?? current.dec ?? null,
      date: `${dd}/${mm}/${candidateDate.getFullYear()}`,
      source: sourceLabel,
      // Relevé précédent du même pays : sert à calculer la tendance PAR PAYS (fiche carte).
      ...(current.cas != null && current.date ? { prevCas: current.cas, prevDec: current.dec ?? null, prevDate: current.date } : {}),
    };
    // Alimente automatiquement la série temporelle (courbe) du pathogène concerné,
    // en additionnant les autres zones connues (ex. Ouganda, statique pour l'instant).
    const [pathogenId, zone] = key.split('|');
    // opts.noSeries : relevé ponctuel d'un pays parmi d'autres (ex. FHCC Iran via la COREB) —
    // l'injecter dans la courbe du pathogène mélangerait des pays différents d'un point à l'autre.
    // La courbe Ebola est celle de la RDC : un relevé Kenya/Nigéria n'y entre jamais.
    if (opts.noSeries || (pathogenId === 'ebola_bdb' && zone !== 'Dem. Rep. Congo')) { /* pas de point de courbe */ }
    else if (pathogenId === 'ebola_bdb') {
      const ugandaCas = +(data.cases['ebola_bdb|Uganda']?.cas) || 19;
      const ugandaDec = +(data.cases['ebola_bdb|Uganda']?.dec) || 2;
      const casNum = +String(candidateCas).replace(/[^\d]/g, '') || 0;
      const decNum = +String(data.cases[key].dec).replace(/[^\d]/g, '') || 0;
      const totalCas = zone === 'Uganda' ? casNum + (+(data.cases['ebola_bdb|Dem. Rep. Congo']?.cas) || 0) : casNum + ugandaCas;
      const totalDec = zone === 'Uganda' ? decNum + (+(data.cases['ebola_bdb|Dem. Rep. Congo']?.dec) || 0) : decNum + ugandaDec;
      pushSeriesPoint(data, 'ebola_bdb', ddmmFromDate(candidateDate), totalCas, totalDec);
    } else {
      // Autres pathogènes auto-suivis (une seule zone de référence) : on alimente
      // directement la série temporelle du pathogène avec les chiffres de cette zone.
      const casNum = +String(candidateCas).replace(/[^\d]/g, '') || 0;
      const decNum = +String(data.cases[key].dec).replace(/[^\d]/g, '') || 0;
      pushSeriesPoint(data, pathogenId, ddmmFromDate(candidateDate), casNum, decNum);
    }
  }
  return isNewer;
}

// ── Source 1 : CDC ────────────────────────────────────────────────────────────
// Le tableau de chiffres de la page CDC est injecté par JavaScript (absent du HTML brut) —
// on lit directement le CSV qui alimente son graphique comparatif, une vraie source
// structurée et stable. Il ne contient QUE les cas cumulés RDC 2026 (pas de décès) ;
// "date_updated" est la date de génération du fichier, utilisée comme date du relevé.
const CDC_CSV_URL = 'https://www.cdc.gov/wcms/vizdata/EBOLA/ebola_100_days.csv';

async function checkCDC(data) {
  // DÉSACTIVÉ (02/10/2026) : le CSV renvoie HTTP 403 de façon continue aux serveurs GitHub.
  // L'ECDC et l'OMS couvrent les mêmes chiffres ; la page CDC reste listée en lien direct.
  return { source: 'CDC', auto: true, status: 'disabled', what: `CDC désactivé — le fichier CSV refuse les requêtes automatiques (HTTP 403) ; chiffres Ebola couverts par l'ECDC et l'OMS. Page conservée en consultation manuelle.` };
}

async function _unused_checkCDC(data) {
  try {
    const r = await fetchWithTimeout(CDC_CSV_URL, TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const csv = await r.text();
    const lines = csv.trim().split('\n').map(l => l.split(','));
    const header = lines[0].map(h => h.trim());
    const casIdx = header.indexOf('DRC (2026)');
    const dateIdx = header.indexOf('date_updated');
    if (casIdx === -1 || dateIdx === -1) {
      return { source: 'CDC', auto: true, status: 'failed', what: `CDC : colonnes attendues introuvables dans le CSV (format modifié) — vérification manuelle recommandée.` };
    }
    let lastCas = null, lastDate = null;
    for (let i = 1; i < lines.length; i++) {
      const row = lines[i];
      const v = (row[casIdx] || '').trim();
      if (v !== '') { lastCas = v; lastDate = (row[dateIdx] || '').trim(); }
    }
    if (lastCas == null || !lastDate) {
      return { source: 'CDC', auto: true, status: 'failed', what: `CDC : aucune valeur exploitable dans le CSV (colonne DRC 2026 vide) — vérification manuelle recommandée.` };
    }
    const d = parseEnDate(lastDate); // format ISO "YYYY-MM-DD", géré par parseEnDate
    const applied = d ? applyIfNewer(data, 'ebola_bdb|Dem. Rep. Congo', d, lastCas, null, `CDC — ebola_100_days.csv (auto) — ${lastDate}`) : false;
    return { source: 'CDC', auto: true, status: applied ? 'updated' : 'checked', what: applied
      ? `Ebola Bundibugyo / RDC mis à jour via le CSV CDC : ${lastCas} cas cumulés (${lastDate}).`
      : `CDC (CSV) vérifié pour Ebola Bundibugyo — valeur déjà publiée toujours la plus récente.` };
  } catch (err) {
    return { source: 'CDC', auto: true, status: 'failed', what: `Échec de connexion au CSV CDC (${err.message || err}).` };
  }
}

// ── Source 2 : OMS — API JSON officielle (remplace le sondage de pages HTML numérotées :
// plus robuste, une seule requête au lieu de ~20, et la date de publication vient du champ
// structuré PublicationDate au lieu d'être extraite du texte). On liste les items "outbreaks"
// les plus récents et on retient celui sur Ebola Bundibugyo RDC ; les chiffres eux-mêmes
// restent dans le champ texte libre "Summary" (l'API n'a pas de colonne cas/décès dédiée),
// donc encore extraits par motif — mais on gagne en fiabilité de DÉTECTION du bulletin.
async function checkWHO(data) {
  const apiUrl = 'https://www.who.int/api/news/outbreaks?%24orderby=PublicationDate%20desc&%24top=20&%24format=json';
  try {
    const r = await fetchWithTimeout(apiUrl, TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const payload = await r.json();
    // L'API OData renvoie {"@odata.context":..., "value":[...]}, pas un tableau nu.
    const items = Array.isArray(payload) ? payload : (Array.isArray(payload && payload.value) ? payload.value : null);
    if (!items) throw new Error('réponse API inattendue (pas de champ "value" exploitable)');

    const hit = items.find(it => /ebola/i.test(it.Title || '') && /(bundibugyo|congo|drc|uganda)/i.test(`${it.Title} ${it.Summary}`));
    // L'API outbreaks a du retard sur le site (le DON622 du 23/10 n'y figurait pas le 26/10) :
    // on sonde aussi les pages DON numérotées après le dernier numéro connu.
    const probe = await probeWhoDon(data);
    if (probe) return probe;
    if (!hit) {
      return { source: 'OMS', auto: true, status: 'checked', what: `Aucun bulletin OMS récent sur Ebola Bundibugyo (API et pages DON sondées après le DON${data.meta.who_last_don}).` };
    }
    const summary = `${hit.Title || ''}. ${hit.Summary || ''}. ${hit.Highlight || ''}`;
    const m = summary.match(/([\d,]{2,8})\s+confirmed cases[^.]{0,80}?(?:including\s+)?([\d,]{2,8})?\s*(?:related\s+)?deaths?/i);
    const pubDate = hit.PublicationDate ? new Date(hit.PublicationDate) : null;
    if (!m || !pubDate) {
      return { source: 'OMS', auto: true, status: 'failed', what: `Bulletin OMS Ebola détecté via l'API ("${hit.Title}") mais chiffres non extraits du résumé — vérification manuelle recommandée.` };
    }
    const cas = m[1].replace(/[^\d]/g, '');
    const dec = m[2] ? m[2].replace(/[^\d]/g, '') : null;
    const dateFR = pubDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    const applied = applyIfNewer(data, 'ebola_bdb|Dem. Rep. Congo', pubDate, cas, dec, `OMS API outbreaks (auto) — ${dateFR}`);
    return { source: 'OMS', auto: true, status: applied ? 'updated' : 'checked', what: applied
      ? `Ebola Bundibugyo / RDC mis à jour via l'API OMS : ${cas} cas${dec ? `, ${dec} décès` : ''} (${dateFR}).`
      : `OMS (API) vérifié — valeur déjà publiée toujours la plus récente.` };
  } catch (err) {
    return { source: 'OMS', auto: true, status: 'failed', what: `API OMS inaccessible (${err.message || err}).` };
  }
}

// Sondage des pages DON (2026-DON616, 617…) : lecture du texte complet, chiffres RDC + autres
// pays + niveau de risque. Avance meta.who_last_don au dernier numéro existant.
async function probeWhoDon(data) {
  const start = (data.meta && +data.meta.who_last_don) || 600;
  const year = new Date().getFullYear();
  let lastFound = start, ebola = null, misses = 0;
  const plagueDons = [];
  for (let n = start + 1; n <= start + WHO_DON_PROBE_AHEAD && misses < 4; n++) {
    let html = null;
    try { const r = await fetchWithTimeout(`https://www.who.int/emergencies/disease-outbreak-news/item/${year}-DON${n}`, TIMEOUT_MS); if (r.ok) html = await r.text(); } catch {}
    if (!html) { misses++; continue; }
    misses = 0; lastFound = n;
    const title = stripTags((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [, ''])[1]) || stripTags((html.match(/<title>([\s\S]*?)<\/title>/i) || [, ''])[1]);
    if (/ebola/i.test(title)) ebola = { n, title, text: stripTags(html) };
    if (/plague|\bpeste\b/i.test(title)) plagueDons.push({ id: `DON${n}`, title, text: stripTags(html), pub: null });
  }
  data.meta.who_last_don = lastFound;
  // Bulletins peste repérés pendant le sondage : lus ensuite par checkWHOPlague (le numéro de
  // DON avance ici, un sondage ultérieur ne les reverrait pas). Clé temporaire, retirée avant écriture.
  data._whoPlagueDons = plagueDons;
  if (!ebola) return null;
  const t = ebola.text;
  const pdm = t.match(/(\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4})/);
  const pub = pdm ? parseEnDate(pdm[1]) : new Date();
  const done = [];
  const m = t.match(/As of\s+(\d{1,2}\s+[A-Za-z]+\s+\d{4}),?\s+a\s+total\s+of\s+([\d,\s]{3,12})\s+confirmed\s+cases,?\s+including\s+([\d,\s]{2,10})\s+deaths/i);
  if (m) {
    const d = parseEnDate(m[1]);
    if (d && applyIfNewer(data, 'ebola_bdb|Dem. Rep. Congo', d, m[2].replace(/\D/g, ''), m[3].replace(/\D/g, ''), `OMS DON${ebola.n} (auto) — ${m[1]}`)) done.push(`RDC ${m[2].trim()}/${m[3].trim()}`);
  }
  done.push(...applyCountryFigures(data, 'ebola_bdb', t, pub, `OMS DON${ebola.n} (auto)`));
  // Niveau de risque du DON, pour chaque pays du titre.
  // Deux formulations : « … high at the national level » (classique) ou, pour Ebola 2026, par groupe
  // de pays : « risk in the DRC was assessed as very high, the risk for countries sharing land
  // borders with the DRC … as high, and the risks for the rest of the African region and at the
  // global level … as low ». On attribue à chaque pays le niveau de SON groupe.
  const LV = '(very high|high|moderate|low)';
  const pick = (re) => { const x = t.match(re); return x ? x[1].toLowerCase() : null; };
  const rNat = pick(new RegExp(`${LV}\\s+at\\s+the\\s+national(?:\\s*(?:,|and)\\s+(?:regional|global))*\\s+levels?`, 'i'));
  const rDrc = pick(new RegExp(`risk\\s+in\\s+the\\s+Democratic Republic of the Congo\\s+(?:was|is|remains)\\s+(?:again\\s+)?(?:assessed|considered)\\s+(?:as\\s+)?${LV}`, 'i'));
  const rBorder = pick(new RegExp(`countries\\s+sharing\\s+(?:land\\s+)?borders?\\s+with\\s+the\\s+Democratic Republic of the Congo\\s+(?:was|is|remains)\\s+(?:again\\s+)?(?:assessed|considered)\\s+(?:as\\s+)?${LV}`, 'i'));
  const rAfrica = pick(new RegExp(`rest\\s+of\\s+the\\s+African\\s+region[^.]{0,80}?(?:assessed|considered)\\s+(?:as\\s+)?${LV}`, 'i'));
  const rGlobal = pick(new RegExp(`(?:at\\s+the\\s+)?global\\s+level[^.]{0,60}?(?:assessed|considered)\\s+(?:as\\s+)?${LV}`, 'i'))
    || pick(new RegExp(`${LV}\\s+at\\s+the\\s+(?:regional\\s+and\\s+)?global\\s+levels?`, 'i'));
  const DRC_BORDER = ['Uganda', 'Rwanda', 'Burundi', 'Tanzania', 'Zambia', 'Angola', 'Central African Rep.', 'S. Sudan', 'Congo'];
  const AFRICA = ['Kenya', 'Nigeria', 'Ethiopia', 'Ghana', 'Cameroon', 'Gabon', 'South Africa', 'Mozambique', 'Malawi', 'Madagascar', 'Comoros', 'Sudan', 'Somalia', 'Senegal', 'Guinea', 'Liberia', 'Sierra Leone', "Côte d'Ivoire", 'Mali', 'Niger', 'Chad', 'Benin', 'Togo', 'Zimbabwe', 'Botswana', 'Namibia', 'Egypt', 'Mauritius', 'Seychelles'];
  const pubFR = `${String(pub.getDate()).padStart(2, '0')}/${String(pub.getMonth() + 1).padStart(2, '0')}/${pub.getFullYear()}`;
  const countries = ebola.title.split(/\s+[–-]\s+/).slice(1).join(' - ').split(/,|\s+and\s+/).map(whoCountryEN).filter(Boolean);
  data.whoRisk = data.whoRisk || {};
  for (const en of countries) {
    let lab = null, scope = 'national';
    if (en === 'Dem. Rep. Congo' && rDrc) lab = rDrc;
    else if (DRC_BORDER.includes(en) && rBorder) { lab = rBorder; scope = 'pays frontaliers de la RDC'; }
    else if (AFRICA.includes(en) && rAfrica) { lab = rAfrica; scope = 'reste de la région africaine'; }
    else if (rNat) lab = rNat;
    else if (rGlobal) { lab = rGlobal; scope = 'mondial'; }
    if (lab) data.whoRisk[`ebola_bdb|${en}`] = { lvl: WHO_RISK_LVL[lab], label: WHO_RISK_FR[lab], scope, don: `DON${ebola.n}`, date: pubFR };
  }
  return { source: 'OMS', auto: true, status: done.length ? 'updated' : 'checked', what: done.length
    ? `Ebola Bundibugyo mis à jour via l'OMS DON${ebola.n} (« ${ebola.title} ») : ${done.join(', ')}.`
    : `OMS DON${ebola.n} lu (« ${ebola.title} ») — valeurs déjà publiées toujours les plus récentes.` };
}

// ── Niveaux de risque OMS publiés dans les DON ────────────────────────────────────────
// Chaque DON se termine par une évaluation du risque (« WHO assesses the risk as high at the
// national level, moderate at the regional level and low at the global level »). On relève, pour
// chaque DON récent, le niveau NATIONAL (à défaut régional) et on l'associe au pathogène et au(x)
// pays du titre. Correspondance : very high → 4, high → 3, moderate → 2, low → 1.
const WHO_RISK_LVL = { 'very high': 4, 'high': 3, 'moderate': 2, 'low': 1 };
const WHO_RISK_FR = { 'very high': 'très élevé', 'high': 'élevé', 'moderate': 'modéré', 'low': 'faible' };
const WHO_COUNTRY = {
  'democratic republic of the congo': 'Dem. Rep. Congo', 'united republic of tanzania': 'Tanzania',
  'iran (islamic republic of)': 'Iran', 'iran': 'Iran', 'türkiye': 'Turkey', 'turkey': 'Turkey',
  'syrian arab republic': 'Syria', 'russian federation': 'Russia', 'viet nam': 'Vietnam',
  'united kingdom of great britain and northern ireland': 'United Kingdom', 'south sudan': 'S. Sudan',
  "côte d'ivoire": "Côte d'Ivoire", 'bolivia (plurinational state of)': 'Bolivia', 'comoros': 'Comoros',
};
function whoCountryEN(s) { const k = s.trim().toLowerCase(); return WHO_COUNTRY[k] || s.trim(); }
async function checkWHORisk(data) {
  const apiUrl = 'https://www.who.int/api/news/outbreaks?%24orderby=PublicationDate%20desc&%24top=40&%24format=json';
  try {
    const r = await fetchWithTimeout(apiUrl, TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const payload = await r.json();
    const items = Array.isArray(payload) ? payload : (payload && payload.value) || [];
    const found = [];
    data.whoRisk = data.whoRisk || {};
    for (const it of items) {
      const title = it.Title || '';
      const pid = (ALERT_PID.find(([, re]) => re.test(title)) || [null])[0];
      if (!pid) continue;
      const pub = it.PublicationDate ? new Date(it.PublicationDate) : null;
      if (!pub) continue;
      const text = stripTags(Object.values(it).filter(v => typeof v === 'string').join(' . '));
      const lv = '(very high|high|moderate|low)';
      let scope = null, label = null;
      for (const sc of ['national', 'regional']) {
        const m = text.match(new RegExp(`${lv}\\s+at\\s+the\\s+${sc}(?:\\s*(?:,|and)\\s+(?:regional|global))*\\s+levels?`, 'i'))
          || text.match(new RegExp(`${sc}\\s+level[^.]{0,40}?(?:is|as|remains)\\s+(?:assessed\\s+as\\s+|considered\\s+)?${lv}`, 'i'));
        if (m) { scope = sc; label = m[1].toLowerCase(); break; }
      }
      if (!label) continue;
      const countriesPart = title.split(/\s+[–-]\s+/).slice(1).join(' - ');
      if (!countriesPart) continue;
      const countries = countriesPart.split(/,|\s+and\s+/).map(whoCountryEN).filter(Boolean);
      const dd = `${String(pub.getDate()).padStart(2, '0')}/${String(pub.getMonth() + 1).padStart(2, '0')}/${pub.getFullYear()}`;
      const don = it.DonId || it.UrlName || 'DON';
      for (const en of countries) {
        const key = `${pid}|${en}`;
        const prev = data.whoRisk[key];
        if (prev && parseFrDate(prev.date) >= pub) continue;
        data.whoRisk[key] = { lvl: WHO_RISK_LVL[label], label: WHO_RISK_FR[label], scope: scope === 'national' ? 'national' : 'régional', don, date: dd };
        found.push(`${pid} ${en} : ${WHO_RISK_FR[label]} (${scope})`);
      }
    }
    return { source: 'OMS (risque)', auto: true, status: found.length ? 'updated' : 'checked', what: found.length
      ? `Niveaux de risque OMS relevés dans les DON : ${found.join(' ; ')}.`
      : `Aucune nouvelle évaluation de risque OMS dans les 40 derniers DON.` };
  } catch (err) {
    return { source: 'OMS (risque)', auto: true, status: 'failed', what: `API OMS inaccessible pour les évaluations de risque (${err.message || err}).` };
  }
}

// ── Source 3 : ECDC — page de suivi dédiée, mise à jour hebdomadaire (~chaque mardi/jeudi)
// Pas bloquée par CORS ici : ce script tourne côté serveur (Node), pas dans un navigateur.
// ── Chiffres par pays dans un texte (DON OMS, page ECDC) ──────────────────────────────────
// Jusqu'ici seuls les chiffres RDC étaient extraits : un nouveau pays touché (Kenya, Nigéria
// en octobre 2026) n'apparaissait nulle part. On lit phrase par phrase ; une phrase qui cite
// UN seul pays et un nombre de cas (éventuellement de décès) donne un relevé pour ce pays.
// Nombres en chiffres ou en toutes lettres (« nine confirmed cases, including two deaths »).
const EN_NUM = { one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10, eleven:11, twelve:12,
  thirteen:13, fourteen:14, fifteen:15, sixteen:16, seventeen:17, eighteen:18, nineteen:19, twenty:20, thirty:30, forty:40, fifty:50 };
const EXTRACT_COUNTRIES = [
  [/\bKenya\b/, 'Kenya'], [/\bNigeria\b/, 'Nigeria'], [/\bUganda\b/, 'Uganda'], [/\bRwanda\b/, 'Rwanda'],
  [/\bBurundi\b/, 'Burundi'], [/\bTanzania\b/, 'Tanzania'], [/\bSouth Sudan\b/, 'S. Sudan'], [/\bZambia\b/, 'Zambia'],
  [/\bAngola\b/, 'Angola'], [/\bEthiopia\b/, 'Ethiopia'], [/\bCentral African Republic\b/, 'Central African Rep.'],
  [/(?<!Democratic\s)\bRepublic of (?:the )?Congo\b(?!\s*\(\s*(?:DRC|The)\s*\))/, 'Congo'], [/\bGhana\b/, 'Ghana'], [/\bCameroon\b/, 'Cameroon'],
  [/\bGabon\b/, 'Gabon'], [/\bSouth Africa\b/, 'South Africa'], [/\bMozambique\b/, 'Mozambique'], [/\bMalawi\b/, 'Malawi'],
  [/\bFrance\b/, 'France'], [/\bGermany\b/, 'Germany'], [/\bBelgium\b/, 'Belgium'], [/\bItaly\b/, 'Italy'],
  [/\bSpain\b/, 'Spain'], [/\bUnited Kingdom\b/, 'United Kingdom'], [/\bUnited States\b/, 'United States of America'],
];
const EN_MONTH = { january:1, february:2, march:3, april:4, may:5, june:6, july:7, august:8, september:9, october:10, november:11, december:12 };
function extractCountryFigures(text, pubDate) {
  const N = '(\\d{1,3}(?:[ ,]\\d{3})+|\\d+|' + Object.keys(EN_NUM).join('|') + ')';
  const toN = (s) => { const k = String(s).toLowerCase(); return EN_NUM[k] ?? (+k.replace(/[ ,]/g, '') || null); };
  const reCasDec = new RegExp(`${N}\\s+(?:laboratory[- ]confirmed\\s+|confirmed\\s+)?(?:BVD\\s+|Ebola\\s+)?cases?\\b[^.;]{0,70}?\\b(?:including|with|and)\\s+${N}\\s+(?:related\\s+)?deaths?`, 'i');
  const reCas = new RegExp(`(?:total of|reported)\\s+${N}\\s+(?:laboratory[- ]confirmed\\s+|confirmed\\s+)?(?:BVD\\s+|Ebola\\s+)?cases?\\b`, 'i');
  const reFirst = /confirm(?:ed|s)\s+(?:its\s+|an?\s+|the\s+)?(?:first\s+)?(?:laboratory[- ]confirmed\s+)?(?:imported\s+)?(?:Ebola\s+)?case\b|\b(?:an?|one)\s+(?:imported\s+)?(?:confirmed\s+)?(?:Ebola\s+|BVD\s+)?case\s+(?:was|has been)\s+(?:reported|confirmed)|reported\s+(?:the\s+|its\s+)?first\s+(?:laboratory[- ]confirmed\s+)?(?:imported\s+)?case\b/i;
  // Pays cités comme simple étape de voyage (« travelled from Uganda », « via Uganda ») : ignorés.
  const travelOnly = (s, re) => {
    const g = new RegExp(re.source, 'g'); let m, any = false;
    while ((m = g.exec(s))) { any = true; if (!/(?:from|via|to|through|history to|travel(?:led)? to)\s+(?:the\s+)?$/i.test(s.slice(Math.max(0, m.index - 30), m.index))) return false; }
    return any;
  };
  const out = {};
  // « ( DRC ) » quand le sigle est balisé ; caractères invisibles retirés.
  const norm = text.replace(/[\u200b-\u200d\u00ad\ufeff]/g, '').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
  const sentences = norm.replace(/\s+/g, ' ').split(/(?<=[.;])\s+(?=[A-Z])/);
  const ctx = {}; // contexte par pays : importé / transmission secondaire
  let lastEn = null; // une phrase sans pays se rapporte au dernier pays cité
  for (const s of sentences) {
    const hits = EXTRACT_COUNTRIES.filter(([re]) => re.test(s) && !travelOnly(s, re));
    const scope = hits.length ? hits.map(h => h[1]) : (lastEn ? [lastEn] : []);
    for (const en of scope) {
      ctx[en] = ctx[en] || { imported: false, local: false };
      // Évacuation sanitaire (« medically evacuated », « medevac ») = cas importé, pas un foyer (29/11/2026 :
      // le soignant britannique évacué de RDC apparaissait en « Urgence » au Royaume-Uni).
      if (/import|travel history|travell?ed (?:from|to)|returned from|evacuat|medevac|repatriat/i.test(s)) ctx[en].imported = true;
      if (/secondary|contacts? of the (?:first|index)|linked to the (?:first|index) case|additional cases|local transmission|community transmission/i.test(s) && !/no evidence of (?:wider )?community/i.test(s) && hits.length) ctx[en].local = true;
    }
    if (hits.length === 1) lastEn = hits[0][1];
    if (hits.length !== 1) continue;
    const en = hits[0][1];
    let cas = null, dec = null;
    const m1 = s.match(reCasDec), m2 = s.match(reCas);
    if (m1) { cas = toN(m1[1]); dec = toN(m1[2]); }
    else if (m2) cas = toN(m2[1]);
    else if (reFirst.test(s)) cas = 1;
    if (!cas) continue;
    const dm = s.match(/(?:As of|On|Since)\s+(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)(?:\s+(\d{4}))?/i);
    let d = pubDate;
    if (dm && !/^since/i.test(dm[0])) {
      const yr = dm[3] ? +dm[3] : pubDate.getFullYear();
      d = new Date(yr, EN_MONTH[dm[2].toLowerCase()] - 1, +dm[1]);
      if (d > pubDate) d = pubDate;
    }
    const prev = out[en];
    if (!prev || d > prev.date || (+d === +prev.date && cas > prev.cas)) out[en] = { en, cas, dec, date: d };
  }
  return Object.values(out).map(r => ({ ...r, imported: !!(ctx[r.en] && ctx[r.en].imported && !ctx[r.en].local), local: !!(ctx[r.en] && ctx[r.en].local) }));
}
// Applique les relevés par pays (hors RDC, déjà couverte par le motif dédié de chaque source).
function applyCountryFigures(data, pid, text, pubDate, srcLabel) {
  const done = [];
  for (const r of extractCountryFigures(text, pubDate)) {
    const tag = r.imported ? 'cas importé' : (r.local ? 'cas secondaires autour d’un cas importé (transmission locale)' : 'cas confirmés');
    const ok = applyIfNewer(data, `${pid}|${r.en}`, r.date, String(r.cas), r.dec != null ? String(r.dec) : null,
      `${srcLabel} (${r.en} — ${tag})`, { noSeries: true });
    if (ok) done.push(`${r.en} ${r.cas}${r.dec != null ? '/' + r.dec : ''}`);
  }
  return done;
}

async function checkECDC(data) {
  // La page ECDC a été renommée en « multi-country outbreak » (oct. 2026) ; on garde l'ancienne
  // adresse en repli.
  const urls = ['https://www.ecdc.europa.eu/en/ebola-disease-multi-country-outbreak-2026',
    'https://www.ecdc.europa.eu/en/ebola-outbreak-democratic-republic-congo-and-uganda'];
  try {
    let text = null, lastErr = null;
    for (const u of urls) {
      try { const r = await fetchWithTimeout(u, TIMEOUT_MS); if (r.ok) { text = stripTags(await r.text()); break; } lastErr = new Error(`HTTP ${r.status}`); }
      catch (e) { lastErr = e; }
    }
    if (!text) throw lastErr || new Error('page indisponible');
    const others = applyCountryFigures(data, 'ebola_bdb', text, new Date(), 'ECDC (auto)');
    // Formulation ECDC (août 2026) : "On <date>, the Democratic Republic of the Congo (DRC)
    // reported a total of <cas> confirmed cases, including <décès> related deaths (from data
    // up until <date des chiffres>)." La date "up until" (sans année) qualifie les CHIFFRES ;
    // on la préfère à la date "On …" qui n'est que celle de publication.
    // Motif assoupli : "the"/"(DRC)" optionnels, "reported"/"has reported", séparateurs
    // milliers en espace normal/insécable/virgule, et "up until" avec ou sans année.
    // Motif rendu plus tolérant (29/11/2026, 33 échecs d'affilée alors que la phrase était bien
    // présente) : caractères invisibles retirés, espaces autour des parenthèses (« ( DRC ) » quand
    // le sigle est balisé), jusqu'à 60 caractères entre le pays et « reported ».
    const tx = text.replace(/[​-‍­﻿]/g, '').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
    const m = tx.match(/(?:On|As of)\s+(\d{1,2}\s+[A-Za-z]+\s+\d{4}),?\s+(?:the\s+)?(?:Democratic Republic of (?:the )?Congo(?:\s*\(DRC\))?|DRC)[^.]{0,60}?\breported\s+(?:a\s+total\s+of\s+)?(\d{1,3}(?:[ ,.]\d{3})+|\d+)\s+(?:laboratory[- ])?confirmed\s+cases,?\s+(?:including|with)\s+(\d{1,3}(?:[ ,.]\d{3})+|\d+)\s+(?:related\s+)?deaths(?:[^.]{0,40}?up\s+(?:until|to)\s+(\d{1,2}\s+[A-Za-z]+(?:\s+\d{4})?))?/i);
    if (!m) {
      // Diagnostic : extrait autour de la première mention « confirmed cases » pour corriger le motif sans deviner.
      const k = tx.search(/confirmed\s+cases/i);
      const snip = k >= 0 ? tx.slice(Math.max(0, k - 160), k + 90).replace(/"/g, "'") : 'aucune mention « confirmed cases » sur la page';
      return { source: 'ECDC', auto: true, status: 'failed', what: `Échec d'extraction sur ECDC (Ebola Bundibugyo, RDC) — motif non trouvé.${others.length ? ` Autres pays lus : ${others.join(', ')}.` : ''} Extrait lu : « ${snip} »` };
    }

    const cas = m[2].replace(/[^\d]/g, '');
    const dec = m[3].replace(/[^\d]/g, '');
    const pubYear = (m[1].match(/\d{4}/) || [])[0] || String(new Date().getFullYear());
    const dateRaw = m[4] ? `${m[4]} ${pubYear}` : m[1];
    const d = parseEnDate(dateRaw);
    const applied = d ? applyIfNewer(data, 'ebola_bdb|Dem. Rep. Congo', d, cas, dec, `ECDC (auto) — "${dateRaw}"`) : false;
    const extra = others.length ? ` Autres pays : ${others.join(', ')}.` : '';
    return { source: 'ECDC', auto: true, status: (applied || others.length) ? 'updated' : 'checked', what: applied
      ? `Ebola Bundibugyo / RDC mis à jour via ECDC : ${cas} cas, ${dec} décès (${dateRaw}).${extra}`
      : `ECDC vérifié pour Ebola Bundibugyo — RDC déjà à jour.${extra}` };
  } catch (err) {
    return { source: 'ECDC', auto: true, status: 'failed', what: `Échec de connexion à ECDC (${err.message || err}).` };
  }
}

// ── Source 4 : Africa CDC — DÉSACTIVÉ ────────────────────────────────────────────
// L'URL de référence utilisée jusqu'ici pointe en fait sur le rapport n°1 (18 mai 2026),
// jamais mis à jour depuis : ce n'est pas un problème de motif, la page elle-même est figée.
// Les rapports récents sont publiés sur khub.africacdc.org avec une URL différente à chaque
// parution (pas d'URL fixe exploitable automatiquement) — check désactivé plutôt que laissé
// à échouer pour de mauvaises raisons. Vérification manuelle occasionnelle recommandée.
async function checkAfricaCDC(data) {
  // Statut 'disabled' (et non 'checked') : sinon le moteur rafraîchissait sa date de
  // dernière vérification et l'onglet Sources l'affichait « à jour · rien de neuf »,
  // alors qu'elle n'est plus interrogée du tout.
  return { source: 'Africa CDC', auto: true, status: 'disabled', what: `Africa CDC désactivé — leur page de référence fixe n'est plus mise à jour (reste bloquée sur le rapport du 18/05) ; les rapports récents changent d'URL à chaque parution.` };
}

async function _unused_checkAfricaCDC(data) {
  const url = 'https://africacdc.org/download/situation-report-bundibugyo-virus-disease-outbreak-in-the-drc-and-uganda/';
  try {
    const r = await fetchWithTimeout(url, TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = stripTags(await r.text());
    const re = /[Aa]s of\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[A-Za-z]+\s+\d{4})[\s\S]{0,90}?(\d{1,8})\s+confirmed(?:\s+B?VD)?\s+cases([\s\S]{0,60}?)(\d{1,8})\s+(?:confirmed\s+)?deaths/i;
    const m = text.match(re);
    // Garde-fou : si "suspected"/"probable" apparaît entre le nombre de cas et le nombre de décès,
    // le chiffre de décès capturé risque de désigner des décès SUSPECTS, pas confirmés — on rejette
    // plutôt que de publier une valeur potentiellement fausse.
    const between = m ? m[3] : '';
    if (!m || /suspect|probable/i.test(between)) {
      // Depuis ~juin 2026, les sitreps quotidiens Africa CDC n'ont plus de texte en page :
      // les chiffres sont uniquement dans le PDF téléchargeable (non parsable ici).
      return { source: 'Africa CDC', auto: true, status: 'failed', what: m
        ? `Motif trouvé sur Africa CDC mais ambigu (mélange cas confirmés / décès suspects dans la phrase) — rejeté par prudence, vérification manuelle recommandée.`
        : `Africa CDC : les derniers sitreps ne publient plus les chiffres en page (uniquement dans le PDF téléchargeable) — non exploitable automatiquement, vérification manuelle recommandée.` };
    }

    const cas = m[2].replace(/[^\d]/g, '');
    const dec = m[4].replace(/[^\d]/g, '');
    const d = parseEnDate(m[1]);
    const applied = d ? applyIfNewer(data, 'ebola_bdb|Dem. Rep. Congo', d, cas, dec, `Africa CDC (auto) — ${m[1]}`) : false;
    return { source: 'Africa CDC', auto: true, status: applied ? 'updated' : 'checked', what: applied
      ? `Ebola Bundibugyo / RDC mis à jour via Africa CDC : ${cas} cas, ${dec} décès (${m[1]}).`
      : `Africa CDC vérifié pour Ebola Bundibugyo — valeur déjà publiée toujours la plus récente.` };
  } catch (err) {
    return { source: 'Africa CDC', auto: true, status: 'failed', what: `Échec de connexion à Africa CDC (${err.message || err}).` };
  }
}

// ── Source 5 : ESCMID Epi Alert — bulletin scientifique structuré
// "X confirmed cases and Y deaths reported ... as of DATE" — la date arrive APRÈS
// les chiffres (contrairement aux autres sources), d'où un motif dédié.
async function checkESCMID(data) {
  // DÉSACTIVÉ (02/10/2026) : plus aucun chiffre extrait depuis le 18/08 (reformulations
  // successives de la page). Bulletin conservé en lien direct pour consultation manuelle.
  return { source: 'ESCMID', auto: true, status: 'disabled', what: `ESCMID Epi Alert désactivé — phrasé trop variable d'une semaine à l'autre pour une extraction fiable ; bulletin conservé en consultation manuelle.` };
}

async function _unused_checkESCMID(data) {
  const url = 'https://www.escmid.org/science-research/emerging-infections/epi-alert/';
  try {
    const r = await fetchWithTimeout(url, TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = stripTags(await r.text());
    // Formulation ESCMID (août 2026, section "Highlights") : "As of DATE, the D.R. Congo
    // has reported X confirmed cases and Y deaths from Ebola disease caused by Bundibugyo
    // virus". Motif volontairement tolérant (accepte "reported"/"reached" et ponctuation
    // variable) car ESCMID reformule régulièrement d'une semaine à l'autre.
    const m = text.match(/As of\s+(\d{1,2}\s+[A-Za-z]+\s+\d{4}),?\s+the\s+D\.?R\.?\s*Congo\s+has\s+(?:reported|reached)\s+([\d,]{3,10})\s+confirmed cases and\s+([\d,]{2,8})\s+deaths/i);
    if (!m) return { source: 'ESCMID', auto: true, status: 'failed', what: `Échec d'extraction sur ESCMID Epi Alert (Ebola Bundibugyo) — motif non trouvé.` };

    const cas = m[2].replace(/[^\d]/g, '');
    const dec = m[3].replace(/[^\d]/g, '');
    const d = parseEnDate(m[1]);
    const applied = d ? applyIfNewer(data, 'ebola_bdb|Dem. Rep. Congo', d, cas, dec, `ESCMID Epi Alert (auto) — ${m[1]}`) : false;

    return { source: 'ESCMID', auto: true, status: applied ? 'updated' : 'checked', what: applied
      ? `Ebola Bundibugyo / RDC mis à jour via ESCMID Epi Alert : ${cas} cas, ${dec} décès (${m[1]}).`
      : `ESCMID Epi Alert vérifié pour Ebola Bundibugyo — valeur déjà publiée toujours la plus récente.` };
  } catch (err) {
    return { source: 'ESCMID', auto: true, status: 'failed', what: `Échec de connexion à ESCMID Epi Alert (${err.message || err}).` };
  }
}

// ── Lecture du texte d'un PDF, sans dépendance externe ──────────────────────────
// Nécessaire depuis août 2026 : Santé publique France ne publie plus les chiffres
// (mpox, leptospirose) dans la page web du bulletin — la page ne porte qu'un chapô,
// et les indicateurs ne vivent que dans le PDF joint. Sans ce lecteur, le moteur
// détectait bien le nouveau bulletin mais n'y trouvait jamais aucun chiffre.
//
// Principe : un PDF est une suite d'objets dont les flux de contenu sont presque
// toujours compressés en Flate. On dézippe chaque flux, puis on récupère les chaînes
// affichées par les opérateurs de texte (entre parenthèses, avant Tj/TJ). C'est
// volontairement approximatif — on ne cherche pas à reconstituer la mise en page,
// seulement un texte continu où retrouver "23 cas importés … et 5 cas autochtones".
function pdfToText(buf) {
  const chunks = [];
  // Découpage sur les flux : "stream\r?\n … endstream"
  let idx = 0;
  while (true) {
    const s = buf.indexOf('stream', idx);
    if (s === -1) break;
    const e = buf.indexOf('endstream', s);
    if (e === -1) break;
    let start = s + 6;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    const raw = buf.subarray(start, e);
    idx = e + 9;
    for (const fn of [inflateSync, inflateRawSync, gunzipSync]) {
      try { chunks.push(fn(raw).toString('latin1')); break; } catch { /* flux non Flate (image, police…) → ignoré */ }
    }
  }
  const out = [];
  for (const c of chunks) {
    if (!/\bT[jJ]\b/.test(c)) continue; // flux sans opérateur de texte → pas du contenu lisible
    // Chaînes littérales PDF : (…) avec échappements \( \) \\
    for (const m of c.matchAll(/\((?:\\.|[^\\()])*\)/g)) {
      out.push(m[0].slice(1, -1)
        .replace(/\\([()\\])/g, '$1')
        .replace(/\\n/g, ' ').replace(/\\r/g, ' ').replace(/\\t/g, ' ')
        .replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))));
    }
  }
  // Les PDF SpF coupent les mots en fragments successifs : on recolle tout, puis on
  // normalise les espaces (y compris insécables) comme pour les sources HTML.
  return out.join('')
    .replace(/[\u00a0\u2007\u2009\u202f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Lecture PDF : pdf.js (installé par le workflow) quand il est disponible — il gère les
// polices encodées (Word/Identity-H) que le lecteur maison ne sait pas décoder —, sinon
// repli sur pdfToText. `keepLines` conserve les retours à la ligne (découpage en sections).
async function pdfjsText(buf) {
  let pdfjs;
  try { pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs'); } catch { return null; }
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const tc = await (await doc.getPage(p)).getTextContent();
    pages.push(tc.items.map(i => (i.str || '') + (i.hasEOL ? '\n' : '')).join(''));
  }
  return pages.join('\n');
}

async function fetchPdfText(url, { keepLines = false } = {}) {
  const r = await fetchWithTimeout(url, TIMEOUT_MS);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  let raw = null;
  try { raw = await pdfjsText(buf); } catch { raw = null; }
  if (raw && raw.replace(/\s/g, '').length > 200) {
    raw = raw.replace(/[\u00a0\u2007\u2009\u202f]/g, ' ');
    return keepLines ? raw.replace(/[ \t]+/g, ' ') : raw.replace(/\s+/g, ' ').trim();
  }
  return pdfToText(buf);
}

// ── Source 6 : Bulletin hebdomadaire SpF Océan Indien (La Réunion) ──────────────
// Le check Mpox « auto générique » a été retiré (fin de l'urgence, plus de flux chiffré
// fiable côté Africa CDC). À la place, on détecte le bulletin hebdomadaire le plus récent
// de Santé publique France Océan Indien puis on LIT SON CONTENU : leptospirose et Mpox y
// sont publiés sous forme de chiffres structurés ("### Leptospirose — A ce jour, N cas
// autochtones ont été déclarés." / "### Variole B (Mpox) — soit un total N cas (dont M
// importés)") et sont donc extraits automatiquement, comme dengue/chik (Odissé). Grippe et
// bronchiolite restent en texte qualitatif (pas de chiffre unique stable) → non extraits.
async function checkBulletinReunion(data) {
  const MOIS = { janvier:1, 'février':2, fevrier:2, mars:3, avril:4, mai:5, juin:6, juillet:7, 'août':8, aout:8, septembre:9, octobre:10, novembre:11, 'décembre':12, decembre:12 };
  const listUrls = [
    'https://www.santepubliquefrance.fr/regions-et-territoires/ocean-indien/bulletin-regional',
    'https://www.santepubliquefrance.fr/regions-et-territoires/ocean-indien/publications',
    'https://www.santepubliquefrance.fr/regions-et-territoires/ocean-indien',
  ];
  try {
    let html = '';
    for (const u of listUrls) {
      try { const r = await fetchWithTimeout(u, TIMEOUT_MS); if (r.ok) html += await r.text(); } catch (e) {}
    }
    if (!html) throw new Error('pages SpF Océan Indien inaccessibles');
    const re = /href="([^"]*surveillance-sanitaire-a-la-reunion-bulletin-du-(\d{1,2})-([a-zA-Zéûôùàè]+)-(\d{4})[^"]*)"/gi;
    let m, best = null;
    while ((m = re.exec(html)) !== null) {
      const day = +m[2], mon = MOIS[m[3].toLowerCase()], year = +m[4];
      if (!mon) continue;
      const d = new Date(year, mon - 1, day);
      let url = m[1]; if (url.startsWith('/')) url = 'https://www.santepubliquefrance.fr' + url;
      if (!best || d > best.d) best = { d, url, day, mon, year };
    }
    if (!best) {
      return { source: 'SpF Océan Indien (bulletin)', auto: true, status: 'failed', what: `Aucun bulletin hebdo Réunion détecté sur les pages SpF Océan Indien (mise en page variable) — indicateurs Réunion à vérifier manuellement.` };
    }
    const dd = String(best.day).padStart(2,'0'), mm = String(best.mon).padStart(2,'0');
    const dateFR = `${dd}/${mm}/${best.year}`;
    const prev = (data.reunionBulletin && data.reunionBulletin.date) || null;
    const prevD = prev ? parseFrDate(prev) : null;
    const prevOk = !!(data.reunionBulletin && data.reunionBulletin.extractOk);
    const isNew = !prevD || best.d > prevD;
    // On retente l'extraction tant qu'elle n'a jamais réussi sur CE bulletin, même si on
    // l'a déjà "vu" — sinon un échec de motif la première fois bloque la MAJ pour toujours.
    const shouldExtract = isNew || !prevOk;

    const extracted = [];
    let extractOk = prevOk;
    if (shouldExtract) {
      try {
        const rp = await fetchWithTimeout(best.url, TIMEOUT_MS);
        if (rp.ok) {
          const rawHtml = await rp.text();
          let btext = stripTags(rawHtml);
          // Depuis août 2026, la page ne contient plus que les "points clés" : les chiffres
          // sont dans le PDF joint. On lit donc systématiquement le PDF quand on le trouve,
          // et on CONCATÈNE son texte à celui de la page (les deux formulations restent
          // ainsi exploitables, sans avoir à deviner laquelle la source utilise ce mois-ci).
          const pdfM = rawHtml.match(/href="([^"]*bullreg[^"]*\.pdf)"/i) || rawHtml.match(/href="([^"]*\.pdf)"/i);
          if (pdfM) {
            const pdfUrl = new URL(pdfM[1], best.url).href;
            try { btext += ' ' + await fetchPdfText(pdfUrl); } catch { /* PDF illisible → on garde le texte de la page */ }
          }
          // Date officielle de publication (plus fiable que la date dans l'URL, quand présente)
          const pubM = btext.match(/Publié le\s+(\d{1,2})\s+([a-zA-Zéûôùàè]+)\s+(\d{4})/i);
          const pubDate = (pubM && MOIS[pubM[2].toLowerCase()])
            ? new Date(+pubM[3], MOIS[pubM[2].toLowerCase()] - 1, +pubM[1]) : best.d;

          // Leptospirose : cumul annuel donné en en-tête de section (ex. "Leptospirose (n=335)"),
          // format vu jusqu'à juillet 2026. Depuis août 2026 la section peut être purement
          // qualitative ("Période inter-saisonnière, niveau de transmission bas") SANS chiffre
          // cette semaine-là : l'absence de motif n'est alors PAS un échec d'extraction.
          // Phase du dispositif ORSEC arboviroses (ARS) citée dans le bulletin, par pathogène.
          // Formulations attendues : « niveau 2A du plan ORSEC », « phase inter-épidémique »,
          // « phase épidémique ». Recherchée dans les 300 caractères qui suivent le nom de la maladie.
          // Correspondance (à valider avec SpF/ARS) : niveau 1 / inter-épidémique / veille → 1 ;
          // niveau 2 / alerte / pré-épidémique → 2 ; niveau 3 / épidémique → 3 ; niveau ≥ 4 → 4.
          for (const [pid, re] of [['dengue', /Dengue/gi], ['chikv', /Chikungunya/gi]]) {
            for (const mm of btext.matchAll(re)) {
              const win = btext.slice(mm.index, mm.index + 300);
              const nv = win.match(/niveau\s+([1-5])\s*([AB])?\b[^.]{0,40}?(?:ORSEC|plan|dispositif)?/i);
              const ph = win.match(/phase\s+(inter[\s-]?[ée]pid[ée]mique|pr[ée][\s-]?[ée]pid[ée]mique|[ée]pid[ée]mique|de\s+veille|d.alerte)/i);
              let lvlO = null, raw = null;
              if (nv && /ORSEC|plan|dispositif|niveau\s+[1-5]\s*[AB]/i.test(win)) { const k = +nv[1]; lvlO = k >= 4 ? 4 : k; raw = `niveau ${nv[1]}${nv[2] || ''}`; }
              else if (ph) {
                const p = ph[1].toLowerCase();
                lvlO = /inter|veille/.test(p) ? 1 : (/pr|alerte/.test(p) ? 2 : 3);
                raw = `phase ${ph[1]}`;
              }
              if (lvlO) { (data.orsecPhase = data.orsecPhase || {})[pid] = { lvl: lvlO, raw, date: dateFR }; break; }
            }
          }

          const lepM = btext.match(/Leptospirose\s*\(\s*n\s*=\s*(\d{1,5})\s*\)/i)
            || btext.match(/Leptospirose[\s\S]{0,20}?(\d{1,5})\s+cas\s+autochtones?\s+(?:ont\s+été\s+|ont\s+ete\s+)?d[ée]clar[ée]s/i)
            // Formulation PDF (août 2026) : "A ce jour, 235 cas autochtones ont été déclarés
            // à l'ARS" — le mot "Leptospirose" peut être loin devant (titre de section).
            || btext.match(/Leptospirose[\s\S]{0,600}?A\s+ce\s+jour,?\s+(\d{1,5})\s+cas\s+autochtones/i);
          if (lepM) {
            const applied = applyIfNewer(data, 'lepto|La Réunion', pubDate, lepM[1], null, `SpF Bulletin OI (auto) — ${dateFR}`);
            if (applied) extracted.push(`leptospirose ${lepM[1]} cas`);
          }
          // Mpox : ancien format "Le bilan à date est de N cas de clade Ib... M importés et P
          // autochtones" ; nouveau format (depuis août 2026) "N cas importés en provenance de
          // X et P cas autochtones" (pas de total explicite — total = importés + autochtones).
          const mpxTotalM = btext.match(/(\d{1,5})\s+cas de clade\s*Ib\s+identifi[ée]s/i)
            // "En 2026, ce sont 28 cas de Mpox qui ont été rapportés à la Réunion…" /
            // "28 cas de Mpox sont recensés…" — formulations vues sur la page et à l'ARS.
            || btext.match(/(\d{1,5})\s+cas\s+de\s+[Mm]pox\s+(?:qui\s+)?(?:ont\s+été\s+rapport[ée]s|sont\s+recens[ée]s|ont\s+été\s+recens[ée]s|identifi[ée]s)/i);
          const mpxDetailM = btext.match(/(\d{1,4})\s+cas import[ée]s?\s+(?:en\s+provenance\s+de\s+[^.,]+?\s*)?et\s+(\d{1,4})\s+cas autochtones/i);
          // Variante "N cas de Mpox … dont M cas autochtones" : ici N est le TOTAL (et non
          // les cas importés) — à ne surtout pas additionner, d'où un motif séparé.
          const mpxDontM = btext.match(/(\d{1,4})\s+cas\s+de\s+[Mm]pox[^.]{0,80}?dont\s+(\d{1,4})\s+cas\s+autochtones/i);
          if (mpxTotalM || mpxDetailM || mpxDontM) {
            const total = mpxTotalM ? mpxTotalM[1]
              : mpxDontM ? mpxDontM[1]
              : String((+mpxDetailM[1] || 0) + (+mpxDetailM[2] || 0));
            const detail = mpxDetailM ? `dont ${mpxDetailM[1]} importés, ${mpxDetailM[2]} autochtones`
              : mpxDontM ? `dont ${mpxDontM[2]} autochtones` : '';
            const src = detail ? `SpF Bulletin OI (auto) — ${dateFR} (${detail})` : `SpF Bulletin OI (auto) — ${dateFR}`;
            const applied = applyIfNewer(data, 'mpox|La Réunion', pubDate, total, null, src);
            if (applied) extracted.push(`mpox ${total} cas${detail ? ` (${detail})` : ''}`);
          }
          // Le bulletin a bien été lu (que des chiffres exploitables aient été trouvés ou non) —
          // seule une erreur réseau/HTTP (catch ci-dessous) constitue un vrai échec.
          extractOk = true;
        }
      } catch (e) { /* lecture du contenu du bulletin best-effort : échec non bloquant */ }
    }
    data.reunionBulletin = { date: dateFR, url: best.url, fetchedAt: nowStampFR(), extractOk };

    return { source: 'SpF Océan Indien (bulletin)', auto: true, status: extracted.length ? 'updated' : (extractOk ? 'checked' : 'failed'), what: extracted.length
      ? `Bulletin SpF Océan Indien (${dateFR}) — indicateurs mis à jour : ${extracted.join(', ')}.`
      : extractOk
        ? `Bulletin SpF Océan Indien (${dateFR}) vérifié — aucun chiffre nouveau cette semaine (rubriques qualitatives ou valeurs inchangées).`
        : `Bulletin SpF Océan Indien (${dateFR}) détecté mais page non lisible — à vérifier manuellement.` };
  } catch (err) {
    return { source: 'SpF Océan Indien (bulletin)', auto: true, status: 'failed', what: `Bulletin SpF Océan Indien inaccessible (${err.message || err}).` };
  }
}

// ── Source 7 : Arboviroses La Réunion — API Odissé (Santé publique France) ──────
// Déclaration obligatoire (dengue / chikungunya) servie en JSON par l'API
// OpenDataSoft de SpF, SANS authentification (donc pas de blocage CORS/serveur).
// Bien plus robuste que le scraping du bulletin hebdomadaire (PDF à URL datée).
// odisse.js auto-détecte les colonnes ; si la détection échoue, on trace un échec
// non bloquant plutôt que de publier des valeurs douteuses.
// ── Source 7 : ARS La Réunion — page mpox (repli du bulletin SpF) ────────────────
// Le bulletin SpF est hebdomadaire et son format bouge ; l'ARS maintient en parallèle
// une page mpox à URL stable qui porte le cumul réunionnais en une phrase. Elle sert de
// repli : si le bulletin n'a rien donné, ce chiffre-là évite de rester figué des semaines.
// Prudence assumée : sans date de mise à jour lisible sur la page, on ne publie PAS
// (une valeur mal datée casse la règle "le bilan le plus récent gagne") — on se contente
// de tracer le chiffre lu dans le journal, pour vérification humaine.
// ── Source 8 : COREB — Veille épidémiologique REB (bimensuelle, PDF) ─────────────
// Source prioritaire : sélection d'alertes REB faite par la mission COREB nationale
// toutes les 2 semaines. Elle couvre notamment les FHV peu suivies ailleurs (FHCC, Lassa).
// La page liste les PDF du plus récent au plus ancien, sous la forme
// « Veille du 16 septembre 2026 ». On en retient les 3 derniers (liens affichés dans
// l'onglet Sources), puis on lit le texte du plus récent pour repérer les pathogènes
// qu'il traite — on ne recopie aucun contenu, on signale seulement « abordé dans la veille ».
// Extraction des « alertes à la une » d'une veille COREB.
// Structure constante des PDF : un sommaire « Pathogène – Pays / Pays ....... page », puis une
// section par alerte reprenant ce titre ; quand plusieurs pays, chacun a son sous-titre sur
// une ligne seule. Dans chaque bloc on cherche « N cas … dont/et M décès » et la première date
// (« au 23 août », « Le 9 septembre 2026 »). Tout ce qui n'est pas chiffré reste un simple signal.
const COREB_MOIS = { janvier:1, 'février':2, fevrier:2, mars:3, avril:4, mai:5, juin:6, juillet:7, 'août':8, aout:8, septembre:9, octobre:10, novembre:11, 'décembre':12, decembre:12 };
const COREB_PATHO = [
  ['ebola_bdb', /Ebola|Bundibugyo/i], ['marburg', /Marburg/i], ['lassa', /Lassa/i],
  ['cchf', /FHCC|Crim[ée]e[\s-]*Congo|CCHF/i], ['rvf', /Vall[ée]e du Rift|FVR/i],
  ['mpox', /Mpox/i], ['cholera', /Chol[ée]ra/i], ['dengue', /Dengue/i], ['chikv', /Chikungunya/i],
  ['plague', /\bPeste\b/i], ['mers', /MERS/i],
];
// Noms français → noms utilisés par les cartes et les relevés (clés « id|Pays »).
const FR_EN = {
  'rdc':'Dem. Rep. Congo', 'république démocratique du congo':'Dem. Rep. Congo', 'congo':'Congo', 'ouganda':'Uganda',
  'nigéria':'Nigeria', 'nigeria':'Nigeria', 'libéria':'Liberia', 'liberia':'Liberia', 'sierra leone':'Sierra Leone',
  'guinée':'Guinea', 'bénin':'Benin', 'ghana':'Ghana', 'togo':'Togo', 'mali':'Mali', 'sénégal':'Senegal',
  'mauritanie':'Mauritania', 'iran':'Iran', 'irak':'Iraq', 'turquie':'Turkey', 'afghanistan':'Afghanistan',
  'pakistan':'Pakistan', 'inde':'India', 'russie':'Russia', 'kazakhstan':'Kazakhstan', 'espagne':'Spain',
  'autriche':'Austria', 'grèce':'Greece', 'portugal':'Portugal', 'italie':'Italy', 'france':'France',
  'allemagne':'Germany', 'royaume-uni':'United Kingdom', 'afrique du sud':'South Africa', 'namibie':'Namibia',
  'soudan':'Sudan', 'soudan du sud':'S. Sudan', 'kenya':'Kenya', 'tanzanie':'Tanzania', 'mozambique':'Mozambique',
  'madagascar':'Madagascar', 'comores':'Comoros', 'mayotte':'Mayotte', 'rwanda':'Rwanda', 'burundi':'Burundi',
  'éthiopie':'Ethiopia', 'somalie':'Somalia', 'irak ':'Iraq', 'arabie saoudite':'Saudi Arabia', 'oman':'Oman',
  'émirats arabes unis':'United Arab Emirates', 'brésil':'Brazil', 'argentine':'Argentina', 'pérou':'Peru',
  'bolivie':'Bolivia', 'chine':'China', 'bangladesh':'Bangladesh', 'cambodge':'Cambodia', 'vietnam':'Vietnam',
  'gabon':'Gabon', 'cameroun':'Cameroon', 'angola':'Angola', 'zambie':'Zambia', 'malawi':'Malawi',
  'zimbabwe':'Zimbabwe', 'haïti':'Haiti', 'yémen':'Yemen', 'syrie':'Syria', 'géorgie':'Georgia',
};
function corebNum(s) {
  if (s == null) return null;
  const t = String(s).trim().toLowerCase();
  if (t === 'un' || t === 'une') return 1;
  const n = +t.replace(/[\s.]/g, '');
  return Number.isFinite(n) ? n : null;
}
function parseCorebSignals(raw, veilleDate) {
  const lines = raw.split(/\n/).map(l => l.trim()).filter(Boolean);
  // 1. Sommaire : lignes « Titre ........ 2 »
  const titles = [];
  for (const l of lines) {
    const m = l.match(/^(.+?)\s*\.{4,}\s*\d+$/);
    if (m && /[–-]/.test(m[1])) titles.push(m[1].trim());
  }
  if (!titles.length) return [];
  const norm = (s) => s.replace(/\s+/g, ' ').replace(/[–—]/g, '-').toLowerCase().trim();
  // 2. Repère chaque titre dans le corps (après le sommaire) → découpe en sections
  const tocEnd = lines.findIndex(l => /\.{4,}\s*\d+$/.test(l) && norm(l).startsWith(norm(titles[titles.length - 1])));
  const bodyStart = tocEnd >= 0 ? tocEnd + 1 : 0;
  const starts = titles.map(t => {
    const i = lines.findIndex((l, k) => k >= bodyStart && norm(l) === norm(t));
    return i;
  });
  const endAll = lines.findIndex((l, k) => k >= bodyStart && /^Plus d.actualit/i.test(l));
  const out = [];
  titles.forEach((title, ti) => {
    const s = starts[ti];
    if (s < 0) return;
    const nextStarts = starts.filter(x => x > s);
    const e = nextStarts.length ? Math.min(...nextStarts) : (endAll > s ? endAll : lines.length);
    const sec = lines.slice(s + 1, e);
    const [pathoPart, countryPart = ''] = title.split(/\s+[–-]\s+/);
    const pid = (COREB_PATHO.find(([, re]) => re.test(pathoPart)) || [null])[0];
    const countriesFr = countryPart.split(/\s*\/\s*/).map(c => c.trim()).filter(Boolean);
    // Sous-sections par pays : ligne égale au nom du pays
    const subIdx = countriesFr.map(c => sec.findIndex(l => norm(l) === norm(c)));
    const hasSubs = countriesFr.length > 1 && subIdx.filter(i => i >= 0).length >= 2;
    const countries = countriesFr.map((fr, ci) => {
      let block;
      if (hasSubs) {
        const a = subIdx[ci];
        if (a < 0) return { fr, en: FR_EN[fr.toLowerCase()] || null, cas: null, dec: null, imported: false, date: null };
        const later = subIdx.filter(x => x > a);
        block = sec.slice(a + 1, later.length ? Math.min(...later) : sec.length);
      } else {
        // Plusieurs pays sans sous-titre (ex. « Ebola – RDC / Ouganda ») : les chiffres de la
        // section se rapportent au premier pays cité ; les suivants restent des signaux.
        block = ci === 0 ? sec : [];
      }
      const txt = block.filter(l => !/^(Sources?|Ressources?)\s*:/i.test(l) && !/^https?:/i.test(l)).join(' ').replace(/\s+/g, ' ');
      const NUM = '(\\d{1,3}(?:[ .]\\d{3})+|\\d+|un|une)';
      const withDec = txt.match(new RegExp(`${NUM}\\s+cas\\b[^.;]{0,90}?\\b(?:dont|et)\\s+${NUM}\\s+d[ée]c[èe]s`, 'i'));
      const casOnly = txt.match(new RegExp(`${NUM}\\s+cas\\s+(?:confirm[ée]s|autochtones|probables|humains)`, 'i'))
        || txt.match(new RegExp(`:\\s*${NUM}\\s+cas\\b`, 'i'));
      const cas = withDec ? corebNum(withDec[1]) : (casOnly ? corebNum(casOnly[1]) : null);
      const dec = withDec ? corebNum(withDec[2]) : null;
      const dateRe = /\b(?:au|le|depuis le)\s+(1er|\d{1,2})\s+(janvier|f[ée]vrier|mars|avril|mai|juin|juillet|ao[ûu]t|septembre|octobre|novembre|d[ée]cembre)(?:\s+(\d{4}))?/gi;
      // Date retenue : la dernière citée AVANT le chiffre (« Au 13 septembre 2026, un total de
      // 7258 cas »), pas la première du bloc — qui peut être un autre événement (« fin de
      // l'épidémie déclarée le 27 août »).
      const numIdx = withDec ? withDec.index : (casOnly ? casOnly.index : Infinity);
      const allDates = [...txt.matchAll(dateRe)].filter(d => !/^depuis/i.test(d[0]));
      const before = allDates.filter(d => d.index < numIdx);
      const dm = before.length ? before[before.length - 1] : allDates[0];
      let date = veilleDate;
      if (dm) {
        const day = dm[1] === '1er' ? 1 : +dm[1];
        const mo = COREB_MOIS[dm[2].toLowerCase()];
        const yr = dm[3] ? +dm[3] : veilleDate.getFullYear();
        const cand = new Date(yr, mo - 1, day);
        if (!dm[3] && cand > veilleDate) cand.setFullYear(yr - 1);
        date = cand;
      }
      const imported = /import[ée]|apr[èe]s un s[ée]jour|de retour d|en provenance d/i.test(txt);
      return { fr, en: FR_EN[fr.toLowerCase()] || null, cas, dec, imported, date };
    });
    out.push({ title, pid, countries });
  });
  return out;
}

async function checkCorebVeille(data) {
  const url = 'https://www.coreb.infectiologie.com/fr/veille-epidemiologique-reb.html';
  const MOIS = { janvier:1, 'février':2, fevrier:2, mars:3, avril:4, mai:5, juin:6, juillet:7, 'août':8, aout:8, septembre:9, octobre:10, novembre:11, 'décembre':12, decembre:12 };
  const PATHO_KW = [
    ['cchf', /Crim[ée]e[\s-]*Congo|\bFHCC\b|\bCCHF/i],
    ['lassa', /\bLassa\b/i],
    ['ebola_bdb', /\bEbola\b|Bundibugyo/i],
    ['marburg', /\bMarburg\b/i],
    ['rvf', /Vall[ée]e du Rift|\bFVR\b|Rift Valley/i],
    ['mpox', /\bMpox\b|monkeypox/i],
    ['cholera', /Chol[ée]ra/i],
    ['dengue', /\bDengue\b/i],
    ['chikv', /Chikungunya/i],
    ['mers', /MERS[\s-]*CoV/i],
    ['nipah', /\bNipah\b/i],
    ['h5n1', /H5N1|grippe aviaire|influenza aviaire/i],
    ['plague', /\bPeste\b/i],
  ];
  try {
    const r = await fetchWithTimeout(url, TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const html = await r.text();
    const items = [];
    const MOIS_NOM = ['janvier','février','mars','avril','mai','juin','juillet','août','septembre','octobre','novembre','décembre'];
    for (const m of html.matchAll(/<a[^>]+href="([^"]+\.pdf)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const label = stripTags(m[2]);
      let d = null;
      const dm = label.match(/Veille du\s+(\d{1,2})\s+([a-zéûôùàè]+)\s+(\d{4})/i);
      if (dm && MOIS[dm[2].toLowerCase()]) d = new Date(+dm[3], MOIS[dm[2].toLowerCase()] - 1, +dm[1]);
      // Repli : date lue dans le nom du fichier (…-reb-de-la-coreb-20260915.pdf). Le libellé du
      // lien varie (icône, « Télécharger », date sans « Veille du ») ; le nom de fichier, lui, est stable.
      if (!d) {
        const fm = m[1].match(/veille[^"]*?(20\d{2})(\d{2})(\d{2})/i);
        if (fm) d = new Date(+fm[1], +fm[2] - 1, +fm[3]);
      }
      if (!d || isNaN(d)) continue;
      const pdf = new URL(m[1], url).href;
      if (items.some(i => i.url === pdf)) continue;
      items.push({ label: `Veille du ${String(d.getDate()).padStart(2, '0')} ${MOIS_NOM[d.getMonth()]} ${d.getFullYear()}`, url: pdf, date: d });
    }
    if (!items.length) return { source: 'COREB (veille REB)', auto: true, status: 'failed', what: `Échec d'extraction sur la page Veille REB de la COREB — aucun lien PDF de veille trouvé (${(html.match(/\.pdf/gi) || []).length} lien(s) PDF sur la page, ${html.length} caractères reçus).` };
    items.sort((a, b) => b.date - a.date);
    const latest = items[0];
    // Accepte une Date OU une chaîne déjà formatée : quand la veille n'est pas nouvelle, les
    // signaux sont relus depuis donnees.json avec des dates en texte — l'ancien fmt plantait
    // (« d.getDate is not a function »), ce qui bloquait la COREB depuis le 13/10.
    const fmt = (d) => (d instanceof Date && !isNaN(d))
      ? `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`
      : (typeof d === 'string' ? d : null);
    const prev = data.corebVeille || {};
    const isNew = prev.url !== latest.url;

    let mentions = isNew ? [] : (prev.mentions || []);
    let signals = isNew ? [] : (prev.signals || []);
    let pdfOk = !isNew && prev.pdfOk;
    const applied = [];
    if (isNew) {
      try {
        const text = await fetchPdfText(latest.url, { keepLines: true });
        if (text.replace(/\s/g, '').length > 200) {
          mentions = PATHO_KW.filter(([, re]) => re.test(text)).map(([id]) => id);
          pdfOk = true;
          signals = parseCorebSignals(text, latest.date);
          const src = `COREB — ${latest.label}`;
          for (const s of signals) {
            for (const c of s.countries) {
              if (!s.pid || !c.en || c.cas == null) continue;
              // Ebola : le relevé COREB reprend l'OMS — on l'accepte via la même règle
              // « plus récent gagne », avec courbe. Autres pathogènes : pas de point de courbe.
              const ok = applyIfNewer(data, `${s.pid}|${c.en}`, c.date, String(c.cas), c.dec != null ? String(c.dec) : null,
                `${src} (${c.fr}${c.imported ? ', importé' : ''})`, { noSeries: s.pid !== 'ebola_bdb' });
              if (ok) applied.push(`${s.title.split(/\s+[–-]\s+/)[0]} ${c.fr} ${c.cas}${c.dec != null ? '/' + c.dec : ''}`);
            }
            // Pays nouvellement signalé pour ce pathogène : ajouté aux cartes au niveau 1
            // (cas sporadiques), jamais pour un cas importé — l'Autriche ne « circule » pas.
            const wm = s.pid && data.world && data.world[s.pid];
            if (wm) for (const c of s.countries) {
              if (c.en && !c.imported && wm[c.en] == null) wm[c.en] = 1;
            }
          }
        }
      } catch { /* PDF illisible : on garde au moins le lien */ }
    }

    data.corebVeille = {
      date: fmt(latest.date), label: latest.label, url: latest.url, page: url,
      recent: items.slice(0, 3).map(i => ({ label: i.label, url: i.url, date: fmt(i.date) })),
      mentions, pdfOk, fetchedAt: nowStampFR(),
      signals: signals.map(s => ({ title: s.title, pid: s.pid, countries: s.countries.map(c => ({
        fr: c.fr, en: c.en, cas: c.cas, dec: c.dec, imported: c.imported, date: c.date ? fmt(c.date) : null })) })),
    };
    const mentLabel = applied.length ? ` — chiffres intégrés : ${applied.join(' ; ')}`
      : (signals.length ? ` — ${signals.length} alertes lues, aucun chiffre plus récent que l'existant` : (pdfOk ? '' : ' (contenu du PDF non lu, lien seul)'));
    return { source: 'COREB (veille REB)', auto: true, status: isNew ? 'updated' : 'checked', what: isNew
      ? `Nouvelle veille COREB détectée : ${latest.label}${mentLabel}.`
      : `COREB vérifiée — dernière veille toujours celle du ${fmt(latest.date)}.` };
  } catch (err) {
    return { source: 'COREB (veille REB)', auto: true, status: 'failed', what: `Échec de connexion à la COREB (${err.message || err}).` };
  }
}

async function checkArsMpoxReunion(data) {
  const url = 'https://www.lareunion.ars.sante.fr/variole-b-mpox-situation-la-reunion-vigilance-aux-voyageurs';
  const MOIS = { janvier:1, 'février':2, fevrier:2, mars:3, avril:4, mai:5, juin:6, juillet:7, 'août':8, aout:8, septembre:9, octobre:10, novembre:11, 'décembre':12, decembre:12 };
  try {
    const r = await fetchWithTimeout(url, TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = stripTags(await r.text());
    // "28 cas de Mpox sont recensés depuis 2026" (l'ARS écrit parfois "recencés")
    const m = text.match(/(\d{1,5})\s+cas\s+de\s+[Mm]pox\s+(?:sont|ont\s+été)\s+recen[cçs][ée]s/i)
      || text.match(/(\d{1,5})\s+cas\s+de\s+[Mm]pox\s+(?:ont\s+été\s+)?(?:rapport[ée]s|identifi[ée]s|confirm[ée]s)/i);
    if (!m) return { source: 'ARS La Réunion (mpox)', auto: true, status: 'failed', what: `Échec d'extraction sur la page mpox de l'ARS La Réunion — motif non trouvé.` };

    const dM = text.match(/[Mm]is\s+à\s+jour\s+le\s+(\d{1,2})\s+([a-zéûôùàè]+)\s+(\d{4})/i)
      || text.match(/[Pp]ublié\s+le\s+(\d{1,2})\s+([a-zéûôùàè]+)\s+(\d{4})/i);
    const d = (dM && MOIS[dM[2].toLowerCase()]) ? new Date(+dM[3], MOIS[dM[2].toLowerCase()] - 1, +dM[1]) : null;
    if (!d) return { source: 'ARS La Réunion (mpox)', auto: true, status: 'checked', what: `ARS La Réunion : ${m[1]} cas de mpox lus sur la page, mais aucune date de mise à jour lisible — chiffre non publié (vérification manuelle).` };

    const applied = applyIfNewer(data, 'mpox|La Réunion', d, m[1], null, `ARS La Réunion (auto) — ${dM[0].replace(/^.*?le\s+/i, '')}`);
    return { source: 'ARS La Réunion (mpox)', auto: true, status: applied ? 'updated' : 'checked', what: applied
      ? `Mpox / La Réunion mis à jour via l'ARS : ${m[1]} cas cumulés.`
      : `ARS La Réunion vérifiée pour le mpox — valeur déjà publiée toujours la plus récente.` };
  } catch (err) {
    return { source: 'ARS La Réunion (mpox)', auto: true, status: 'failed', what: `Échec de connexion à l'ARS La Réunion (${err.message || err}).` };
  }
}

async function checkArboReunion(data) {
  const year = new Date().getFullYear();
  try {
    const { rows, mapping } = await fetchArboviroses({ pathologies: ['dengue', 'chikungunya'], region: 'La Réunion', yearFrom: year });
    if (!mapping.date || !mapping.cas) {
      return { source: 'Odissé (SpF)', auto: true, status: 'failed', what: `Auto-mapping des champs Odissé incomplet (colonnes date/cas non détectées) — arboviroses Réunion à saisir manuellement.` };
    }
    const isAuto = (s) => !mapping.statut || /autochtone/i.test(String(s || ''));
    const sumFor = (needle) => rows
      .filter(r => (r.pathologie || '').toLowerCase().includes(needle) && isAuto(r.statut))
      .reduce((a, r) => a + (Number(r.cas) || 0), 0);
    const items = [
      { key: 'dengue|La Réunion', pid: 'dengue', label: 'dengue', n: sumFor('dengue') },
      { key: 'chikv|La Réunion', pid: 'chikv', label: 'chikungunya', n: sumFor('chik') },
    ];
    const dd = String(new Date().getDate()).padStart(2, '0');
    const mm = String(new Date().getMonth() + 1).padStart(2, '0');
    const stampFR = `${dd}/${mm}/${year}`;
    const changed = [];
    for (const it of items) {
      if (it.n <= 0) continue;
      const prev = data.cases[it.key] ? String(data.cases[it.key].cas).replace(/[^\d]/g, '') : null;
      if (String(it.n) !== prev) {
        data.cases[it.key] = { cas: String(it.n), dec: null, date: stampFR, source: 'Odissé / SpF (DO arboviroses)' };
        pushSeriesPoint(data, it.pid, `${dd}/${mm}`, it.n, 0);
        changed.push(`${it.label} ${it.n}`);
      }
    }
    return { source: 'Odissé (SpF)', auto: true, status: changed.length ? 'updated' : 'checked', what: changed.length
      ? `Arboviroses Réunion mises à jour via Odissé/SpF : ${changed.join(', ')} cas autochtones cumulés ${year}.`
      : `Odissé/SpF interrogé — cas arboviroses Réunion inchangés depuis le dernier relevé.` };
  } catch (err) {
    return { source: 'Odissé (SpF)', auto: true, status: 'failed', what: `Odissé/SpF inaccessible (${err.message || err}).` };
  }
}

// ── Source 8 : Alertes épidémies OI / Afrique de l'Est — API ReliefWeb ──────────
// Couche "signal précoce" (endpoint /disasters, type Epidemic), JSON structuré pour
// toute la zone de veille. La liste est stockée dans data.reliefweb pour affichage.
// ⚠️ Depuis 11/2025 l'appname ReliefWeb doit être PRÉ-APPROUVÉ : tant que APPNAME
// (dans reliefweb.js) n'est pas renseigné avec un nom approuvé, l'API refuse —
// l'échec est tracé, jamais bloquant.
// ── Peste : extraction commune OMS / UKHSA ─────────────────────────────────────────────
// Ne retient que les cas CONFIRMÉS. Une phrase qui annonce « N confirmed, probable and
// suspected cases » ne correspond pas au motif (le nombre doit précéder directement
// « confirmed … cases »). Si la phrase retenue parle aussi de cas suspects/probables, les
// décès sont ignorés : on ne sait pas s'ils portent sur les seuls confirmés.
function extractPlagueConfirmed(text, fallbackDate) {
  const N = '(\\d{1,3}(?:[ ,]\\d{3})+|\\d+|' + Object.keys(EN_NUM).join('|') + ')';
  const toN = (x) => { const k = String(x).toLowerCase(); return EN_NUM[k] ?? (+k.replace(/[ ,]/g, '') || null); };
  const D = '(\\d{1,2}\\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)(?:\\s+\\d{4})?)';
  const sentences = text.replace(/\s+/g, ' ').split(/(?<=[.;])\s+(?=[A-Z])/);
  let best = null;
  for (const sRaw of sentences) {
    const s = sRaw.trim();
    const m = s.match(new RegExp(`${N}\\s+(?:laboratory[- ])?confirmed\\s+(?:human\\s+)?(?:pneumonic\\s+|bubonic\\s+)?(?:plague\\s+)?cases?\\b(?:,?\\s+(?:including|with)\\s+${N}\\s+(?:related\\s+)?deaths?)?`, 'i'));
    if (!m) continue;
    const cas = toN(m[1]);
    if (!cas) continue;
    const mixed = /suspect|probable/i.test(s);
    const dec = (!mixed && m[2]) ? toN(m[2]) : null;
    // Date de fin de période : « Between 20 July and 18 November 2026 », « As of 18 November 2026 »
    let d = null, period = null;
    const pm = s.match(new RegExp(`(?:Between|From)\\s+${D}\\s+(?:and|to|through)\\s+${D}`, 'i'));
    const am = s.match(new RegExp(`(?:As of|Up to|By)\\s+${D}`, 'i'));
    const pick = pm ? pm[2] : (am ? am[1] : null);
    if (pick) {
      const dm = pick.match(/(\d{1,2})\s+(\w+)(?:\s+(\d{4}))?/);
      const yr = dm[3] ? +dm[3] : (fallbackDate || new Date()).getFullYear();
      d = new Date(yr, EN_MONTH[dm[2].toLowerCase()] - 1, +dm[1]);
      if (fallbackDate && d > fallbackDate) d = fallbackDate;
      const FRM = { january:'janvier', february:'février', march:'mars', april:'avril', may:'mai', june:'juin', july:'juillet', august:'août', september:'septembre', october:'octobre', november:'novembre', december:'décembre' };
      const fr = (x) => x.replace(/[A-Za-z]+/, (w) => FRM[w.toLowerCase()] || w);
      if (pm) period = `du ${fr(pm[1])} au ${fr(pm[2])}`;
    }
    if (!d) d = fallbackDate;
    if (!d) continue;
    const districts = (s.match(/(?:across|in)\s+(\d+)\s+districts?/i) || [])[1] || null;
    // Le plus grand cumul gagne (un résumé peut citer un sous-groupe : « 4 confirmed cases in X district »)
    if (!best || cas > best.cas) best = { cas, dec, date: d, period, districts, mixed, sentence: s };
  }
  return best;
}
const PLAGUE_COUNTRY = (label) => whoCountryEN(String(label || '').replace(/^.*?[–-]\s*/, '').split(/,|\s+and\s+/)[0] || '');

// ── Source : OMS — bulletins DON consacrés à la peste ─────────────────────────────────
async function checkWHOPlague(data) {
  const apiUrl = 'https://www.who.int/api/news/outbreaks?%24orderby=PublicationDate%20desc&%24top=40&%24format=json';
  const docs = [...(data._whoPlagueDons || [])];
  delete data._whoPlagueDons;
  let apiErr = null;
  try {
    const r = await fetchWithTimeout(apiUrl, TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const payload = await r.json();
    const items = Array.isArray(payload) ? payload : (payload && payload.value) || [];
    for (const it of items) {
      if (!/plague/i.test(it.Title || '')) continue;
      const id = it.DonId || it.UrlName || it.Title;
      if (docs.some(x => x.id === id)) continue;
      docs.push({ id, title: it.Title, text: stripTags(Object.values(it).filter(v => typeof v === 'string').join(' . ')),
        pub: it.PublicationDate ? new Date(it.PublicationDate) : null });
    }
  } catch (err) { apiErr = err.message || String(err); }
  const done = [], seen = [];
  for (const doc of docs) {
    const pdm = !doc.pub && doc.text.match(/(\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4})/);
    const pub = doc.pub || (pdm ? parseEnDate(pdm[1]) : null);
    if (pub && (Date.now() - pub) / 864e5 > 120) continue; // bulletins anciens : ignorés
    const en = PLAGUE_COUNTRY(doc.title);
    if (!en) continue;
    seen.push(`« ${doc.title} »`);
    const f = extractPlagueConfirmed(doc.text, pub);
    if (!f) continue;
    const pneumo = /pneumonic/i.test(doc.text) ? ', forme pulmonaire mentionnée' : '';
    const label = `OMS ${doc.id} (auto) — ${f.cas} cas confirmés${f.dec != null ? `, ${f.dec} décès` : ''}${f.period ? `, ${f.period}` : ''}${pneumo}`;
    if (applyIfNewer(data, `plague|${en}`, f.date, String(f.cas), f.dec != null ? String(f.dec) : null, label, { noSeries: en !== 'Madagascar' }))
      done.push(`${en} ${f.cas}${f.dec != null ? '/' + f.dec : ''}${pneumo}`);
  }
  if (apiErr && !docs.length) return { source: 'OMS (peste)', auto: true, status: 'failed', what: `API OMS inaccessible pour la peste (${apiErr}).` };
  if (done.length) return { source: 'OMS (peste)', auto: true, status: 'updated', what: `Peste mise à jour via l'OMS : ${done.join(' ; ')} (cas confirmés uniquement).` };
  return { source: 'OMS (peste)', auto: true, status: 'checked', what: seen.length
    ? `Bulletin(s) OMS peste lu(s) (${seen.join(', ')}) — pas de cumul de cas confirmés plus récent que la valeur publiée.`
    : `Aucun bulletin OMS sur la peste dans les 40 derniers DON ni parmi les DON sondés.` };
}

// ── Source : UKHSA — « Outbreaks under monitoring » (hebdomadaire) ──────────────────────
// Page GOV.UK par semaine épidémiologique, un tableau par événement (Disease or pathogen /
// Location / Status / Reporting date / Summary). On lit les 3 dernières semaines publiées et
// on retient, pour la peste, le bilan cumulé de cas confirmés le plus récent.
const UKHSA_PATHO = [['plague', /plague|Yersinia pestis/i]];
async function checkUKHSA(data) {
  const now = new Date();
  const years = now.getMonth() === 0 ? [now.getFullYear(), now.getFullYear() - 1] : [now.getFullYear()];
  try {
    const weeks = [];
    for (const y of years) {
      const idxUrl = `https://www.gov.uk/government/publications/outbreaks-under-monitoring-in-${y}`;
      const r = await fetchWithTimeout(idxUrl, TIMEOUT_MS);
      if (!r.ok) { if (y === years[0]) throw new Error(`HTTP ${r.status} sur la page d'index ${y}`); continue; }
      const html = await r.text();
      for (const m of html.matchAll(/href="(\/government\/publications\/outbreaks-under-monitoring-in-\d{4}\/outbreaks-under-monitoring-week-(\d{1,2})-[^"#?]+)"/gi)) {
        const url = 'https://www.gov.uk' + m[1];
        if (!weeks.some(w => w.url === url)) weeks.push({ url, y, wk: +m[2] });
      }
    }
    if (!weeks.length) return { source: 'UKHSA', auto: true, status: 'failed', what: `UKHSA : aucun lien de semaine trouvé sur la page d'index (structure modifiée) — vérification manuelle recommandée.` };
    weeks.sort((a, b) => (b.y - a.y) || (b.wk - a.wk));
    const done = [], signals = [];
    for (const w of weeks.slice(0, 3)) {
      const r = await fetchWithTimeout(w.url, TIMEOUT_MS);
      if (!r.ok) continue;
      const html = await r.text();
      const endM = stripTags(html).match(/week ending\s+(\d{1,2}\s+\w+\s+\d{4})/i);
      const weekEnd = endM ? parseEnDate(endM[1]) : null;
      for (const tm of html.matchAll(/<table[\s\S]*?<\/table>/gi)) {
        const t = stripTags(tm[0]);
        const f = (k, next) => (t.match(new RegExp(`${k}\\s+(.+?)\\s+(?:${next})`, 'i')) || [])[1] || '';
        const disease = f('Disease or pathogen', 'Location');
        const pid = (UKHSA_PATHO.find(([, re]) => re.test(disease)) || [null])[0];
        if (!pid) continue;
        const loc = f('Location', 'Status');
        const summary = (t.match(/Summary\s+(.+?)(?:\s+Further information|$)/i) || [])[1] || '';
        const rep = parseEnDate(f('Reporting date', 'Summary')) || weekEnd || new Date();
        const en = whoCountryEN(loc);
        const viaMedia = /media reported|media report/i.test(summary);
        const pneumo = /pneumonic/i.test(disease + ' ' + summary);
        const x = extractPlagueConfirmed(summary, weekEnd && weekEnd > rep ? weekEnd : rep);
        if (!x) { signals.push(`${en} (S${w.wk}${pneumo ? ', pulmonaire' : ''}) : ${summary.split(/(?<=\.)\s/)[0].slice(0, 160)}`); continue; }
        const label = `UKHSA Outbreaks under monitoring S${w.wk}${viaMedia ? ' (relai presse)' : ''} — ${x.cas} cas confirmés`
          + `${x.dec != null ? `, ${x.dec} décès` : ''}${x.districts ? `, ${x.districts} districts` : ''}${x.period ? `, ${x.period}` : ''}${pneumo ? ', forme pulmonaire signalée' : ''}`;
        if (applyIfNewer(data, `${pid}|${en}`, x.date, String(x.cas), x.dec != null ? String(x.dec) : null, label, { noSeries: en !== 'Madagascar' }))
          done.push(`peste ${en} ${x.cas}${x.dec != null ? '/' + x.dec : ''} (S${w.wk}${viaMedia ? ', relai presse' : ''}${pneumo ? ', pulmonaire' : ''})`);
        else signals.push(`${en} S${w.wk} : ${x.cas} confirmés — déjà publié ou plus ancien`);
      }
    }
    if (done.length) return { source: 'UKHSA', auto: true, status: 'updated', what: `Mis à jour via l'UKHSA (source de second rang) : ${done.join(' ; ')}.` };
    return { source: 'UKHSA', auto: true, status: 'checked', what: signals.length
      ? `UKHSA lu (semaines ${weeks.slice(0, 3).map(w => w.wk).join(', ')}) — ${signals.join(' ; ')}.`
      : `UKHSA lu (semaines ${weeks.slice(0, 3).map(w => w.wk).join(', ')}) — aucun événement peste.` };
  } catch (err) {
    return { source: 'UKHSA', auto: true, status: 'failed', what: `UKHSA inaccessible (${err.message || err}).` };
  }
}

async function checkReliefWeb(data) {
  try {
    const eps = await fetchEpidemics({ limit: 30 });
    data.reliefweb = { fetchedAt: nowStampFR(), alerts: eps.slice(0, 20) };
    return { source: 'ReliefWeb', auto: true, status: eps.length ? 'updated' : 'checked', what: eps.length
      ? `${eps.length} alerte(s) épidémie active(s) recensée(s) dans la zone (ReliefWeb).`
      : `ReliefWeb interrogé — aucune alerte épidémie active dans la zone de veille.` };
  } catch (err) {
    return { source: 'ReliefWeb', auto: true, status: 'failed', what: `ReliefWeb inaccessible (${err.message || err}). Rappel : appname à faire pré-approuver puis à renseigner dans reliefweb.js.` };
  }
}

// ── Dérivation finale : propage les chiffres collectés vers TOUT le tableau de bord ─
// Le moteur écrit ses relevés dans data.cases / data.epiSeries. Cette étape reporte
// ces nombres dans les structures que lisent les onglets (alerts, synth) et recalcule
// les indicateurs de la page d'accueil (data.kpi). Les NIVEAUX de gravité des cartes
// (data.regional / data.world) restent éditoriaux : ils ne se déduisent pas d'un simple
// comptage et ne sont donc pas touchés ici.
// Fait correspondre le nom d'une source dans data.sources[] au libellé renvoyé par son
// check ; sert à resynchroniser data.sources[].last (jusqu'ici jamais mis à jour) avec la
// date réelle du dernier passage réussi, pour que les pastilles "à jour / à réactualiser"
// reflètent l'activité réelle du moteur plutôt qu'une date saisie une fois pour toutes.
const SOURCE_NAME_MAP = {
  'CDC': 'CDC — Situation Summary',
  'OMS': 'OMS — Disease Outbreak News',
  'ECDC': 'ECDC — page de suivi Ebola RDC/Ouganda',
  'Africa CDC': 'Africa CDC',
  'ESCMID': 'ESCMID Epi Alert',
  'Odissé (SpF)': 'Odissé — Santé publique France (API JSON)',
  'ReliefWeb': 'ReliefWeb (API JSON)',
  'SpF Océan Indien (bulletin)': 'Santé publique France — Bulletin Océan Indien (La Réunion)',
  'ARS La Réunion (mpox)': 'ARS La Réunion — page mpox',
  'COREB (veille REB)': 'COREB — Veille épidémiologique REB',
  'UKHSA': 'UKHSA — Outbreaks under monitoring',
};

// ── Niveaux de gravité automatiques (cartes, alertes, foyers actifs) ─────────────
// Règles validées par l'équipe REB RUN (07/10/2026), appliquées UNIQUEMENT aux couples
// pathogène/pays qui ont un relevé chiffré dans data.cases. Les autres niveaux (postures de
// vigilance sans cas, ex. Ebola à La Réunion ; estimations « ≈ 22 000 ») restent éditoriaux.
//   4 Urgence      : nouveaux décès dans les 30 derniers jours
//   3 Alerte       : nouveaux cas autochtones dans les 30 derniers jours
//   2 Vigilance    : dernier mouvement il y a 31 à 60 jours
//   1 Surveillance : épidémie déclarée terminée, cas importés seulement, ou rien depuis > 60 j
// Un niveau ne baisse donc qu'après 30 jours sans évolution des chiffres. L'état (dernières
// valeurs vues, date du dernier mouvement) est conservé dans data._levelState.
const LEVEL_MANUAL = new Set(['plague']);
const LEVEL_LBL = ['Aucun signal', 'Surveillance', 'Vigilance', 'Alerte', 'Urgence'];
// Nom affiché des zones dans les fiches d'alerte et la synthèse
const ZONE_FR = { 'Dem. Rep. Congo': 'RDC', 'Uganda': 'Ouganda', 'Kenya': 'Kenya', 'Nigeria': 'Nigéria', 'Tanzania': 'Tanzanie',
  'Rwanda': 'Rwanda', 'Burundi': 'Burundi', 'S. Sudan': 'Soudan du Sud', 'Zambia': 'Zambie', 'Ethiopia': 'Éthiopie',
  'Central African Rep.': 'Centrafrique', 'Congo': 'Congo', 'Cameroon': 'Cameroun', 'South Africa': 'Afrique du Sud',
  'France': 'France', 'Germany': 'Allemagne', 'Belgium': 'Belgique', 'Italy': 'Italie', 'Spain': 'Espagne',
  'United Kingdom': 'Royaume-Uni', 'United States of America': 'États-Unis', 'Comoros': 'Comores', 'Madagascar': 'Madagascar',
  'Mozambique': 'Mozambique', 'Iran': 'Iran', 'Turkey': 'Turquie', 'Austria': 'Autriche' };
const EN_TO_REGIONAL = {
  'Dem. Rep. Congo': 'RDC', 'Uganda': 'Ouganda', 'Comoros': 'Comores', 'Tanzania': 'Tanzanie',
  'Mauritius': 'Maurice', 'Madagascar': 'Madagascar', 'La Réunion': 'La Réunion', 'Mayotte': 'Mayotte',
  'Mozambique': 'Mozambique', 'Seychelles': 'Seychelles', 'Kenya': 'Kenya', 'Rwanda': 'Rwanda', 'Burundi': 'Burundi',
  'Malawi': 'Malawi', 'Zambia': 'Zambie', 'Zimbabwe': 'Zimbabwe', 'South Africa': 'Afrique du Sud',
};
// Une seule valeur par pays et pathogène : la carte régionale (zones OI / Afrique de l'Est) fait
// référence ; la carte mondiale et les fiches d'alerte s'y alignent. Une zone absente de la carte
// régionale reprend la valeur mondiale. Avant, la peste à Madagascar était à 2 en régional et à 3
// en mondial, le mpox RDC à 1 sur la fiche et à 3 sur les cartes.
function syncLevels(data) {
  const R = data.regional || {}, W = data.world || {};
  const pids = new Set([...Object.keys(R), ...Object.keys(W)]);
  for (const pid of pids) {
    for (const [en, fr] of Object.entries(EN_TO_REGIONAL)) {
      const r = R[pid] && R[pid][fr], w = W[pid] && W[pid][en];
      if (r != null) { if (w !== r && (W[pid] || r > 0)) (W[pid] = W[pid] || {})[en] = r; }
      else if (w != null) (R[pid] = R[pid] || {})[fr] = w;
    }
  }
  const FR_TO_EN = Object.fromEntries(Object.entries(EN_TO_REGIONAL).map(([en, fr]) => [fr, en]));
  for (const al of (data.alerts || [])) {
    const pid = PATHO_OF_ALERT(al);
    if (!pid) continue;
    for (const z of (al.zones || [])) {
      const en = FR_TO_EN[z.zone] || Object.keys(ZONE_FR).find(k => ZONE_FR[k] === z.zone) || z.zone;
      const fr = EN_TO_REGIONAL[en];
      const lv = fr && R[pid] && R[pid][fr] != null ? R[pid][fr] : (W[pid] && W[pid][en]);
      if (lv != null) z.l = lv;
    }
    if ((al.zones || []).length) al.lvl = Math.max(...al.zones.map(z => z.l || 0));
  }
}
function autoLevels(data, stamp) {
  const today = new Date();
  const days = (d) => d ? Math.floor((today - d) / 864e5) : Infinity;
  const isNum = (v) => v != null && /^\d+$/.test(String(v).replace(/[\s\u00a0]/g, ''));
  const n = (v) => isNum(v) ? +String(v).replace(/[\s\u00a0]/g, '') : null;
  const st = data._levelState = data._levelState || {};
  const changes = [];

  for (const [key, rec] of Object.entries(data.cases || {})) {
    if (!rec || !isNum(rec.cas)) continue;
    const [pid, en] = key.split('|');
    const cas = n(rec.cas), dec = n(rec.dec) || 0;
    const recDate = parseFrDate(rec.date);
    const ended = /termin[ée]e|fin d.[ée]pid[ée]mie/i.test(rec.source || '');
    const importedOnly = /import[ée]/i.test(rec.source || '') && !/autochtone|secondaire|transmission locale/i.test(rec.source || '');

    let s = st[key];
    if (!s) {
      // Première fois : la série (si elle existe) dit si les décès montaient dans les 30 j
      // précédant le relevé ; sinon on considère le relevé lui-même comme le dernier mouvement.
      let decRiseAt = null;
      const ser = (data.epiSeries || {})[pid];
      if (Array.isArray(ser) && ser.length > 1) {
        const yr = recDate ? recDate.getFullYear() : today.getFullYear();
        const pts = ser.map(p => ({ d: parseFrDate(`${p.date}/${yr}`), dec: p.dec })).filter(p => p.d);
        const last = pts[pts.length - 1];
        const ref = pts.filter(p => last && (last.d - p.d) / 864e5 >= 30).pop() || pts[0];
        if (last && ref && last.dec > ref.dec) decRiseAt = rec.date;
      }
      s = st[key] = { cas, dec, casRiseAt: rec.date, decRiseAt };
    } else {
      if (cas > s.cas) s.casRiseAt = rec.date;
      if (dec > s.dec) s.decRiseAt = rec.date;
      s.cas = cas; s.dec = dec;
    }

    // Historique court des relevés (pour mesurer une hausse sur 30 jours)
    const autM = (rec.source || '').match(/(\d+)\s+(?:cas\s+)?autochtones/i);
    const aut = autM ? +autM[1] : null;
    s.hist = s.hist || [];
    const lastH = s.hist[s.hist.length - 1];
    if (!lastH || lastH.date !== rec.date) s.hist.push({ date: rec.date, cas, aut });
    if (s.hist.length > 12) s.hist = s.hist.slice(-12);

    const dCas = days(parseFrDate(s.casRiseAt)), dDec = days(parseFrDate(s.decRiseAt));
    let lvl, why;
    // La Réunion / Mayotte : les bulletins publient des CUMULS annuels, qui montent toute l'année
    // pour une maladie endémique. On juge donc l'ampleur de la hausse sur 30 jours :
    //   Alerte si ≥ 15 % du cumul OU ≥ 20 cas ; Vigilance si hausse plus faible ; sinon Surveillance.
    // Mpox : seuls les cas autochtones comptent (les cas importés ne témoignent pas d'une circulation).
    const isReunionCumul = en === 'La Réunion' || en === 'Mayotte';
    // Ordre de priorité des référentiels (validé 07/10/2026) :
    //   1. épidémie déclarée terminée → Surveillance
    //   2. La Réunion, dengue/chik : phase ORSEC arboviroses citée dans le bulletin SpF (≤ 60 j)
    //   3. ailleurs : niveau de risque NATIONAL du dernier DON OMS sur ce pays (≤ 90 j)
    //   4. à défaut : règle temporelle REB RUN ci-dessous
    const orsec = isReunionCumul && (pid === 'dengue' || pid === 'chikv') && data.orsecPhase && data.orsecPhase[pid];
    const orsecOk = orsec && orsec.lvl && days(parseFrDate(orsec.date)) <= 60;
    const who = !isReunionCumul && data.whoRisk && data.whoRisk[key];
    const whoOk = who && who.lvl && days(parseFrDate(who.date)) <= 90;
    let basis = 'Règle REB RUN';
    // Pathogènes à niveau manuel (peste) : seul un avis OMS récent ou une fin d'épidémie le modifie.
    if (LEVEL_MANUAL.has(pid) && !whoOk && !ended) {
      (data._levelBasis = data._levelBasis || {})[key] = { basis: 'Niveau manuel', why: 'peste : niveau fixé par l’équipe REB (chiffres mis à jour automatiquement)' };
      continue;
    }
    if (ended) { lvl = 1; why = 'épidémie déclarée terminée'; }
    else if (orsecOk) { lvl = orsec.lvl; why = `phase ORSEC « ${orsec.raw} », bulletin SpF du ${orsec.date}`; basis = 'Phase ORSEC (ARS)'; }
    else if (whoOk) { lvl = who.lvl; why = `risque ${who.scope} « ${who.label} » selon l'OMS, ${who.don} du ${who.date}`; basis = 'Risque OMS'; }
    else if (isReunionCumul) {
      const val = (h) => pid === 'mpox' ? h.aut : h.cas;
      const pts = s.hist.filter(h => val(h) != null && parseFrDate(h.date));
      const cur = pts[pts.length - 1];
      const limit = new Date(today - 30 * 864e5);
      const base = pts.filter(h => parseFrDate(h.date) <= limit).pop() || pts[0];
      const inc = (cur && base) ? val(cur) - val(base) : 0;
      const ref = cur ? val(cur) : 0;
      const label = pid === 'mpox' ? 'cas autochtones' : 'cas';
      if (inc > 0 && (inc >= 20 || (ref > 0 && inc / ref >= 0.15))) { lvl = 3; why = `+${inc} ${label} sur 30 j (${Math.round(inc / (ref || 1) * 100)} % du cumul)`; }
      else if (inc > 0) { lvl = 2; why = `+${inc} ${label} sur 30 j, hausse modérée`; }
      else { lvl = 1; why = `pas de nouveau ${pid === 'mpox' ? 'cas autochtone' : 'cas'} sur 30 j`; }
    }
    else if (ended)         { lvl = 1; why = 'épidémie déclarée terminée'; }
    else if (importedOnly)  { lvl = 1; why = 'cas importés uniquement'; }
    else if (dDec <= 30)    { lvl = 4; why = `nouveaux décès il y a ${dDec} j`; }
    else if (dCas <= 30)    { lvl = 3; why = `nouveaux cas il y a ${dCas} j`; }
    else if (dCas <= 60)    { lvl = 2; why = `dernier mouvement il y a ${dCas} j`; }
    else                    { lvl = 1; why = `aucune évolution depuis ${dCas === Infinity ? 'longtemps' : dCas + ' j'}`; }

    applyLvl(pid, en, lvl, why, basis);
  }

  // Pays couverts par un DON OMS récent mais sans relevé chiffré (ex. FHCC Irak) : le niveau OMS
  // s'applique seul, à condition que le pays figure déjà sur la carte de ce pathogène.
  for (const [key, w] of Object.entries(data.whoRisk || {})) {
    const rec = (data.cases || {})[key];
    if (rec && isNum(rec.cas)) continue;
    if (!w.lvl || days(parseFrDate(w.date)) > 90) continue;
    const [pid, en] = key.split('|');
    if (!(data.world && data.world[pid] && data.world[pid][en] != null)) continue;
    applyLvl(pid, en, w.lvl, `risque ${w.scope} « ${w.label} » selon l'OMS, ${w.don} du ${w.date}`, 'Risque OMS');
  }

  function applyLvl(pid, en, lvl, why, basis) {
    const fr = EN_TO_REGIONAL[en];
    const targets = [];
    if (data.world && data.world[pid]) targets.push([data.world[pid], en]);
    if (fr && data.regional && data.regional[pid]) targets.push([data.regional[pid], fr]);
    let before = null;
    for (const [map, k] of targets) {
      if (before == null && map[k] != null) before = map[k];
      map[k] = lvl;
    }
    for (const al of (data.alerts || [])) {
      if ((PATHO_OF_ALERT(al)) !== pid) continue;
      const z = (al.zones || []).find(z => z.zone === fr || z.zone === en || z.zone === ZONE_FR[en]);
      if (z) { if (before == null) before = z.l; z.l = lvl; z.basis = basis; z.basisWhy = why; }
    }
    (data._levelBasis = data._levelBasis || {})[`${pid}|${en}`] = { basis, why };
    if (before != null && before !== lvl) {
      changes.push({ date: stamp, auto: true, status: 'updated', src: 'Niveaux automatiques',
        what: `${pid} · ${fr || en} : ${LEVEL_LBL[before]} → ${LEVEL_LBL[lvl]} — ${basis} (${why}).` });
    }
  }
  // Niveau d'une alerte = niveau de sa zone la plus touchée
  for (const al of (data.alerts || [])) {
    if (al.zones && al.zones.length) al.lvl = Math.max(...al.zones.map(z => z.l || 0));
  }
  return changes;
}
const ALERT_PID = [
  ['ebola_bdb', /Ebola/i], ['mpox', /Mpox/i], ['cholera', /Chol[ée]ra/i], ['dengue', /Dengue/i],
  ['chikv', /Chikungunya/i], ['lepto', /Leptospirose/i], ['plague', /Peste/i], ['lassa', /Lassa/i],
  ['cchf', /FHCC|Crim[ée]e/i], ['rvf', /Rift/i], ['marburg', /Marburg/i], ['mers', /MERS/i],
];
function PATHO_OF_ALERT(al) { return al.id || (ALERT_PID.find(([, re]) => re.test(al.name || '')) || [null])[0]; }

function deriveDashboard(data, checkLogs = []) {
  const num = (v) => v == null ? null : (+String(v).replace(/[^\d]/g, '') || 0);
  // caseKey (pathogen|zoneEN) -> ligne à mettre à jour dans alerts et synth
  const MAP = {
    'ebola_bdb|Dem. Rep. Congo': { alert: 'Ebola Bundibugyo', synth: 'Ebola Bundibugyo', zone: 'RDC' },
    'ebola_bdb|Uganda':          { alert: 'Ebola Bundibugyo', synth: 'Ebola Bundibugyo', zone: 'Ouganda' },
    'dengue|La Réunion':         { alert: 'Dengue',           synth: 'Dengue (La Réunion)', zone: 'La Réunion' },
    'chikv|La Réunion':          { alert: 'Chikungunya',      synth: 'Chikungunya (La Réunion)', zone: 'La Réunion' },
    'lepto|La Réunion':          { alert: 'Leptospirose',     synth: 'Leptospirose (La Réunion)', zone: 'La Réunion' },
    'mpox|La Réunion':           { alert: 'Mpox (clade Ib)',  synth: 'Mpox (La Réunion)', zone: 'La Réunion' },
  };
  // Nouveaux pays : tout relevé chiffré « pathogène|pays » dont le pathogène a une fiche d'alerte
  // y est ajouté automatiquement (zone + ligne de synthèse). Avant, la liste était figée à
  // RDC/Ouganda : le Kenya et le Nigéria (octobre 2026) n'apparaissaient nulle part.
  for (const key of Object.keys(data.cases || {})) {
    if (MAP[key]) continue;
    const [pid, en] = key.split('|');
    if (en === 'La Réunion' || en === 'Mayotte') continue;
    const al = (data.alerts || []).find(a => PATHO_OF_ALERT(a) === pid);
    // Uniquement un relevé chiffré exact (pas « ≈ 6 M », « centaines/an ») : sinon la Dengue
    // Brésil (« ≈ 6 M » lu comme 6) entrait dans l'alerte régionale et ses 3 000 décès dans le KPI.
    const strict = (v) => /^\d+$/.test(String(v ?? '').replace(/[\u00a0\s]/g, ''));
    if (!al || !strict(data.cases[key].cas)) continue;
    const zone = ZONE_FR[en] || en;
    MAP[key] = { alert: al.name, synth: al.name, zone };
    if (!(al.zones || []).some(z => z.zone === zone)) (al.zones = al.zones || []).push({ zone, l: 1, cas: null, dec: null });
    const sy = (data.synth || []).find(s => s.name === al.name);
    if (sy && !(sy.rows || []).some(r => r.zone === zone)) {
      const ti = sy.rows.findIndex(r => r.total);
      sy.rows.splice(ti < 0 ? sy.rows.length : ti, 0, { zone, conf: null, dec: null });
    }
  }
  for (const [key, m] of Object.entries(MAP)) {
    const rec = data.cases && data.cases[key];
    if (!rec) continue;
    const cas = num(rec.cas), dec = num(rec.dec);
    const al = (data.alerts || []).find(a => a.name === m.alert);
    if (al) {
      const z = (al.zones || []).find(z => z.zone === m.zone);
      if (z) { if (cas != null) z.cas = cas; if (dec != null) z.dec = dec; }
      // Zone absente de l'alerte (ex. mpox Réunion vs alerte « clade Ib » centrée Madagascar) :
      // on ne touche pas à sa date d'arrêt, sinon elle affiche une date sans rapport avec ses chiffres.
      // (avant : « continue » sautait aussi la mise à jour de la synthèse → Mpox Réunion figé à 29)
      if (z) {
      // Resynchronise la date "arrêté au DD/MM/YYYY" affichée dans les KPI (period)
      // avec la date réelle du relevé — sinon elle reste figée même quand les chiffres bougent.
      // ⚠️ Plusieurs zones (ex. RDC + Ouganda) partagent la même alerte/period : on ne
      // remplace QUE si la date du relevé est plus récente que celle déjà affichée, sinon
      // la zone la moins à jour écraserait la date fraîche d'une autre zone au passage suivant.
      const periodM = (al.period || '').match(/arrêté au\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
      const periodDate = periodM ? new Date(+periodM[3], +periodM[2] - 1, +periodM[1]) : null;
      if (rec.date && periodM && (!periodDate || parseFrDate(rec.date) > periodDate)) {
        al.period = al.period.replace(/arrêté au\s+\d{1,2}\/\d{1,2}\/\d{2,4}/, `arrêté au ${rec.date}`);
      }
      }
    }
    const sy = (data.synth || []).find(s => s.name === m.synth);
    if (sy) {
      const r = (sy.rows || []).find(r => r.zone === m.zone);
      if (r) { if (cas != null) r.conf = cas; if (dec != null) r.dec = dec; }
      // Date du bloc = relevé le PLUS RÉCENT de ses zones (avant : la dernière zone traitée
      // gagnait — l'Ouganda, figé au 30/06, écrasait la date fraîche de la RDC).
      if (r && rec.date && (!parseFrDate(sy.date) || parseFrDate(rec.date) > parseFrDate(sy.date))) sy.date = rec.date;
    }
  }
  // Recalcule le TOTAL du bloc Ebola (tous pays)
  const eb = (data.synth || []).find(s => s.name === 'Ebola Bundibugyo');
  if (eb) {
    const rows = eb.rows.filter(r => !r.total);
    const tc = rows.reduce((a, r) => a + (r.conf || 0), 0);
    const td = rows.reduce((a, r) => a + (r.dec || 0), 0);
    const tot = eb.rows.find(r => r.total);
    if (tot) { tot.conf = tc; tot.dec = td; }
  }
  // Indicateurs de la page d'accueil, recalculés depuis alerts
  const alerts = data.alerts || [];
  const LBL = { 0: 'Aucun signal', 1: 'Surveillance', 2: 'Veille renforcée', 3: 'Alerte', 4: 'Urgence' };
  let deces = 0, maxL = 0, maxWhat = '';
  const foyers = new Set();
  for (const a of alerts) {
    for (const z of (a.zones || [])) {
      if (z.dec) deces += z.dec;
      if ((z.l || 0) >= 3) foyers.add(z.zone);
    }
    if ((a.lvl || 0) > maxL) { maxL = a.lvl; maxWhat = a.name + ((a.zones && a.zones[0]) ? ' · ' + a.zones[0].zone : ''); }
  }
  data.kpi = {
    foyersActifs: foyers.size,
    foyersLabel: [...foyers].join(' · ') || '—',
    deces,
    pathogenesEnAlerte: alerts.length,
    pathogenesTotal: 12,
    niveauMaxLabel: LBL[maxL] || '—',
    niveauMaxWhat: maxWhat || '—',
  };

  // Tableau "Mode Mondial" / Fiche pays (data.globalTable) : jusqu'ici jamais resynchronisé,
  // il gardait des cumuls vieux de plusieurs mois (Ebola resté à 1 353 cas / 401 décès alors
  // que les relevés étaient à 6 342 / 3 072). On recalcule chaque ligne à partir des relevés
  // data.cases correspondants (clés "<id>|<pays>").
  // Garde-fou : on ne recalcule que si TOUS les relevés de ce pathogène sont des nombres
  // exploitables. Certaines lignes portent volontairement des ordres de grandeur ("≈ 22 000",
  // "> 9 millions") : additionner ce qui est chiffré en ignorant le reste donnerait un total
  // massivement sous-estimé — mieux vaut alors laisser la valeur éditoriale en place.
  const numOf = (v) => {
    if (v == null) return null;
    const s = String(v).replace(/[\u00a0\s]/g, '');
    return /^\d+$/.test(s) ? +s : null;
  };
  for (const row of (data.globalTable || [])) {
    // Ligne à estimation éditoriale (« ≈ 9 000 », « sporadique ») : on n'y touche pas. Les relevés
    // par pays (ex. Lassa Nigéria via la COREB) n'en couvrent qu'une partie — les additionner
    // remplacerait une estimation mondiale par un sous-total.
    if (/[≈~<>]|cent|mill|spor/i.test(String(row.cas || ''))) continue;
    const entries = Object.entries(data.cases || {})
      .filter(([k, v]) => k.startsWith(row.id + '|') && v && v.cas != null);
    if (!entries.length) continue;
    if (entries.some(([, v]) => numOf(v.cas) == null)) continue;
    const cas = entries.reduce((s, [, v]) => s + numOf(v.cas), 0);
    // Pays et zones recalculés aussi (le texte restait « RDC, Ouganda + cas importé en France »
    // alors que le Kenya et le Nigéria étaient touchés).
    const allRecs = Object.entries(data.cases || {}).filter(([k]) => k.startsWith(row.id + '|'));
    const nm = (k) => ZONE_FR[k.split('|')[1]] || k.split('|')[1];
    const isEnded = (v) => /termin|fin d.[ée]pid/i.test(v.source || '');
    const isImp = (v) => v.imported || (/import/i.test(v.source || '') && !/secondaire|locale|autochtone/i.test(v.source || ''));
    const local = allRecs.filter(([, v]) => !isImp(v) && !isEnded(v) && numOf(v.cas)).map(([k]) => nm(k));
    const ended = allRecs.filter(([, v]) => isEnded(v)).map(([k]) => nm(k));
    const imp = allRecs.filter(([, v]) => isImp(v)).map(([k]) => nm(k));
    if (local.length) {
      row.countries = allRecs.length;
      row.regions = [local.join(', '), ended.length ? `${ended.join(', ')} (épidémie terminée)` : '', imp.length ? `cas importés : ${imp.join(', ')}` : '']
        .filter(Boolean).join(' · ');
    }
    const dec = entries.reduce((s, [, v]) => s + (numOf(v.dec) || 0), 0);
    const latest = entries
      .map(([, v]) => v.date).filter(d => parseFrDate(d))
      .sort((a, b) => parseFrDate(b) - parseFrDate(a))[0];
    row.cas = cas.toLocaleString('fr-FR');
    if (dec > 0) row.dec = dec.toLocaleString('fr-FR');
    if (latest) {
      const srcName = (entries.map(([, v]) => v.source).find(Boolean) || '').split(/\s*[—(]/)[0].trim();
      row.source = `${srcName || 'relevés automatiques'} · ${latest}`;
    }
  }

  // Resynchronise la fraîcheur affichée des sources automatiques (data.sources[].last)
  // avec la date du jour, pour chaque check qui a réellement abouti (pas en échec).
  const today = new Date();
  const todayFR = `${String(today.getDate()).padStart(2,'0')}/${String(today.getMonth()+1).padStart(2,'0')}/${today.getFullYear()}`;
  for (const log of checkLogs) {
    if (!log || log.status === 'failed' || log.status === 'disabled') continue;
    const srcName = SOURCE_NAME_MAP[log.source];
    const entry = (data.sources || []).find(s => s.name === srcName);
    if (entry) { entry.last = todayFR; entry.auto = true; }
  }
}

// ── Corrections ponctuelles (chacune ne s'exécute qu'une fois, repérée dans data.meta) ──────
function oneOffFixes(data) {
  const logs = [];
  const stamp = nowStampFR();
  // 29/11/2026 — Faux cas Ebola au Congo (Brazzaville) : le motif pays prenait « Democratic Republic
  // of the Congo » pour « Republic of the Congo » (sigle balisé ou forme « … Congo (The) »). Aucun cas
  // n'a été signalé à Brazzaville (DON630, ECDC). On retire le relevé, sa zone d'alerte, sa ligne de
  // synthèse et son niveau sur la carte mondiale — seulement s'il vient de l'extraction automatique.
  if (!data.meta.fix_congo_20261129) {
    const rec = data.cases['ebola_bdb|Congo'];
    if (rec && /\(Congo — /.test(rec.source || '')) {
      delete data.cases['ebola_bdb|Congo'];
      if (data._levelState) delete data._levelState['ebola_bdb|Congo'];
      if (data._levelBasis) delete data._levelBasis['ebola_bdb|Congo'];
      if (data.world && data.world.ebola_bdb) delete data.world.ebola_bdb.Congo;
      for (const al of (data.alerts || [])) if (PATHO_OF_ALERT(al) === 'ebola_bdb') al.zones = (al.zones || []).filter(z => z.zone !== 'Congo');
      for (const sy of (data.synth || [])) if (/Ebola/i.test(sy.name || '')) sy.rows = (sy.rows || []).filter(r => r.zone !== 'Congo');
      logs.push({ date: stamp, auto: true, status: 'updated', src: 'Correction', what: 'Ebola : relevé « Congo (Brazzaville) » retiré — faux positif du motif pays (confusion avec la RDC) ; aucun cas signalé à Brazzaville par l’OMS ni l’ECDC.' });
    }
    data.meta.fix_congo_20261129 = true;
  }
  // 29/11/2026 — Royaume-Uni et Nigéria : cas importés (évacuation sanitaire d'un soignant depuis la
  // RDC ; cas importé au Nigéria, évacué en Suisse), pas des foyers. Ils étaient lus « cas confirmés » /
  // « transmission locale », d'où un niveau Urgence au Royaume-Uni et deux faux foyers actifs.
  if (!data.meta.fix_imported_20261129) {
    const fixes = [
      ['ebola_bdb|United Kingdom', /United Kingdom — cas confirmés/, 'United Kingdom — cas importé, évacuation sanitaire depuis la RDC'],
      ['ebola_bdb|Nigeria', /Nigeria — cas secondaires/, 'Nigeria — cas importé'],
    ];
    const done = [];
    for (const [key, re, tag] of fixes) {
      const rec = data.cases[key];
      if (!rec || !re.test(rec.source || '')) continue;
      const at = rec.source.indexOf(`(${tag.split(' — ')[0]} — `);
      if (at < 0) continue;
      rec.source = rec.source.slice(0, at) + `(${tag})`;
      if (rec.prevCas != null) { delete rec.prevCas; delete rec.prevDec; delete rec.prevDate; }
      done.push(ZONE_FR[key.split('|')[1]] || key.split('|')[1]);
    }
    if (done.length) logs.push({ date: stamp, auto: true, status: 'updated', src: 'Correction', what: `Ebola : ${done.join(' et ')} requalifié(s) en cas importé(s) (évacuation sanitaire / importation) — niveau ramené à Surveillance, retiré(s) des foyers actifs.` });
    data.meta.fix_imported_20261129 = true;
  }
  // Source UKHSA (ajoutée le 29/11/2026) : entrée créée dans l'onglet Sources si absente.
  data.sources = data.sources || [];
  if (!data.sources.some(x => x.name === 'UKHSA — Outbreaks under monitoring')) {
    const at = Math.max(0, data.sources.findIndex(x => /^OMS/.test(x.name)) + 1);
    data.sources.splice(at, 0, { name: 'UKHSA — Outbreaks under monitoring',
      url: `https://www.gov.uk/government/publications/outbreaks-under-monitoring-in-${new Date().getFullYear()}`,
      scope: 'Peste (Madagascar) · relevé hebdomadaire des événements suivis par l’agence britannique — source de second rang (relaie souvent la presse), cas confirmés uniquement',
      last: '—', auto: true });
  }
  return logs;
}

async function main() {
  const raw = await readFile(DATA_PATH, 'utf8');
  const data = JSON.parse(raw);
  data.updates = data.updates || [];
  data.cases = data.cases || {};
  data.meta = data.meta || {};
  const fixLogs = oneOffFixes(data);

  console.log('[REB RUN] Vérification CDC…');
  const cdcLog = await checkCDC(data);
  console.log('[REB RUN]', cdcLog.what);

  console.log('[REB RUN] Vérification OMS (sondage des bulletins DON)…');
  const whoLog = await checkWHO(data);
  console.log('[REB RUN]', whoLog.what);

  console.log('[REB RUN] Vérification ECDC…');
  const ecdcLog = await checkECDC(data);
  console.log('[REB RUN]', ecdcLog.what);

  console.log('[REB RUN] Vérification Africa CDC…');
  const acdcLog = await checkAfricaCDC(data);
  console.log('[REB RUN]', acdcLog.what);

  console.log('[REB RUN] Vérification ESCMID Epi Alert…');
  const escmidLog = await checkESCMID(data);
  console.log('[REB RUN]', escmidLog.what);

  console.log('[REB RUN] Vérification bulletin SpF Océan Indien (Réunion)…');
  const bullLog = await checkBulletinReunion(data);
  console.log('[REB RUN]', bullLog.what);

  console.log('[REB RUN] Vérification peste (OMS)…');
  const whoPlagueLog = await checkWHOPlague(data);
  console.log('[REB RUN]', whoPlagueLog.what);

  console.log('[REB RUN] Vérification UKHSA (Outbreaks under monitoring)…');
  const ukhsaLog = await checkUKHSA(data);
  console.log('[REB RUN]', ukhsaLog.what);

  console.log('[REB RUN] Relevé des niveaux de risque OMS…');
  const whoRiskLog = await checkWHORisk(data);
  console.log('[REB RUN]', whoRiskLog.what);

  console.log('[REB RUN] Vérification veille COREB…');
  const corebLog = await checkCorebVeille(data);
  console.log('[REB RUN]', corebLog.what);

  console.log('[REB RUN] Vérification mpox Réunion (ARS, repli)…');
  const arsLog = await checkArsMpoxReunion(data);
  console.log('[REB RUN]', arsLog.what);

  console.log('[REB RUN] Vérification arboviroses Réunion (Odissé/SpF)…');
  const arboLog = await checkArboReunion(data);
  console.log('[REB RUN]', arboLog.what);

  console.log('[REB RUN] Vérification alertes ReliefWeb…');
  const rwLog = await checkReliefWeb(data);
  console.log('[REB RUN]', rwLog.what);

  const stamp = nowStampFR();
  const checkList = [
    { log: cdcLog,    src: 'CDC' },
    { log: whoLog,    src: 'OMS' },
    { log: ecdcLog,   src: 'ECDC' },
    { log: acdcLog,   src: 'Africa CDC' },
    { log: escmidLog, src: 'ESCMID' },
    { log: bullLog,   src: 'SpF Océan Indien (bulletin)' },
    { log: arsLog,    src: 'ARS La Réunion (mpox)' },
    { log: corebLog,  src: 'COREB (veille REB)' },
    { log: whoRiskLog, src: 'OMS (risque)' },
    { log: arboLog,   src: 'Odissé (SpF)' },
    { log: rwLog,     src: 'ReliefWeb' },
    { log: whoPlagueLog, src: 'OMS (peste)' },
    { log: ukhsaLog,  src: 'UKHSA' },
  ];
  // Suivi des échecs consécutifs par source : au 3e échec d'affilée, on ajoute une entrée
  // de journal distincte et bien visible (statut 'stale') pour signaler qu'un motif est
  // probablement cassé — plutôt que de laisser l'échec se noyer, jour après jour, parmi
  // les entrées normales du journal.
  data._failStreak = data._failStreak || {};
  const staleAlerts = [];
  for (const { log, src } of checkList) {
    const failed = log.status === 'failed';
    data._failStreak[src] = failed ? (data._failStreak[src] || 0) + 1 : 0;
    // Toujours signalé (et plus seulement au 3e échec), avec la cause réelle : l'ancienne
    // entrée « stale » masquait le message d'erreur et n'apparaissait qu'une fois.
    if (failed && data._failStreak[src] >= 3) {
      staleAlerts.push({ date: stamp, auto: true, status: 'stale', what: `⚠ Échec depuis ${data._failStreak[src]} relevés consécutifs — ${log.what}`, src });
    }
  }
  const anomalyEntries = (data._anomalies || []).map(a => ({ date: stamp, auto: true, status: 'anomaly', what: `⚠ Anomalie rejetée — ${a}`, src: 'Garde-fou anti-valeur aberrante' }));
  delete data._anomalies;

  // Une entrée par source de checkList (et non plus une liste codée en dur, qui avait oublié
  // COREB et ARS : leurs résultats n'étaient jamais journalisés). Une source en échec
  // prolongé n'a que l'entrée « stale », qui porte déjà la cause.
  const staleSrc = new Set(staleAlerts.map(s => s.src));
  data.updates = [
    ...fixLogs,
    ...staleAlerts,
    ...anomalyEntries,
    ...checkList.filter(({ src }) => !staleSrc.has(src))
      .map(({ log, src }) => ({ date: stamp, auto: true, status: log.status, what: log.what, src })),
    ...data.updates,
  ].slice(0, 60);

  // 1er passage : crée les zones des nouveaux pays et y reporte les chiffres, pour que les niveaux
  // s'y appliquent dès ce run ; 2e passage après les niveaux : KPI et foyers actifs à jour.
  deriveDashboard(data, checkList.map(c => c.log));
  // Niveaux de gravité des cartes recalculés à partir des relevés (avant les KPI, qui en dépendent)
  const levelChanges = autoLevels(data, stamp);
  syncLevels(data);
  if (levelChanges.length) data.updates = [...levelChanges, ...data.updates].slice(0, 60);

  // Propage les chiffres collectés vers tous les onglets + recalcule les KPI d'accueil
  deriveDashboard(data, checkList.map(c => c.log));

  await writeFile(DATA_PATH, JSON.stringify(data, null, 2) + '\n', 'utf8');
  console.log('[REB RUN] donnees.json mis à jour.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
