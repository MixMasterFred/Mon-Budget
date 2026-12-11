import type { Transaction } from './rbcParser';



export interface CategoryBudget {
  category: string;
  monthlyLimit: number;
}

export interface CategoryRule {
  merchantKey: string;
  category: string;
}

export const OFFICIAL_CATEGORIES = [
  'À vérifier',
  'Épicerie',
  'Assurances',
  'Restaurants',
  'Pharmacie / Santé',
  'Dépôts / Revenus',
  'Logement',
  'Essence',
  'Garage',
  'Dépenses personnelle',
  'Internet',
  'Cellulaire',
  'Rénovations',
  'Intérêts',
  'Hydro Québec',
  'Paiement Crédit',
  'Autres',
  'Abonnements',
] as const;

const LEGACY_CATEGORY_MAP: Record<string, string> = {
  'Logement / Factures': 'Logement',
  'Repas / Cafétéria': 'Restaurants',
  'Abonnements / Médias': 'Abonnements',
  'Transport': 'Garage',
};

export function migrateCategoryName(category: string): string {
  if (category && ['loisir', 'loisirs'].includes(String(category).trim().toLowerCase())) return 'Dépenses personnelle';
  const mapped = LEGACY_CATEGORY_MAP[category] ?? category;
  return (OFFICIAL_CATEGORIES as readonly string[]).includes(mapped) ? mapped : 'À vérifier';
}

const DB_NAME = 'budget-pdf-local-db';
const DB_VERSION = 3;

const TX_STORE = 'transactions';
const BUDGET_STORE = 'budgets';
const RULES_STORE = 'categoryRules';

const DEFAULT_BUDGETS: CategoryBudget[] = [
  { category: 'Épicerie', monthlyLimit: 500 },
  { category: 'Restaurants', monthlyLimit: 200 },
  { category: 'Pharmacie / Santé', monthlyLimit: 100 },
  { category: 'Logement', monthlyLimit: 1400 },
  { category: 'Essence', monthlyLimit: 0 },
  { category: 'Garage', monthlyLimit: 0 },
  { category: 'Dépenses personnelle', monthlyLimit: 150 },
  { category: 'Internet', monthlyLimit: 0 },
  { category: 'Cellulaire', monthlyLimit: 0 },
  { category: 'Rénovations', monthlyLimit: 0 },
  { category: 'Intérêts', monthlyLimit: 0 },
  { category: 'Abonnements', monthlyLimit: 0 },
  { category: 'À vérifier', monthlyLimit: 0 },
];

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(TX_STORE)) {
        db.createObjectStore(TX_STORE, { keyPath: 'id' });
      }

      if (!db.objectStoreNames.contains(BUDGET_STORE)) {
        db.createObjectStore(BUDGET_STORE, { keyPath: 'category' });
      }

      if (!db.objectStoreNames.contains(RULES_STORE)) {
        db.createObjectStore(RULES_STORE, { keyPath: 'merchantKey' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function loadSavedTransactions(): Promise<Transaction[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TX_STORE, 'readwrite');
    const store = tx.objectStore(TX_STORE);
    const request = store.getAll();

    request.onsuccess = () => {
      const rawList = (request.result as Transaction[]) ?? [];
      const cleanedList = rawList.map((item) => {
        const cleanCategory = migrateCategoryName(item.category);
        if (cleanCategory !== item.category) {
          const updated = { ...item, category: cleanCategory };
          store.put(updated);
          return updated;
        }
        return item;
      });
      resolve(cleanedList);
    };

    request.onerror = () => reject(request.error);
  });
}

