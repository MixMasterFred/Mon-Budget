import { openDB, type DBSchema } from 'idb';
import type { Transaction } from './rbcParser';

export interface CategoryBudget {
  category: string;
  monthlyLimit: number;
}

interface BudgetDbSchema extends DBSchema {
  transactions: {
    key: string;
    value: Transaction;
  };
  budgets: {
    key: string;
    value: CategoryBudget;
  };
}

const DB_NAME = 'budget-pdf-local-db';
const DB_VERSION = 1;

export const DEFAULT_BUDGETS: CategoryBudget[] = [
  { category: 'Épicerie', monthlyLimit: 500 },
  { category: 'Repas / Cafétéria', monthlyLimit: 200 },
  { category: 'Pharmacie / Santé', monthlyLimit: 100 },
  { category: 'Logement / Factures', monthlyLimit: 1400 },
  { category: 'Transport', monthlyLimit: 200 },
  { category: 'Loisirs', monthlyLimit: 150 },
  { category: 'À vérifier', monthlyLimit: 0 },
];

async function getDb() {
  return openDB<BudgetDbSchema>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('transactions')) {
        db.createObjectStore('transactions', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('budgets')) {
        db.createObjectStore('budgets', { keyPath: 'category' });
      }
    },
  });
}

export async function loadSavedTransactions(): Promise<Transaction[]> {
  const db = await getDb();
  return db.getAll('transactions');
}

export async function saveTransactions(items: Transaction[]): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('transactions', 'readwrite');
  for (const item of items) {
    await tx.store.put(item);
  }
  await tx.done;
}

export async function updateTransactionCategoryInDb(id: string, category: string): Promise<void> {
  const db = await getDb();
  const existing = await db.get('transactions', id);
  if (existing) {
    await db.put('transactions', { ...existing, category });
  }
}

export async function clearSavedTransactions(): Promise<void> {
  const db = await getDb();
  await db.clear('transactions');
}

export async function loadBudgets(): Promise<CategoryBudget[]> {
  const db = await getDb();
  const existing = await db.getAll('budgets');
  if (existing.length > 0) {
    return existing;
  }
  const tx = db.transaction('budgets', 'readwrite');
  for (const b of DEFAULT_BUDGETS) {
    await tx.store.put(b);
  }
  await tx.done;
  return DEFAULT_BUDGETS;
}

export async function saveBudgetLimit(category: string, monthlyLimit: number): Promise<void> {
  const db = await getDb();
  await db.put('budgets', { category, monthlyLimit: Math.max(0, monthlyLimit) });
}