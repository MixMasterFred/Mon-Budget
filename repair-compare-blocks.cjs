const fs = require('fs');
let app = fs.readFileSync('src/App.tsx', 'utf8').replace(/\r\n/g, '\n');

function rebuildCollapsibleCol(src, titleText, listVarName, setterName, collapsedVarName, nextMarker) {
  const heading = `<h3 style={{ margin: 0, fontSize: '0.94rem' }}>${titleText}</h3>`;
  const hPos = src.indexOf(heading);
  if (hPos === -1) throw new Error('Titre introuvable: ' + titleText);

  const condMarker = `{!${collapsedVarName} && (`;
  const cPos = src.indexOf(condMarker, hPos);
  if (cPos === -1) throw new Error('Condition introuvable pour: ' + titleText);

  const ternStartMarker = `{${listVarName}.length === 0 ? (`;
  const tPos = src.indexOf(ternStartMarker, cPos);
  if (tPos === -1) throw new Error('Ternaire introuvable pour: ' + listVarName);

  const tableClose = '</table>';
  const tblPos = src.indexOf(tableClose, tPos);
  if (tblPos === -1) throw new Error('</table> introuvable pour: ' + listVarName);

  const afterTable = src.slice(tblPos + tableClose.length);
  const ternEndMatch = afterTable.match(/\n\s*\)\s*\}/);
  if (!ternEndMatch) throw new Error('Fin de ternaire introuvable pour: ' + listVarName);

  const ternEndPos = tblPos + tableClose.length + ternEndMatch.index + ternEndMatch[0].length;
  const ternExpr = src.slice(tPos, ternEndPos).trim();

  const nextPos = src.indexOf(nextMarker, ternEndPos);
  if (nextPos === -1) throw new Error('Marqueur suivant introuvable: ' + nextMarker);

  const rebuiltCol =
    `            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem' }}>\n` +
    `              ${heading}\n` +
    `              <button type="button" style={btn} onClick={() => ${setterName}((p) => !p)}>\n` +
    `                {${collapsedVarName} ? 'Afficher' : 'Réduire'}\n` +
    `              </button>\n` +
    `            </div>\n` +
    `            {!${collapsedVarName} && (\n` +
    `              <>\n` +
    `                ${ternExpr}\n` +
    `              </>\n` +
    `            )}\n` +
    `          </div>\n\n`;

  const colDivStart = src.lastIndexOf('\n', hPos) + 1;
  return src.slice(0, colDivStart) + rebuiltCol + src.slice(nextPos);
}

app = rebuildCollapsibleCol(
  app,
  'Mois à mois — {compareCat}',
  'catMonthlyComparison',
  'setMonthlyCollapsed',
  'monthlyCollapsed',
  '          <div>\n            <div style={{ display: \'flex\', justifyContent: \'space-between\', alignItems: \'center\', gap: \'0.5rem\', marginBottom: \'0.5rem\' }}>\n              <h3 style={{ margin: 0, fontSize: \'0.94rem\' }}>Année à année — {compareCat}</h3>'
);

app = rebuildCollapsibleCol(
  app,
  'Année à année — {compareCat}',
  'catYearlyComparison',
  'setYearlyCollapsed',
  'yearlyCollapsed',
  '        </div>\n      </section>'
);

fs.writeFileSync('src/App.tsx', app, 'utf8');
console.log('OK: blocs Mois à mois et Année à année réparés');