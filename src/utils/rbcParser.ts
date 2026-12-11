export interface Transaction {
  id: string;
  date: string;
  description: string;
  merchantKey: string;
  amount: number;
  category: string;
  sourceBatchId?: string;
  sourceFileName?: string;
}

export interface PdfTokenItem {
  x: number;
  str: string;
}

export interface PdfLineItem {
  text: string;
  page?: number;
  y?: number;
  x?: number;
  tokens?: PdfTokenItem[];
}

const MONTH_MAP: Record<string, string> = {
  janv: '01',
  jan: '01',
  fevr: '02',
  feb: '02',
  mars: '03',
  mar: '03',
  avr: '04',
  apr: '04',
  mai: '05',
  may: '05',
  juin: '06',
  jun: '06',
  juil: '07',
  jul: '07',
  jlt: '07',
  aout: '08',
  aou: '08',
  aug: '08',
  sept: '09',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

const MONTHS_RE =
  '(?:janv|jan|fevr|feb|mars|mar|avr|apr|mai|may|juin|jun|juil|jul|jlt|aout|aou|aug|sept|sep|oct|nov|dec)[a-z]*';

const TX_STARTS = [
  'depot auto',
  'depot de paie',
  'depot',
  'versement par banque en direct',
  'versement sur hypotheque',
  'versement',
  'achat interac sans contact',
  'achat interac',
  'achat',
  'paiement divers',
  'paiement',
  'assurance vie',
  'assurance',
  'televirement',
  'televersement',
  'pret',
  'frais mensuels',
  'frais',
  'retrait',
];

function stripAccents(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeSpaces(str: string): string {
  return str.replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function normalizeMerchantKey(description: string): string {
  const cleaned = stripAccents(description)
    .toUpperCase()
    .replace(/#\d+/g, ' ')
    .replace(/\b\d{4,}\b/g, ' ')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned || description.toUpperCase().trim();
}

function getMonthCode(rawMonth: string): string | undefined {
  const clean = stripAccents(rawMonth.toLowerCase()).replace(/[^a-z]/g, '');
  return MONTH_MAP[clean] || MONTH_MAP[clean.slice(0, 4)] || MONTH_MAP[clean.slice(0, 3)];
}

function detectStatementYear(lines: PdfLineItem[], fileName?: string): string {
  for (const item of lines) {
    const raw = stripAccents(normalizeSpaces((item?.text || '').toLowerCase()));
    const period = raw.match(
      new RegExp(
        `\\bdu\\s+\\d{1,2}\\s+${MONTHS_RE}\\s+(20\\d{2})\\s+au\\s+\\d{1,2}\\s+${MONTHS_RE}\\s+(20\\d{2})\\b`
      )
    );
    if (period) return period[2];
  }

  if (fileName) {
    const m = fileName.match(/\b(20\d{2})[-_]\d{2}[-_]\d{2}\b/);
    if (m) return m[1];
  }

  return '2026';
}

function statementHasJanuary(lines: PdfLineItem[]): boolean {
  return lines.some((l) =>
    /\b\d{1,2}\s*(?:janv|jan)[a-z]*\b/i.test(
      stripAccents(normalizeSpaces((l?.text || '').toLowerCase()))
    )
  );
}

function resolveYear(month: string, statementYear: string, hasJan: boolean): string {
  const y = Number.parseInt(statementYear, 10) || 2026;
  const m = Number.parseInt(month, 10);
  if (hasJan && m === 12) return String(y - 1);
  return String(y);
}

function parseDateFromText(line: string, statementYear: string, hasJan: boolean): string | null {
  const clean = stripAccents(normalizeSpaces(line.toLowerCase()))
    .replace(/[|]/g, ' ')
    .replace(/_+/g, ' ')
    .trim();

  const iso = clean.match(/\b(20\d{2})[-/](\d{2})[-/](\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  const fullNum = clean.match(/\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2})\b/);
  if (fullNum) {
    return `${fullNum[3]}-${fullNum[2].padStart(2, '0')}-${fullNum[1].padStart(2, '0')}`;
  }

  const fr = clean.match(
    new RegExp(
      `(?:^|[^\\d\\w])([12]?\\d|3[01])\\s*(${MONTHS_RE})\\.?(?:\\s+(20\\d{2}))?(?=$|[^a-z])`
    )
  );
  if (fr) {
    const dayNum = Number.parseInt(fr[1], 10);
    const month = getMonthCode(fr[2]);
    if (month && dayNum >= 1 && dayNum <= 31) {
      const year = fr[3] || resolveYear(month, statementYear, hasJan);
      return `${year}-${month}-${String(dayNum).padStart(2, '0')}`;
    }
  }

  return null;
}

function detectDate(
  item: PdfLineItem,
  rawText: string,
  pendingDescriptions: string[],
  statementYear: string,
  hasJan: boolean
): string | null {
  const d1 = parseDateFromText(rawText, statementYear, hasJan);
  if (d1) return d1;

  if (item?.tokens && item.tokens.length > 0) {
    const joined = [...item.tokens]
      .sort((a, b) => a.x - b.x)
      .map((t) => t.str)
      .join(' ');
    const d2 = parseDateFromText(joined, statementYear, hasJan);
    if (d2) return d2;
  }

  for (let i = pendingDescriptions.length - 1; i >= 0; i -= 1) {
    const d3 = parseDateFromText(pendingDescriptions[i], statementYear, hasJan);
    if (d3) return d3;
  }

  return null;
}

const AMOUNT_TOKEN_RE =
  /(?:^|[^\dA-Za-zÀ-ÿ])(\d{1,3}(?:[ .]\d{3})*|\d{4,6})[.,](\d{2})(?!\d)/g;

function cleanRbcLine(text: string): string {
  return normalizeSpaces(text)
    .replace(/\brbpda[a-z0-9_ -]+/gi, ' ')
    .replace(/\bbanque royale du canada\b/gi, ' ')
    .replace(/\bc\.?p\.?\s*6011\s*station\s*a\b/gi, ' ')
    .replace(/\bmontreal\s*qc\s*h3c\s*3b8\b/gi, ' ')
    .replace(/\breleve de votre compte(?:\s+forfait bancaire personnel rbc)?\b/gi, ' ')
    .replace(/\bforfait bancaire personnel rbc\b/gi, ' ')
    .replace(
      new RegExp(
        `\\bdu\\s+\\d{1,2}\\s+${MONTHS_RE}\\s+\\d{4}\\s+au\\s+\\d{1,2}\\s+${MONTHS_RE}\\s+\\d{4}\\b`,
        'gi'
      ),
      ' '
    )
    .replace(/\b\d+\s+de\s+\d+\b/gi, ' ')
    .replace(
      /\bdate\s+description\s+retraits\s*\([^)]*\)\s*depots\s*\([^)]*\)\s*solde\s*\([^)]*\)/gi,
      ' '
    )
    .replace(/([A-Za-zÀ-ÿ])-(\d{3,6})\b/g, '$1 -$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanDescriptionPrefixes(desc: string): string {
  let out = normalizeSpaces(desc);
  out = out.replace(
    new RegExp(`^(?:\\d+\\s+){1,2}(?=([12]?\\d|3[01])\\s*${MONTHS_RE}\\b)`, 'i'),
    ''
  );
  out = out.replace(
    new RegExp(`^([12]?\\d|3[01])\\s*${MONTHS_RE}\\.?\\s*(?:20\\d{2})?\\s*[_\\-:]*\\s*`, 'i'),
    ''
  );
  out = out.replace(
    /^[A-Za-zÀ-ÿ]\s+(?=(?:D[ée]p[ôo]t|Versement|Achat|Paiement|Assurance|T[ée]l[ée]virement|Pr[êe]t|Frais|Retrait)\b)/i,
    ''
  );
  out = out.replace(/\s+[_=:]+\s*$/g, '');
  out = out.replace(/\s+\d{1,2}\s*$/g, '');
  return out.replace(/\s+/g, ' ').trim();
}

function startsWithTransactionKeyword(text: string): boolean {
  const lower = stripAccents(normalizeSpaces(text.toLowerCase()));
  const strippedPrefix = lower
    .replace(/^(?:\d+\s+){1,2}/, '')
    .replace(/^[a-z]\s+/, '');
  return TX_STARTS.some((kw) => strippedPrefix.startsWith(`${kw} `) || strippedPrefix === kw);
}

function isIgnoredLine(line: string): boolean {
  const norm = stripAccents(normalizeSpaces(line.toLowerCase()));
  if (!norm) return true;
  return (
    norm.includes("solde d'ouverture") ||
    norm.includes('solde de cloture') ||
    norm.includes('total des depots') ||
    norm.includes('total des retraits') ||
    norm.includes('details de l') ||
    norm.includes('renseignements importants') ||
    norm.includes('proteger votre nip') ||
    norm.includes('cyberfraude') ||
    norm.includes("numero d'inscription tps") ||
    norm.startsWith('date ')
  );
}

function parseAmountString(raw: string): number | null {
  const cleaned = normalizeSpaces(raw).replace(/^[^\d]+/, '');
  const normalized = cleaned.replace(/[ .]+(?=\d{3}(?:[.,]\d{2})?$)/g, '').replace(',', '.');
  const num = Number.parseFloat(normalized);
  if (!Number.isFinite(num) || num >= 250000) return null;
  return num;
}

function extractDecimalAmounts(text: string): number[] {
  const cleaned = cleanRbcLine(text);
  const values: number[] = [];
  const re = new RegExp(AMOUNT_TOKEN_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const intPart = match[1];
    const decPart = match[2];
    const val = parseAmountString(`${intPart}.${decPart}`);
    if (val !== null) values.push(val);
  }
  return values;
}

function stripAmountsFromText(text: string): string {
  return cleanRbcLine(text).replace(new RegExp(AMOUNT_TOKEN_RE.source, 'g'), ' ');
}

function extractAmountFromTokens(tokens?: PdfTokenItem[]): number | null {
  if (!tokens || tokens.length === 0) return null;
  const sorted = [...tokens].sort((a, b) => a.x - b.x);
  const mergedParts: { x: number; str: string }[] = [];

  for (let idx = 0; idx < sorted.length; idx += 1) {
    const cur = normalizeSpaces(sorted[idx].str);
    const next = idx + 1 < sorted.length ? normalizeSpaces(sorted[idx + 1].str) : '';

    if (/^\d{1,3}$/.test(cur) && /^\d{3}[.,]\d{2}$/.test(next)) {
      mergedParts.push({ x: sorted[idx].x, str: `${cur} ${next}` });
      idx += 1;
      continue;
    }

    mergedParts.push({ x: sorted[idx].x, str: cur });
  }

  const found: { x: number; value: number }[] = [];
  for (const part of mergedParts) {
    if (!/^(?:\d{1,3}(?:[ .]\d{3})*|\d{4,6})[.,]\d{2}$/.test(part.str)) continue;
    const val = parseAmountString(part.str);
    if (val !== null) found.push({ x: part.x, value: val });
  }

  if (found.length === 0) return null;
  found.sort((a, b) => a.x - b.x);
  return found[0].value;
}

function guessDefaultCategory(description: string, amount: number): string {
  const d = stripAccents(description.toUpperCase());
  const absAmount = Math.abs(amount);

  if (amount > 0) return 'Dépôts / Revenus';

  if (d.includes('VERSEMENT SUR HYPOTHEQUE')) {
    if (Math.abs(absAmount - 153.13) <= 0.05) {
      return 'Prêt Personnel';
    }
    if (Math.abs(absAmount - 555.15) <= 0.05) {
      return 'Hypothèque';
    }
    return 'Hypothèque';
  }

  if (
    d.includes('PRET BQE DE MONTREAL') ||
    d.includes('PRET BANQUE DE MONTREAL') ||
    d.includes('PRET AUTO') ||
    d.includes('AUTO LOAN')
  ) {
    return 'Prêt Auto';
  }

  if (d.includes('PRET PERSONNEL') || d.includes('PERSONAL LOAN')) {
    return 'Prêt Personnel';
  }

  if (d.includes('IGA') || d.includes('EPICERIE') || d.includes('METRO') || d.includes('MAXI')) {
    return 'Épicerie';
  }
  if (d.includes('HYDRO QUEBEC')) return 'Logement';
  if (d.includes('COGEGO')) return 'Internet';
  if (d.includes('FRAIS MENSUELS')) return 'Abonnements';
  if (d.includes('PAYPAL')) return 'À vérifier';
  return 'À vérifier';
}

function buildTransaction(
  id: string,
  date: string,
  rawDesc: string,
  txAmount: number,
  batchId?: string,
  fileName?: string
): Transaction | null {
  const fullDesc = cleanDescriptionPrefixes(rawDesc);
  if (!fullDesc) return null;

  const descLower = stripAccents(fullDesc.toLowerCase());
  const hasPaypal = descLower.includes('paypal');

  const isExplicitDeposit =
    !hasPaypal &&
    (descLower.includes('paiement facture c3r') ||
      descLower.includes('facture c3r') ||
      descLower.includes('depot') ||
      descLower.includes('remb') ||
      descLower.includes('virement par banque en direct') ||
      descLower.includes('paie'));

  const isExpense =
    !isExplicitDeposit &&
    (hasPaypal ||
      descLower.includes('paiement') ||
      descLower.includes('achat') ||
      descLower.includes('retrait') ||
      descLower.includes('versement') ||
      descLower.includes('assurance') ||
      descLower.includes('pret') ||
      descLower.includes('frais') ||
      descLower.includes('televirement') ||
      descLower.includes('televersement'));

  const signedAmount = isExpense ? -Math.abs(txAmount) : Math.abs(txAmount);

  return {
    id,
    date,
    description: fullDesc,
    merchantKey: normalizeMerchantKey(fullDesc),
    amount: signedAmount,
    category: guessDefaultCategory(fullDesc, signedAmount),
    sourceBatchId: batchId,
    sourceFileName: fileName,
  };
}


const RBC_FR_MONTHS: Record<string, string> = {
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
    const mo = RBC_FR_MONTHS[mMonthDay[1]];
    if (mo) {
      return `${mMonthDay[3] || fallbackYear}-${mo}-${mMonthDay[2].padStart(2, '0')}`;
    }
  }
  const mDayMonth = s.match(/(\d{1,2})\s+([a-zàâéèêëîïôùûüç]+)(?:\s+(\d{4}))?/i);
  if (mDayMonth) {
    const mo = RBC_FR_MONTHS[mDayMonth[2]];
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
  return Number.isFinite(num) ? num : null;
}

function cleanStatementDescription(desc: string): string {
  return desc
    .replace(/Date\s+de\s+l'opér\.?\s*Date\s+de\s+l'inscr\.?\s*Description\s*Taux\s+d'intérêt\s+annuel\s*Montant\s*\(\$\)/gi, '')
    .replace(/del'opér\.?\s*del'inser\.?\s*Description\s*Taux\s+d'intérêt\s+annuel\s*Montant\s*\(\$\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const RBC_FORCE_EXPENSE_PATTERNS = [
  /caa\s+quebec/i,
  /\badhesion\b/i,
  /\badhésion\b/i,
];

function normalizeExpenseSign(description: string, amount: number): number {
  if (!Number.isFinite(amount)) return amount;
  if (RBC_FORCE_EXPENSE_PATTERNS.some((re) => re.test(description))) {
    return -Math.abs(amount);
  }
  return amount;
}

export function parseRbcTransactions(
  lines: PdfLineItem[],
  batchId?: string,
  fileName?: string
): Transaction[] {
  const results: Transaction[] = [];
  const statementYear = detectStatementYear(lines, fileName);
  const hasJan = statementHasJanuary(lines);
  let currentDate = `${resolveYear('12', statementYear, hasJan)}-12-15`;
  let pendingDescriptions: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const item = lines[i];
    const rawText = cleanRbcLine(item?.text || '');
    if (!rawText) continue;

    if (stripAccents(rawText.toLowerCase()).includes('renseignements importants sur votre compte')) {
      break;
    }
    if (isIgnoredLine(rawText)) continue;

    const detectedDate = detectDate(item, rawText, pendingDescriptions, statementYear, hasJan)
      ?? parseStatementDateFr(rawText, statementYear);
    if (detectedDate) {
      currentDate = detectedDate;
    }

    const tokenAmount = extractAmountFromTokens(item?.tokens);
    const amounts = extractDecimalAmounts(rawText);
    const textNoAmounts = cleanDescriptionPrefixes(stripAmountsFromText(rawText));

    if (tokenAmount === null && amounts.length === 0) {
      if (textNoAmounts && !isIgnoredLine(textNoAmounts)) {
        if (startsWithTransactionKeyword(textNoAmounts) && pendingDescriptions.length > 0) {
          pendingDescriptions = [];
        }
        pendingDescriptions.push(textNoAmounts);
      }
      continue;
    }

    const combinedRaw = cleanStatementDescription([...pendingDescriptions, textNoAmounts].filter(Boolean).join(' ').trim());
    const finalLineAmount = extractFinalStatementAmount(rawText);
    const baseTxAmount = finalLineAmount ?? tokenAmount ?? amounts[amounts.length - 1] ?? amounts[0];
    const txAmount = normalizeExpenseSign(combinedRaw, baseTxAmount);
    pendingDescriptions = [];

    const tx = buildTransaction(
      `${batchId || 'rbc'}-${currentDate}-${i}-${Math.abs(txAmount).toFixed(2)}`,
      currentDate,
      combinedRaw,
      txAmount,
      batchId,
      fileName
    );
    if (tx) results.push(tx);
  }

  return results;
}