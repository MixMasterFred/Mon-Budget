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

function stripAccents(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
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

function parseFrenchDayMonth(line: string, fallbackYear = '2026'): string | null {
  const clean = stripAccents(line.toLowerCase())
    .replace(/[|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const match = clean.match(
    /\b(\d{1,2})\s+(janv|jan|fevr|feb|mars|mar|avr|apr|mai|may|juin|jun|juil|jul|jlt|aout|aou|aug|sept|sep|oct|nov|dec)[a-z]*\b/
  );
  if (!match) return null;

  const day = match[1].padStart(2, '0');
  const month = MONTH_MAP[match[2]];
  if (!month) return null;

  return `${fallbackYear}-${month}-${day}`;
}

// Montant décimal valide (ex: 250,00 ou 1 250,00) sans absorber un chiffre collé à une lettre
const DECIMAL_AMOUNT_PATTERN =
  '(?:\\d{1,3}(?:[\\s\\u00a0]\\d{3})*\\d|\\d{1,3})[.,]\\d{2}(?!\\d)';

const DECIMAL_AMOUNT_REGEX = new RegExp(
  `(?:^|[^a-zA-Zéèêàùç0-9\\s\\u00a0.,#-])(${DECIMAL_AMOUNT_PATTERN})|(?:^|[\\s\\u00a0])(${DECIMAL_AMOUNT_PATTERN})`,
  'g'
);

function cleanRbcLine(text: string): string {
  return text
    .replace(/\brbpda[a-z0-9_ -]+/gi, ' ')
    .replace(/\bbanque royale du canada\b/gi, ' ')
    .replace(/\bc\.?p\.?\s*6011\s*station\s*a\b/gi, ' ')
    .replace(/\bmontreal\s*qc\s*h3c\s*3b8\b/gi, ' ')
    .replace(/\breleve de votre compte(?:\s+forfait bancaire personnel rbc)?\b/gi, ' ')
    .replace(/\bforfait bancaire personnel rbc\b/gi, ' ')
    .replace(/\bdu\s+\d{1,2}\s+[a-z]+\s+\d{4}\s+au\s+\d{1,2}\s+[a-z]+\s+\d{4}\b/gi, ' ')
    .replace(/\b\d+\s+de\s+\d+\b/gi, ' ')
    // Nettoie les fragments d'en-têtes de colonnes glissés dans le texte
    .replace(/\bdate\s+description\s+retraits\s*\([^)]*\)\s*depots\s*\([^)]*\)\s*solde\s*\([^)]*\)/gi, ' ')
    // Sépare un code après tiret (ex: dépôt-4192 -> dépôt -4192)
    .replace(/([a-zA-Zéèêàùç])-(\d{3,6})\b/g, '$1 -$2')
    // Garde un chiffre final collé à des lettres (ex: CANBCHW5) attaché au code et le sépare du montant
    .replace(/([a-zA-Zéèêàùç]{2,}\d)\s*(?=\d{1,3}(?:[\s\u00a0]\d{3})*[.,]\d{2}(?!\d))/g, '$1 ')
    // Si un chiffre isolé (1 à 2 chiffres) précède immédiatement un montant décimal après une lettre/espace (ex: CANBCHW 5 250,00), le rattache au mot précédent
    .replace(
      /([a-zA-Zéèêàùç]{2,})[\s\u00a0]+(\d{1,2})[\s\u00a0]+(?=\d{1,3}(?:[\s\u00a0]\d{3})*[.,]\d{2}(?!\d))/g,
      '$1$2 '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanDescriptionPrefixes(desc: string): string {
  return desc
    // Retire un préfixe de numéro de ligne/colonne isolé suivi d'un jour du mois ou d'un mot-clé de transaction
    .replace(
      /^(?:\d+\s+){1,2}(?=\d{1,2}\s+(?:janv|jan|fevr|feb|mars|mar|avr|apr|mai|may|juin|jun|juil|jul|jlt|aout|aou|aug|sept|sep|oct|nov|dec)[a-z]*\b)/i,
      ''
    )
    .replace(
      /^(?:\d+\s+){1,2}(?=(?:depot|retrait|achat|versement|virement|frais|paie)\b)/i,
      ''
    )
    .replace(
      /^\d{1,2}\s+(?:janv|jan|fevr|feb|mars|mar|avr|apr|mai|may|juin|jun|juil|jul|jlt|aout|aou|aug|sept|sep|oct|nov|dec)[a-z]*\s+/i,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function isIgnoredLine(line: string): boolean {
  const norm = stripAccents(line.toLowerCase()).trim();
  if (!norm) return true;
  if (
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
  ) {
    return true;
  }
  return false;
}

function parseAmountString(raw: string): number | null {
  const normalized = raw
    .replace(/^[^\d]+/, '')
    .replace(/[\s\u00a0]/g, '')
    .replace(',', '.');
  const num = Number.parseFloat(normalized);
  if (!Number.isFinite(num) || num >= 250000) return null;
  return num;
}

function extractDecimalAmounts(text: string): number[] {
  const cleanedLine = cleanRbcLine(text);
  const matches = cleanedLine.match(DECIMAL_AMOUNT_REGEX);
  if (!matches) return [];

  const values: number[] = [];
  for (const m of matches) {
    const val = parseAmountString(m);
    if (val !== null) {
      values.push(val);
    }
  }
  return values;
}

function cleanAmountTokenString(rawToken: string): string {
  const cleaned = cleanRbcLine(rawToken.trim());
  const match = cleaned.match(DECIMAL_AMOUNT_REGEX);
  if (match && match[0]) {
    return match[0].trim();
  }
  return cleaned;
}

function extractAmountFromTokens(tokens?: PdfTokenItem[]): number | null {
  if (!tokens || tokens.length === 0) return null;

  const amountTokens: { x: number; value: number }[] = [];
  for (const tok of tokens) {
    const str = cleanAmountTokenString(tok.str);
    if (!/^\d{1,3}(?:[\s\u00a0]\d{3})*[.,]\d{2}$/.test(str)) continue;
    const val = parseAmountString(str);
    if (val !== null) {
      amountTokens.push({ x: tok.x, value: val });
    }
  }

  if (amountTokens.length === 0) return null;
  amountTokens.sort((a, b) => a.x - b.x);
  return amountTokens[0].value;
}

function guessDefaultCategory(description: string, amount: number): string {
  const d = stripAccents(description.toUpperCase());
  if (amount > 0) return 'Dépôts / Revenus';
  if (d.includes('IGA') || d.includes('EPICERIE') || d.includes('METRO') || d.includes('MAXI')) {
    return 'Épicerie';
  }
  if (d.includes('HYDRO QUEBEC')) return 'Logement';
  if (d.includes('COGEGO')) return 'Internet';
  if (d.includes('FRAIS MENSUELS')) return 'Abonnements';
  return 'À vérifier';
}

export function parseRbcTransactions(
  lines: PdfLineItem[],
  batchId?: string,
  fileName?: string
): Transaction[] {
  const results: Transaction[] = [];
  let currentDate = '2026-06-15';
  let pendingDescriptions: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const item = lines[i];
    const rawText = cleanRbcLine((item?.text ?? '').replace(/\s+/g, ' ').trim());
    if (!rawText) continue;

    const lowerNoAccent = stripAccents(rawText.toLowerCase());
    if (lowerNoAccent.includes('renseignements importants sur votre compte')) {
      break;
    }

    if (isIgnoredLine(rawText)) {
      continue;
    }

    const detectedDate = parseFrenchDayMonth(rawText);
    if (detectedDate) {
      currentDate = detectedDate;
    }

    const tokenAmount = extractAmountFromTokens(item?.tokens);
    const amounts = extractDecimalAmounts(rawText);
    const textNoAmounts = cleanDescriptionPrefixes(
      rawText
        .replace(DECIMAL_AMOUNT_REGEX, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );

    if (tokenAmount === null && amounts.length === 0) {
      if (textNoAmounts && !isIgnoredLine(textNoAmounts)) {
        pendingDescriptions.push(textNoAmounts);
      }
      continue;
    }

    const fullDesc = cleanDescriptionPrefixes(
      [...pendingDescriptions, textNoAmounts].filter(Boolean).join(' ').trim()
    );
    pendingDescriptions = [];
    if (!fullDesc) continue;

    const descLower = stripAccents(fullDesc.toLowerCase());
    const txAmount = tokenAmount ?? amounts[0];
    const isDeposit =
      descLower.includes('depot') ||
      descLower.includes('remb') ||
      descLower.includes('virement par banque en direct') ||
      descLower.includes('paie');

    const signedAmount = isDeposit ? Math.abs(txAmount) : -Math.abs(txAmount);

    results.push({
      id: `${batchId ?? 'rbc'}-${currentDate}-${i}-${Math.abs(signedAmount).toFixed(2)}`,
      date: currentDate,
      description: fullDesc,
      merchantKey: normalizeMerchantKey(fullDesc),
      amount: signedAmount,
      category: guessDefaultCategory(fullDesc, signedAmount),
      sourceBatchId: batchId,
      sourceFileName: fileName,
    });
  }

  return results;
}