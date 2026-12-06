import type { ExtractedLine } from './pdfReader';

export interface Transaction {
  id: string;
  dateLabel: string;
  description: string;
  amount: number;
  category: string;
  sourceBatchId?: string;
  sourceFileName?: string;
}

const RBC_DATE_REGEX =
  /^(?:\d{1,2}\s+)?(?:janv?|févr?|fevr?|mars|avr|mai|juin|juil|jlt|août|aout|aoû|sept?|oct|nov|déc|dec)\s+\d{1,2}(?:\s+\d{4})?/i;

const RBC_AMOUNT_REGEX = /(-?\d{1,3}(?:[\s\u00A0]\d{3})*[.,]\d{2})\s*\$?$/;

function parseRbcAmount(raw: string): number {
  const cleaned = raw.replace(/[\s\u00A0]+/g, '').replace(',', '.');
  return Number.parseFloat(cleaned);
}

function classifyRbcTransaction(description: string, amount: number): string {
  const lower = description.toLowerCase();

  if (amount > 0) {
    return 'Dépôts / Revenus';
  }

  if (
    lower.includes('iga') ||
    lower.includes('maxi') ||
    lower.includes('metro') ||
    lower.includes('wal-mart') ||
    lower.includes('walmart') ||
    lower.includes('costco') ||
    lower.includes('épicerie') ||
    lower.includes('epicerie') ||
    lower.includes('dollarama')
  ) {
    return 'Épicerie';
  }

  if (
    lower.includes('restaurant') ||
    lower.includes('resto') ||
    lower.includes('mcdonald') ||
    lower.includes('tim hortons') ||
    lower.includes('café') ||
    lower.includes('cafe')
  ) {
    return 'Restaurants';
  }

  if (
    lower.includes('pharmacie') ||
    lower.includes('jean coutu') ||
    lower.includes('familiprix') ||
    lower.includes('proxim') ||
    lower.includes('santé') ||
    lower.includes('sante')
  ) {
    return 'Pharmacie / Santé';
  }

  if (
    lower.includes('essence') ||
    lower.includes('petro-canada') ||
    lower.includes('ultramar') ||
    lower.includes('shell') ||
    lower.includes('esso')
  ) {
    return 'Essence';
  }

  if (
    lower.includes('garage') ||
    lower.includes('canadian tire') ||
    lower.includes('nissan') ||
    lower.includes('caa') ||
    lower.includes('stationnement') ||
    lower.includes('parc indigo')
  ) {
    return 'Garage';
  }

  if (
    lower.includes('hydro-québec') ||
    lower.includes('hydro-quebec') ||
    lower.includes('loyer') ||
    lower.includes('hypothèque') ||
    lower.includes('hypotheque') ||
    lower.includes('logement')
  ) {
    return 'Logement';
  }

  if (lower.includes('internet') || lower.includes('cogeco') || lower.includes('videotron') || lower.includes('vidéotron')) {
    return 'Internet';
  }

  if (lower.includes('fizz') || lower.includes('bell') || lower.includes('telus') || lower.includes('rogers') || lower.includes('cellulaire')) {
    return 'Cellulaire';
  }

  if (lower.includes('réno') || lower.includes('reno') || lower.includes('canac') || lower.includes('home depot') || lower.includes('rona')) {
    return 'Rénovations';
  }

  if (lower.includes('intérêt') || lower.includes('interet')) {
    return 'Intérêts';
  }

  if (lower.includes('netflix') || lower.includes('spotify') || lower.includes('prime') || lower.includes('abonnement')) {
    return 'Abonnements';
  }

  if (lower.includes('loisir') || lower.includes('cinéma') || lower.includes('cinema')) {
    return 'Loisirs';
  }

  return 'À vérifier';
}

export function parseRbcTransactions(lines: ExtractedLine[]): Transaction[] {
  const results: Transaction[] = [];

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].text.trim();
    if (!text) continue;

    const dateMatch = text.match(RBC_DATE_REGEX);
    if (!dateMatch) continue;

    const dateLabel = dateMatch[0].trim();
    const rest = text.slice(dateMatch[0].length).trim();

    const amountMatch = rest.match(RBC_AMOUNT_REGEX);
    if (!amountMatch) continue;

    const parsedAmount = parseRbcAmount(amountMatch[1]);
    if (Number.isNaN(parsedAmount)) continue;

    const description = rest.slice(0, amountMatch.index).replace(/\s+/g, ' ').trim();
    if (!description) continue;

    const id = `rbc-${lines[i].page}-${i}-${dateLabel}-${description}-${parsedAmount.toFixed(2)}`
      .toLowerCase()
      .replace(/\s+/g, '-');

    results.push({
      id,
      dateLabel,
      description,
      amount: parsedAmount,
      category: classifyRbcTransaction(description, parsedAmount),
    });
  }

  return results;
}