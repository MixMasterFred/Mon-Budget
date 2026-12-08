# État d'avancement — `budget-pdf-local`

## 1. Architecture et stockage local
- Application React + TypeScript (`tsc -b && vite build`) synchronisée sur GitHub (`origin/main`) / GitHub Pages.
- **100 % local :** aucun envoi de données bancaires vers un serveur ; les données résident dans `IndexedDB` (`budget-pdf-local-db`) via `src/utils/db.ts`.
- **Isolement par origine/navigateur :** revenir sur la même URL exacte, sur le même appareil et le même navigateur (hors navigation privée) pour retrouver les données locales.

## 2. Règles métier en place
- **Paiement Crédit :** exclu des totaux globaux et mensuels.
- **Réduction globale :** `toggleAllSections` dans `src/App.tsx` gère `summary`, `merchants`, `statements`, `evolution` et `transactions`.
- **Catégorie `Dépenses personnelle` :** remplace `Loisir` / `Loisirs` dans `OFFICIAL_CATEGORIES`, `DEFAULT_BUDGETS`, `migrateCategoryName` (`src/utils/db.ts`), `src/App.tsx` et `src/utils/cibcCreditCard.ts`.

## 3. Commandes utiles
- Compiler : `npm run build`
- Pousser : `git add src RESUME_PROJET.md && git commit -m "docs: ajoute le fichier de reference du projet" && git push origin main`