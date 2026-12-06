export type StatementType = 'rbc' | 'cibc-credit' | 'unknown';

export function detectStatementType(rawText: string): StatementType {
  // Normalisation légère : minuscules, espaces multiples réduits, accents simplifiés si besoin
  const normalized = rawText
    .toLowerCase()
    .replace(/\s+/g, ' ');

  // Indices propres à une carte de crédit CIBC
  const hasCibc =
    normalized.includes('cibc') ||
    normalized.includes('banque canadienne impériale de commerce') ||
    normalized.includes('canadian imperial bank of commerce');

  const looksLikeCreditCard =
    normalized.includes('paiement minimum') ||
    normalized.includes('minimum payment') ||
    normalized.includes('nouveau solde') ||
    normalized.includes('new balance') ||
    normalized.includes('limite de crédit') ||
    normalized.includes('credit limit') ||
    normalized.includes('achats et autres frais') ||
    normalized.includes('purchases and other charges');

  if (hasCibc && looksLikeCreditCard) {
    return 'cibc-credit';
  }

  // Indices pour votre format existant (ex. RBC)
  if (normalized.includes('rbc') || normalized.includes('banque royale')) {
    return 'rbc';
  }

  return 'unknown';
}