import type { ExtractedLine } from './pdfReader';
import type { Transaction } from './rbcParser';

const FORCE_EXPENSE_PATTERNS = [
  /caa\s+quebec/i,
  /\badhesion\b/i,
  /\badhésion\b/i,
];

function normalizeExpenseSign(description: string, amount: number): number {
  if (!Number.isFinite(amount)) return amount;
  if (FORCE_EXPENSE_PATTERNS.some((re) => re.test(description))) {
    return -Math.abs(amount);
  }
  return amount;
}





const CIBC_FR_MONTHS: Record<string, string> = {
  janv: '01', jan: '01', janvier: '01',
  fevr: '02', 'févr': '02', fev: '02', 'fév': '02', fevrier: '02', 'février': '02',
  mars: '03', mar: '03',
  avr: '04', avril: '04', apr: '04',
  mai: '05', may: '05',
  juin: '06', jun: '06',
  juil: '07', jul: '07', juillet: '07',
  aout: '08', 'août': '08', aug: '08',
  sept: '09', sep: '09', septembre: '09',
  oct: '10', octobre: '10',
  nov: '11', novembre: '11',
  dec: '12', 'déc': '12', decembre: '12', 'décembre': '12',
};

function parseStatementDateFr(rawDate: string, fallbackYear = '2026'): string | null {
  const s = rawDate.trim().toLowerCase().replace(/\./g, '');
  const mMonthDay = s.match(/([a-zàâéèêëîïôùûüç]+)\s+(\d{1,2})(?:\s+(\d{4}))?/i);
  if (mMonthDay) {
    const mo = CIBC_FR_MONTHS[mMonthDay[1]];
    if (mo) {
      return `${mMonthDay[3] || fallbackYear}-${mo}-${mMonthDay[2].padStart(2, '0')}`;
    }
  }
  const mDayMonth = s.match(/(\d{1,2})\s+([a-zàâéèêëîïôùûüç]+)(?:\s+(\d{4}))?/i);
  if (mDayMonth) {
    const mo = CIBC_FR_MONTHS[mDayMonth[2]];
    if (mo) {
      return `${mDayMonth[3] || fallbackYear}-${mo}-${mDayMonth[1].padStart(2, '0')}`;
    }
  }
  return null;
}

function extractFinalStatementAmount(line: string): number | null {
  const withoutPercent = line.replace(/-?\d+(?:[\s\u00a0,]\d{3})*(?:[.,]\d{1,4})\s*%/g, ' ');
  const matches = [...withoutPercent.matchAll(/([+-]?\s*\$?\s*\d{1,3}(?:[\s\u00a0,]\d{3})*(?:[.,]\d{2})|[+-]?\s*\d+(?:[.,]\d{2}))/g)];
  if (matches.length === 0) return null;
  const lastRaw = matches[matches.length - 1][1].replace(/[\s\u00a0$]/g, '').replace(',', '.');
  const num = Number(lastRaw);
  return Number.isFinite(num) ? Math.abs(num) : null;
}

const MONTH_TOKEN =
  '(?:janv?|févr?|fevr?|mars|avr|mai|juin|juil|jlt|août|aout|aoû|sept?|oct|nov|déc|dec)';

const DATE_PAIR_REGEX = new RegExp(
  `^(?:\\*[^*]+\\*\\s+)?(${MONTH_TOKEN}\\s+\\d{1,2})\\s+(${MONTH_TOKEN}\\s+\\d{1,2})\\s+(.+)$`,
  'i'
);

const AMOUNT_AT_END_REGEX = /(-?\d{1,3}(?:[\s\u00A0]\d{3})*[.,]\d{2})\s*\$?$/;

const MONTH_TO_NUM: Record<string, string> = {
  janv: '01',
  jan: '01',
  févr: '02',
  fevr: '02',
  fév: '02',
  fev: '02',
  mars: '03',
  avr: '04',
  mai: '05',
  juin: '06',
  juil: '07',
  jlt: '07',
  août: '08',
  aout: '08',
  aoû: '08',
  sept: '09',
  sep: '09',
  oct: '10',
  nov: '11',
  déc: '12',
  dec: '12',
};

