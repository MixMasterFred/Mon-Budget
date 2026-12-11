import { normalizeMerchantKey, type Transaction } from './rbcParser';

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




function stripAccents(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeSpaces(str: string): string {
  return str.replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function detectDelimiter(headerLine: string): string {
  const candidates = [';', ',', '\t'];
  let best = ',';
  let bestCount = -1;

  for (const delim of candidates) {
    let count = 0;
    let inQuotes = false;
    for (let i = 0; i < headerLine.length; i += 1) {
      const ch = headerLine[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (!inQuotes && ch === delim) count += 1;
    }
    if (count > bestCount) {
      bestCount = count;
      best = delim;
    }
  }

  return best;
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }

  fields.push(current.trim());
  return fields;
}

function parseCsvDate(raw: string): string | null {
  const s = normalizeSpaces(raw).replace(/^["']|["']$/g, '');
  if (!s) return null;

  const iso = s.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }

  const dmy = s.match(/\b(\d{1,2})[-/](\d{1,2})[-/](20\d{2})\b/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }

  return null;
}

function parseCsvNumber(raw: string): number | null {
  const cleaned = normalizeSpaces(raw)
    .replace(/^["']|["']$/g, '')
    .replace(/\$/g, '')
    .replace(/\s*(?:CAD|USD)\s*$/i, '')
    .trim();

  if (!cleaned) return null;

  const isParenNegative = /^\(.*\)$/.test(cleaned);
  const withoutParens = cleaned.replace(/^\(|\)$/g, '').trim();
  const hasExplicitMinus = /^-/.test(withoutParens) || isParenNegative;

  const unsigned = withoutParens
    .replace(/^[+-]\s*/, '')
    .replace(/[ .]+(?=\d{3}(?:[.,]\d{2})?$)/g, '')
    .replace(',', '.');

  const num = Number.parseFloat(unsigned);
  if (!Number.isFinite(num)) return null;
  return hasExplicitMinus ? -Math.abs(num) : num;
}

function guessCsvCategory(description: string, amount: number): string {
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

function resolveSign(description: string, rawAmount: number): number {
  const descLower = stripAccents(description.toLowerCase());

  if (descLower.includes('paiement facture c3r') || descLower.includes('facture c3r')) {
    return Math.abs(rawAmount);
  }

  if (descLower.includes('paypal')) {
    return -Math.abs(rawAmount);
  }

  return rawAmount;
}

export function parseCsvTransactions(
  csvContent: string,
  batchId?: string,
  fileName?: string
): Transaction[] {
  const normalizedContent = csvContent.replace(/^\uFEFF/, '');
  const lines = normalizedContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  const delimiter = detectDelimiter(lines[0]);
  const firstRow = splitCsvLine(lines[0], delimiter).map((h) =>
    stripAccents(h.toLowerCase())
  );

  const hasHeader = firstRow.some(
    (h) =>
      h.includes('date') ||
      h.includes('desc') ||
      h.includes('libelle') ||
      h.includes('montant') ||
      h.includes('amount') ||
      h.includes('retrait') ||
      h.includes('depot') ||
      h.includes('debit') ||
      h.includes('credit')
  );

  let dateIdx = 0;
  let descIdx = 1;
  let amountIdx = -1;
  let withdrawalIdx = -1;
  let depositIdx = -1;

  if (hasHeader) {
    dateIdx = firstRow.findIndex((h) => h.includes('date'));
    if (dateIdx === -1) dateIdx = 0;

    descIdx = firstRow.findIndex(
      (h) =>
        h.includes('desc') ||
        h.includes('libelle') ||
        h.includes('marchand') ||
        h.includes('merchant') ||
        h.includes('transaction')
    );
    if (descIdx === -1) descIdx = 1;

    amountIdx = firstRow.findIndex(
      (h) => h.includes('montant') || h.includes('amount') || h.includes('valeur')
    );

    withdrawalIdx = firstRow.findIndex(
      (h) => h.includes('retrait') || h.includes('debit') || h.includes('sortie')
    );

    depositIdx = firstRow.findIndex(
      (h) => h.includes('depot') || h.includes('credit') || h.includes('entree')
    );
  } else {
    amountIdx = firstRow.length - 1;
  }

  const startRow = hasHeader ? 1 : 0;
  const results: Transaction[] = [];

  for (let i = startRow; i < lines.length; i += 1) {
    const cols = splitCsvLine(lines[i], delimiter);
    if (cols.length < 2) continue;

    const parsedDate = parseCsvDate(cols[dateIdx] || '');
    if (!parsedDate) continue;

    const description = normalizeSpaces(cols[descIdx] || '');
    if (!description) continue;

    let rawAmount: number | null = null;

    if (withdrawalIdx !== -1 || depositIdx !== -1) {
      const w = withdrawalIdx !== -1 ? parseCsvNumber(cols[withdrawalIdx] || '') : null;
      const d = depositIdx !== -1 ? parseCsvNumber(cols[depositIdx] || '') : null;
      if (w !== null && Math.abs(w) > 0) {
        rawAmount = -Math.abs(w);
      } else if (d !== null && Math.abs(d) > 0) {
        rawAmount = Math.abs(d);
      }
    } else if (amountIdx !== -1) {
      rawAmount = parseCsvNumber(cols[amountIdx] || '');
    }

    if (rawAmount === null || !Number.isFinite(rawAmount)) continue;

    const signedAmount = resolveSign(description, rawAmount);

    results.push({
      id: `${batchId || 'csv'}-${parsedDate}-${i}-${Math.abs(signedAmount).toFixed(2)}`,
      date: parsedDate,
      description,
      merchantKey: normalizeMerchantKey(description),
      amount: normalizeExpenseSign(typeof description === "string" ? description : "", signedAmount),
      category: guessCsvCategory(description, signedAmount),
      sourceBatchId: batchId,
      sourceFileName: fileName,
    });
  }

  return results;
}