export async function saveTransactions(newTransactions: Transaction[]): Promise<void> {
  if (newTransactions.length === 0) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TX_STORE, 'readwrite');
    const store = tx.objectStore(TX_STORE);

    for (const item of newTransactions) {
      store.put({
        ...item,
        category: migrateCategoryName(item.category),
      });
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function updateTransactionCategoryInDb(
  id: string,
  newCategory: string
): Promise<void> {
  const cleanCategory = migrateCategoryName(newCategory);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TX_STORE, 'readwrite');
    const store = tx.objectStore(TX_STORE);
    const getReq = store.get(id);

    getReq.onsuccess = () => {
      const existing = getReq.result as Transaction | undefined;
      if (existing) {
        store.put({ ...existing, category: cleanCategory });
      }
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteTransactionsByBatchId(batchId: string): Promise<number> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TX_STORE, 'readwrite');
    const store = tx.objectStore(TX_STORE);
    const getAllReq = store.getAll();

    let deletedCount = 0;

    getAllReq.onsuccess = () => {
      const all = (getAllReq.result as Transaction[]) ?? [];
      for (const item of all) {
        if (item.sourceBatchId === batchId) {
          store.delete(item.id);
          deletedCount += 1;
        }
      }
    };

    tx.oncomplete = () => resolve(deletedCount);
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearSavedTransactions(): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TX_STORE, 'readwrite');
    const store = tx.objectStore(TX_STORE);
    store.clear();

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadBudgets(): Promise<CategoryBudget[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BUDGET_STORE, 'readwrite');
    const store = tx.objectStore(BUDGET_STORE);
    const request = store.getAll();

    request.onsuccess = () => {
      const existing = (request.result as CategoryBudget[]) ?? [];
      const limitByCategory = new Map<string, number>();

      for (const def of DEFAULT_BUDGETS) {
        limitByCategory.set(def.category, def.monthlyLimit);
      }

      for (const item of existing) {
        const migrated = migrateCategoryName(item.category);
        if (migrated === 'Dépôts / Revenus') continue;
        const prevLimit = limitByCategory.get(migrated) ?? 0;
        const chosenLimit = item.monthlyLimit > 0 ? item.monthlyLimit : prevLimit;
        limitByCategory.set(migrated, chosenLimit);
      }

      store.clear();
      const cleanedBudgets: CategoryBudget[] = [];
      for (const [category, monthlyLimit] of limitByCategory.entries()) {
        const entry = { category, monthlyLimit };
        store.put(entry);
        cleanedBudgets.push(entry);
      }

      resolve(cleanedBudgets);
    };

    request.onerror = () => reject(request.error);
  });
}

export async function saveBudgetLimit(
  category: string,
  monthlyLimit: number
): Promise<void> {
  const cleanCategory = migrateCategoryName(category);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BUDGET_STORE, 'readwrite');
    const store = tx.objectStore(BUDGET_STORE);
    store.put({ category: cleanCategory, monthlyLimit } satisfies CategoryBudget);

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadCategoryRules(): Promise<Record<string, string>> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(RULES_STORE, 'readwrite');
    const store = tx.objectStore(RULES_STORE);
    const rulesReq = store.getAll();

    rulesReq.onsuccess = () => {
      const rules = (rulesReq.result as CategoryRule[]) ?? [];
      const dict: Record<string, string> = {};
      for (const rule of rules) {
        if (rule.merchantKey && rule.category) {
          const cleanCategory = migrateCategoryName(rule.category);
          dict[rule.merchantKey] = cleanCategory;
          if (cleanCategory !== rule.category) {
            store.put({ merchantKey: rule.merchantKey, category: cleanCategory });
          }
        }
      }
      resolve(dict);
    };

    rulesReq.onerror = () => reject(rulesReq.error);
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveCategoryRule(
  merchantKey: string,
  category: string
): Promise<void> {
  const cleanKey = merchantKey.trim();
  if (!cleanKey) return;
  const cleanCategory = migrateCategoryName(category);

  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(RULES_STORE, 'readwrite');
    const store = tx.objectStore(RULES_STORE);
    const saveReq = store.put({
      merchantKey: cleanKey,
      category: cleanCategory,
    } satisfies CategoryRule);

    saveReq.onerror = () => reject(saveReq.error);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}