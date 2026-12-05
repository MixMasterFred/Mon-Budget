import type { ExtractedLine } from './pdfReader';

export interface Transaction {
  id: string;
  dateLabel: string;
  description: string;
  amount: number; // négatif = retrait/dépense, positif = dépôt
  balance?: number;
  category: string;
  page: number;
}

const DATE_PREFIX_REGEX =
  /^(\d{1,2}\s+(?:janv|févr|mars|avr|mai|juin|juil|août|sept|oct|nov|déc)\.?)\s+(.*)$/i;

const DECIMAL_PAIR_REGEX =
  /(\d{1,7}(?:\s?\d{3})*,\d{2})(?:\s+(\d{1,7}(?:\s?\d{3})*,\d{2}))?\s*$/;

function parseFrNumber(raw: string): number {
  return Number(raw.replace(/\s+/g, '').replace(',', '.'));
}

function fixGluedAmount(rawAmountStr: string): number {
  const cleaned = rawAmountStr.replace(/\s+/g, '').replace(',', '.');
  const [intPart, decPart = '00'] = cleaned.split('.');

  // Exemple : "7275225" -> intPart = "7275225" (7 chiffres), les 3 derniers "225" forment le montant réel 225.00
  if (intPart.length >= 6) {
    const lastThree = intPart.slice(-3);
    const fixed = Number(`${lastThree}.${decPart}`);
    if (!Number.isNaN(fixed) && fixed > 0) {
      return fixed;
    }
  }

  // Exemple : "3100" -> intPart = "3100" (4 chiffres), retirer le "3" collé donne "100" -> 100.00
  if (intPart.length === 4 && intPart.startsWith('3')) {
    const fixed = Number(`${intPart.slice(1)}.${decPart}`);
    if (!Number.isNaN(fixed) && fixed > 0) {
      return fixed;
    }
  }

  return Number(cleaned);
}

export function guessCategory(description: string, amount: number): string {
  const lower = description.toLowerCase();
  if (amount > 0 || lower.includes('dépôt de paie') || lower.includes('dépôt auto')) {
    return 'Dépôts / Revenus';
  }
  if (
    lower.includes('iga') ||
    lower.includes('épicerie') ||
    lower.includes('metro') ||
    lower.includes('walmart')
  ) {
    return 'Épicerie';
  }
  if (
    lower.includes('cafeteria') ||
    lower.includes('c h u l') ||
    lower.includes('chul') ||
    lower.includes('resto') ||
    lower.includes('café')
  ) {
    return 'Repas / Cafétéria';
  }
  if (
    lower.includes('proxim') ||
    lower.includes('pharmacie') ||
    lower.includes('jean coutu')
  ) {
    return 'Pharmacie / Santé';
  }
  if (
    lower.includes('hypothèque') ||
    lower.includes('hydro quebec') ||
    lower.includes('assurance') ||
    lower.includes('prêt') ||
    lower.includes('télévirement')
  ) {
    return 'Logement / Factures';
  }
  return 'À vérifier';
}

export function parseRbcTransactions(lines: ExtractedLine[]): Transaction[] {
  const transactions: Transaction[] = [];
  let currentDate = '';
  let pendingDescription = '';

  let depositsX: number | undefined;
  let balanceX: number | undefined;

  const ignorePatterns = [
    /^relevé de votre compte/i,
    /^du \d{1,2}\s+/i,
    /^détails de l'activité/i,
    /^solde d'ouverture/i,
    /^solde de clôture/i,
    /^RBPDA\d+/i,
    /banque royale du canada/i,
    /^C\.P\.\s*\d+/i,
    /station\s+[A-Z]/i,
    /^\d+\s+de\s+\d+$/i,
  ];

  for (const item of lines) {
    const text = item.text.trim();
    if (!text) continue;

    if (/date\s+description\s+retraits/i.test(text)) {
      for (const tok of item.tokens) {
        if (/dépôts/i.test(tok.str)) depositsX = tok.x;
        if (/solde/i.test(tok.str)) balanceX = tok.x;
      }
      continue;
    }

    if (ignorePatterns.some((re) => re.test(text))) {
      continue;
    }

    let workingText = text;
    const dateMatch = workingText.match(DATE_PREFIX_REGEX);
    if (dateMatch) {
      currentDate = dateMatch[1];
      workingText = dateMatch[2].trim();
    }

    const pairMatch = workingText.match(DECIMAL_PAIR_REGEX);

    if (pairMatch) {
      const firstRaw = pairMatch[1];
      const secondRaw = pairMatch[2];
      const balanceVal = secondRaw ? parseFrNumber(secondRaw) : undefined;

      const beforeAmount = workingText.slice(0, pairMatch.index).trim();
      const combinedDesc = [pendingDescription, beforeAmount]
        .filter(Boolean)
        .join(' ')
        .replace(/^\d{3,6}\s+(?=[A-Za-zÀ-ÿ])/, '')
        .trim();

      const rawAmount = fixGluedAmount(firstRaw);

      const amountToken = item.tokens.find((t) => /\d+,\d{2}/.test(t.str));
      const amountX = amountToken?.x;

      let isDeposit = /^dépôt\b/i.test(combinedDesc);
      if (depositsX !== undefined && amountX !== undefined) {
        const nearDeposits = Math.abs(amountX - depositsX) < 50;
        const beforeBalance = balanceX === undefined || amountX < balanceX - 25;
        if (nearDeposits && beforeBalance) {
          isDeposit = true;
        }
      }

      const signedAmount = isDeposit ? Math.abs(rawAmount) : -Math.abs(rawAmount);

      transactions.push({
        id: `${item.page}-${transactions.length}-${combinedDesc.slice(0, 12)}`,
        dateLabel: currentDate || 'Date non précisée',
        description: combinedDesc || 'Transaction sans libellé',
        amount: signedAmount,
        balance: balanceVal,
        category: guessCategory(combinedDesc, signedAmount),
        page: item.page,
      });

      pendingDescription = '';
    } else {
      pendingDescription = [pendingDescription, workingText]
        .filter(Boolean)
        .join(' ')
        .trim();
    }
  }

  return transactions;
}