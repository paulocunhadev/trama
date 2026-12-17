'use strict';
// Verifica a seção de profundidade psicológica no system prompt montado.
const { buildSystemPrompt } = require('../src/prompts');

const p = buildSystemPrompt({
    character: { name: 'Nicki', persona: 'CEO bilionário, orgulhoso', genre: '', era: '', scenario: '', greeting: '', examples: '' },
    userName: 'Paulo',
    facts: [],
    summary: '',
    memories: [],
});

const checks = [
    ['seção presente', p.includes('PROFUNDIDADE PSICOLÓGICA')],
    ['nome interpolado', p.includes('o que Nicki faria de concreto')],
    ['sem literal ${', !p.includes('${')],
    ['instruções originais intactas', p.includes('Permaneça em personagem')],
];

let ok = true;
for (const [name, pass] of checks) {
    console.log((pass ? 'OK  ' : 'FAIL') + ' ' + name);
    if (!pass) ok = false;
}
process.exit(ok ? 0 : 1);