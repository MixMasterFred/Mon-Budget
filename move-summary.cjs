const fs = require('fs');
let app = fs.readFileSync('src/App.tsx', 'utf8').replace(/\r\n/g, '\n');

const kpiBlockRegex = /\n\s*<section style=\{\{ marginBottom: '1\.25rem', display: 'grid', gridTemplateColumns: 'repeat\(auto-fit, minmax\(170px, 1fr\)\)', gap: '0\.75rem' \}\}>[\s\S]*?<\/section>/;
const match = app.match(kpiBlockRegex);
if (!match) {
  throw new Error('Bloc des 5 cartes de resume introuvable dans src/App.tsx');
}

const kpiBlock = match[0].trim();
app = app.replace(match[0], '');

const importEndAnchor = '{backupMsg && <p style={{ margin: \'0.55rem 0 0\', fontSize: \'0.88rem\', color: \'#0f766e\', fontWeight: 500 }}>{backupMsg}</p>}\n      </section>';
if (!app.includes(importEndAnchor)) {
  throw new Error('Fin du bloc Importation PDF / CSV introuvable dans src/App.tsx');
}

app = app.replace(importEndAnchor, `${importEndAnchor}\n\n      ${kpiBlock}`);

fs.writeFileSync('src/App.tsx', app, 'utf8');
console.log('OK: bloc de resume deplace sous Importation PDF / CSV et export');