function stripAccents(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function toIsoDate(dateLabel: string, year = '2026'): string {
  const clean = stripAccents(dateLabel.toLowerCase()).replace(/\s+/g, ' ').trim();
  const match = clean.match(/^([a-z]+)\s+(\d{1,2})$/);
  if (!match) return `${year}-01-01`;

  const month = MONTH_TO_NUM[match[1]] ?? '01';
  const day = match[2].padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function buildMerchantKey(description: string) {
  const cleaned = stripAccents(description)
    .toUpperCase()
    .replace(/#\d+/g, ' ')
    .replace(/\b\d{4,}\b/g, ' ')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned || description.toUpperCase().trim();
}

function parseFrAmount(raw: string): number {
  const cleaned = raw.replace(/[\s\u00A0]+/g, '').replace(',', '.');
  return Number.parseFloat(cleaned);
}

function mapCibcCategory(rawLine: string, description: string, isPayment: boolean): string {
  if (isPayment) return 'Dépôts / Revenus';

  const lower = `${description} ${rawLine}`.toLowerCase();

  if (/\bachats\s+r[eé]guliers\b/.test(lower) || /\bint[eé]r[eê]ts?\b/.test(lower)) {
    return 'Intérêts';
  }

  if (
    lower.includes('épicerie') ||
    lower.includes('epicerie') ||
    lower.includes('marche ') ||
    lower.includes('marché ') ||
    lower.includes('iga') ||
    lower.includes('maxi') ||
    lower.includes('wal-mart') ||
    lower.includes('walmart') ||
    lower.includes('costco wholesale') ||
    lower.includes('bouffe a rabais') ||
    lower.includes('dollarama')
  ) {
    return 'Épicerie';
  }

  if (
    lower.includes('restaurants') ||
    lower.includes('mcdonald') ||
    lower.includes('chaur') ||
    lower.includes('café') ||
    lower.includes('cafe') ||
    lower.includes('cremerie') ||
    lower.includes('crèmerie') ||
    lower.includes('resto-bar') ||
    lower.includes('blaxton') ||
    lower.includes('shaker')
  ) {
    return 'Restaurants';
  }

  if (
    lower.includes('santé') ||
    lower.includes('sante') ||
    lower.includes('jean coutu') ||
    lower.includes('pharmacie') ||
    lower.includes('proxim')
  ) {
    return 'Pharmacie / Santé';
  }

  if (
    lower.includes('essence') ||
    lower.includes('petro-canada') ||
    lower.includes('ultramar')
  ) {
    return 'Essence';
  }

  if (
    lower.includes('transports') ||
    lower.includes('nissan') ||
    lower.includes('caa quebec') ||
    lower.includes('canadian tire') ||
    lower.includes('couche-tard') ||
    lower.includes('couchetard') ||
    lower.includes('parc indigo')
  ) {
    return 'Garage';
  }

  if (
    lower.includes('rénovation') ||
    lower.includes('renovation') ||
    lower.includes('canac') ||
    lower.includes('best buy') ||
    lower.includes('bureau en gros')
  ) {
    return 'Rénovations';
  }

  if (lower.includes('fizz')) {
    return 'Cellulaire';
  }

  if (
    lower.includes('abonnement') ||
    lower.includes('netflix') ||
    lower.includes('spotify') ||
    lower.includes('amazon.ca prime')
  ) {
    return 'Abonnements';
  }

  if (
    lower.includes('loisirs') ||
    lower.includes('divertissement') ||
    lower.includes('villemure')
  ) {
    return 'Dépenses personnelle';
  }

  return 'À vérifier';
}

function cleanDescription(middlePart: string): string {
  let desc = middlePart.replace(/^[Ý•*]+\s*/, '').trim();

  // Retire le taux d'intérêt si présent sur une ligne d'intérêts (ex. "ACHATS REGULIERS 21,75 %")
  desc = desc.replace(/\s+\d{1,2}[.,]\d{2}\s*%$/, '').trim();

  if (/^achats\s+r[eé]guliers$/i.test(desc)) {
    return 'Intérêts achats réguliers';
  }

  // Retire les libellés de catégories CIBC collés à la fin de la ligne
  const cibcCategories = [
    'Magasins de détail et épicerie',
    'Dépenses personnelles et dépenses du',
    'Hôtels, divertissement et loisirs',
    'Rénovation de maison et de bureau',
    'Santé et éducation',
    'Services professionnels ou services',
    'Transports',
    'Restaurants',
  ];

  for (const catLabel of cibcCategories) {
    const idx = desc.toLowerCase().lastIndexOf(catLabel.toLowerCase());
    if (idx > 0) {
      desc = desc.slice(0, idx).trim();
    }
  }

  return desc.replace(/\s+/g, ' ').trim();
}

export function parseCibcCreditCard(lines: ExtractedLine[]): Transaction[] {
  const results: Transaction[] = [];

  let section: 'none' | 'payments' | 'interest' | 'charges' = 'none';
  let periodSuffix = 'cibc';
  let statementYear = '2026';

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].text.trim();
    if (!text) continue;

    // Détecte la période du relevé pour rendre les IDs uniques d'un mois à l'autre
    const periodMatch = text.match(/Opérations\s+(.+?)\s+au\s+(.+?)(?:\s+(\d{4}))?$/i);
    if (periodMatch) {
      periodSuffix = text.replace(/\s+/g, '_').toLowerCase();
      if (periodMatch[3]) {
        statementYear = periodMatch[3];
      }
    }

    // Changement de section
    if (/^Vos paiements$/i.test(text)) {
      section = 'payments';
      continue;
    }
    if (/^Vos intérêts$/i.test(text)) {
      section = 'interest';
      continue;
    }
    if (/^Vos nouveaux frais et crédits/i.test(text)) {
      section = 'charges';
      continue;
    }

    // Fin des tableaux d'opérations de la page courante
    if (
      /^Total des paiements/i.test(text) ||
      /^Total des intérêts pour la période/i.test(text) ||
      /^Total pour\s+/i.test(text) ||
      /^Rapport de dépenses IntelliCrédit/i.test(text) ||
      /^Votre centre de message/i.test(text) ||
      /^Renseignements sur votre compte/i.test(text)
    ) {
      section = 'none';
      continue;
    }

    // Ignore les lignes de continuation de catégorie ou métadonnées
    if (
      section === 'none' ||
      /^ménage$/i.test(text) ||
      /^financiers$/i.test(text) ||
      /^Page \d+ de \d+$/i.test(text) ||
      /^No de carte\s+/i.test(text) ||
      /^Date\s+Date$/i.test(text) ||
      /^de l’opér\./i.test(text) ||
      /^\*[^*]+\*$/.test(text) ||
      /^[.\-_=]{3,}$/.test(text)
    ) {
      continue;
    }

    const dateMatch = text.match(DATE_PAIR_REGEX);
    if (!dateMatch) continue;

    const [, txDate, , restAfterDates] = dateMatch;
    const amountMatch = restAfterDates.match(AMOUNT_AT_END_REGEX);
    const finalAmtFromLine = extractFinalStatementAmount(text);
    const parsedAbsAmount = finalAmtFromLine ?? (amountMatch ? parseFrAmount(amountMatch[1]) : NaN);
    if (Number.isNaN(parsedAbsAmount)) continue;
    const rawAmountStr = amountMatch ? amountMatch[1] : String(parsedAbsAmount);
    let beforeAmount = amountMatch
      ? restAfterDates.slice(0, amountMatch.index).trim()
      : restAfterDates.replace(/-?\d+(?:[\s\u00a0,]\d{3})*[.,]\d{2}\s*\$?\s*$/, '').trim();

    // Si la ligne suivante est une suite de description (pas une nouvelle date ni une catégorie)
    const nextLine = lines[i + 1]?.text.trim() ?? '';
    if (
      nextLine &&
      !DATE_PAIR_REGEX.test(nextLine) &&
      !/^(ménage|financiers|Total |Page \d+|No de carte)/i.test(nextLine) &&
      !/^[.\-_=]{3,}$/.test(nextLine) &&
      nextLine.length <= 35 &&
      !/\d+[.,]\d{2}\s*\$?$/.test(nextLine)
    ) {
      beforeAmount = `${beforeAmount} ${nextLine}`.trim();
    }

    const description = cleanDescription(beforeAmount);
    if (!description) continue;

    const isPayment = section === 'payments';
    const hasExplicitMinus = /^-/.test(rawAmountStr.trim());
    // Paiement ou crédit explicite (-) = positif (+), achat / frais / intérêt = négatif (-)
    const signedAmount =
      isPayment || hasExplicitMinus
        ? Math.abs(parsedAbsAmount)
        : -Math.abs(parsedAbsAmount);

    const id = `cibc-${periodSuffix}-${lines[i].page}-${i}-${txDate}-${description}-${signedAmount.toFixed(2)}`
      .toLowerCase()
      .replace(/\s+/g, '-');

    results.push({
      id,
      date: parseStatementDateFr(txDate, statementYear) ?? toIsoDate(txDate, statementYear),
      description,
      merchantKey: buildMerchantKey(description),
      amount: normalizeExpenseSign(typeof description === "string" ? description : "", signedAmount),
      category: mapCibcCategory(text, description, isPayment),
    });
  }

  return results;
}