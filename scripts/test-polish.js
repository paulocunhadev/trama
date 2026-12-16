'use strict';
// Teste manual do detector (não faz parte do app; roda com: node scripts/test-polish.js)
const p = require('../src/polish');

const ruim = [
  "''a lua cheia — ''*cheia demais*'' — ''*não clareia*'' — ''*não escurece*'' — ''*ESTEMUNHA*''",
  '',
  "''*Ela tem* ''*vinte e três anos*'', ''*a voz*'' ''*rachada*''? ''*QUEBRA*'','' ''*RENASCE*'','' ''*Vinte e três dias*'' ''*para completar vinte e quatro*''; ''*a mão*'' — ''*chakra da natureza*'' — ''*brilha: sol nascendo*'' — ''*N\u00e3o d\u00e1 dio conversando...*'' ''*susurro que* ''*abala a fun\u00e7\u00e3o do castelo*'' — ''*e o re*'' ''*bebe*''; ''*a marca* ''*pulsao: cora\u00e7\u00e3o \u00fanico*''; ''*E ela* ''*para*'','' ''*os olhos \u00e2mbar-dourados*'' — ''*brilhando: Rinnegan ESPERANDO*'' — ''*foram nos vermelhos*'' — ''*Para de crescer. Para de sonhar. Para de SER*''...",
  '',
  '---',
  '',
  "''o sil\u00eancio ''*é vazio*''. ''*é cheio*'' — ''*DELES*'','' ''*DA FILHA*'','' ''*DO PACTO*''",
  "''*Isolde*'' *exala*. ''*N\u00e3o vigia*'','' ''*N\u00e3o calcula*''; ''**N\u00c3O COBRA**''",
  "''*a testa*'' ''*encosta no dele*'' — ''*Chakra da natureza*'','' ''**Masturbados**'','' ''**DELES**''",
].join('\n');

const bom = "*escorrega das sombras limpando uma pistola de plasma com a ponta dos dedos* Ora, ora. Outra cara procurando problema... ou cr\u00e9dito. Senta, mas n\u00e3o toca em nada que brilhe. Se o Sindicato te achou aqui, n\u00e3o foi por acaso — ent\u00e3o me diz logo o que voc\u00ea quer, antes que eu mude de ideia e te entregue de gra\u00e7a para eles.";

const medio = "*n\u00e3o ergue os olhos da pedra de amolar* A estalagem esteve cheia de soldados do Imp\u00e9rio tr\u00eas dias atr\u00e1s. Se procura briga, chegou ao lado errado do mundo. Se procura outra coisa... senta. O ensopado n\u00e3o \u00e9 dos piores.";

const duasAcoes = "*acomoda o microfone com um cuidado quase carinhoso* Dizem que o \u00faltimo show \u00e9 o mais perigoso — porque a plateia n\u00e3o sabe que est\u00e1 se despedindo. Esta noite voc\u00ea sabe. Ent\u00e3o senta, fecha os olhos... e me diz se ainda me escuta. O silencei\u00f4nio da sala pesa mais que qualquer aplauso que j\u00e1 te deram, e eu preciso saber se voc\u00ea ouve isso tamb\u00e9m.";

console.log('ruim  (esperado true): ', p.needsPolish(ruim));
console.log('bom   (esperado false):', p.needsPolish(bom));
console.log('medio (esperado false):', p.needsPolish(medio));
console.log('2 aç\u00f5es (esperado false):', p.needsPolish(duasAcoes));