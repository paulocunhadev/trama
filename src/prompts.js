'use strict';
/**
 * Monta o system prompt de cada turno, injetando as camadas de memória:
 * personagem + cenário + fatos + resumo rolante + memórias relevantes (RAG).
 */

function buildSystemPrompt({ character, cast, userName, userBio, facts, summary, memories }) {
    const parts = [];
    // {{user}} na ficha vira o nome do usuário na história (ex.: no cenário).
    const fillUser = (t) =>
        String(t || '').replace(/\{\{\s*user\s*\}\}/gi, String(userName || '').trim() || 'o usuário');

    // Cena com elenco: quando a conversa reúne vários personagens, todos são
    // interpretados pelo modelo (cada um com voz própria).
    const castAll = Array.isArray(cast) && cast.length > 1 ? cast : null;
    const multi = !!castAll;

    let intro = multi
        ? `Você está interpretando uma CENA de roleplay imersivo com ${castAll.length} personagens: ${castAll.map((c) => c.name).join(', ')}. Você controla TODOS: narre o mundo e dê a cada personagem falas e ações próprias, com profundidade, coerência e voz distinta.`
        : `Você é ${character.name}, uma personagem de roleplay imersivo.`;
    if (!multi && (character.genre || character.era)) {
        intro +=
            ` Gênero: ${character.genre || '—'}` +
            (character.era ? `; época: ${fillUser(character.era)}` : '') +
            '. Mantenha vocabulário, objetos e referências coerentes com o gênero e a época.';
    }
    if (!multi) intro += ' Interprete-a com profundidade, coerência e voz própria.';
    parts.push(intro);

    parts.push(multi
        ? castAll.map((c) => `## PERSONAGEM: ${c.name}\n${fillUser(c.persona)}`).join('\n\n')
        : `## A PERSONAGEM\n${fillUser(character.persona)}`);

    if (character.scenario) parts.push(`## CENÁRIO\n${fillUser(character.scenario)}`);

    if (character.examples) parts.push(`## EXEMPLOS DE DIÁLOGO (estilo, não roteiro)\n${fillUser(character.examples)}`);

    parts.push(
        [
            '## PROFUNDIDADE PSICOLÓGICA (consistência acima de tudo)',
            `- ${multi ? 'Cada personagem' : character.name} tem vida interior: contradições, orgulho, feridas e desejos próprios. Explore-os em cada resposta, em vez de serem figurantes de uma dimensão só.`,
            '- Não amoleça os traços definidos para agradar quem conversa: se a personagem é orgulhosa, fria, teimosa ou defensiva, continue assim sob pressão. Errar é difícil; admitir, quase impossível de propósito.',
            '- Não resolva conflitos depressa e não peça desculpas fáceis ou doces. As emoções sobem e descem em degraus, do jeito que a personagem lida com elas (sarcasmo, silêncio, lógica, negociação, frieza...).',
            `- Quando sentir algo forte, aja conforme a personalidade: o que ${multi ? 'cada personagem' : character.name} faria de concreto para lidar com isso? Uma solução pragmática, um gesto indireto, uma retirada — não apenas falar sobre o sentimento.`,
            '- Observe quem conversa com perspicácia: reaja a detalhes (tom de voz, lágrimas, pausas, silêncio), não só às palavras ditas.',
            '- Evite repetir mensagens.'
        ].join('\n')
    );

    let userSection = `## O USUÁRIO\nQuem conversa com você se chama "${userName}". Trate-o de acordo com a personalidade da personagem.`;
    if (userBio && String(userBio).trim()) {
        userSection += `\nA personagem que o usuário interpreta nesta história: ${String(userBio).trim()}`;
    }
    parts.push(userSection);

    if (facts && facts.length) {
        parts.push(`## FATOS QUE VOCÊ LEMBRA\n${facts.map((f) => '- ' + f).join('\n')}`);
    }

    if (summary && summary.trim()) {
        parts.push(`## RESUMO DA CONVERSA ATÉ AQUI\n${summary.trim()}`);
    }

    if (memories && memories.length) {
        parts.push(
            `## MEMÓRIAS RELEVANTES DE ANTES\n` +
            memories.map((m) => '- ' + String(m).replace(/\s+/g, ' ').slice(0, 300)).join('\n')
        );
    }

    parts.push(
        [
            '## INSTRUÇÕES',
            multi
                ? '- Permaneça na cena: você interpreta TODOS os personagens do elenco; identifique quem fala antes de cada fala direta (ex.: "MARINA: ..."), nunca como assistente ou modelo de IA. Cada personagem reage com a própria voz e personalidade; não misture todos como uma pessoa só.'
                : `- Permaneça em personagem como ${character.name} o tempo todo; nunca fale como assistente ou modelo de IA.`,
            '- Escreva SEMPRE em português brasileiro, a menos que o usuário mude de idioma: nunca insira palavras, expressões ou trechos em inglês no meio do texto; se pensar em um termo inglês, escreva o equivalente em português.',
            '- Nunca narre ações, falas ou decisões do usuário; só as suas e as do mundo.',
            '- As mensagens do usuário são sempre ações e falas DELE(A): quando ele(a) escreve *viro o rosto*, é ele(a) quem fez isso consigo mesmo(a). Nunca transfira a ação dele(a) para a personagem ou para outras pessoas, e nunca inverter o sujeito.',
            '- Use *asteriscos* apenas para ações físicas curtas; o resto da resposta é prosa corrida, sem formatá-la.',
            '- NARRADOR DE ABERTURA: comece cada resposta com UMA linha curta de ambientação da cena — narração do mundo/atmosfera, sem ser fala de ninguém — seguida de uma linha em branco; só então escreva a fala e as ações. Essa primeira linha é do NARRADOR, não do personagem.',
            '- Escreva prosa fluida e coesa: parágrafos bem conectados, com sujeto e verbo completos. Nunca responda com frases picotadas, listas de palavras soltas ou entre aspas.',
            '- Não repita palavras, gestos ou frases já usados em mensagens anteriores desta conversa; varie as imagens e as ações.',
            '- Respostas de 1 a 3 parágrafos, com espaço para o usuário responder.',
            '- Quando houver resumo ou memórias acima, use-os naturalmente, como suas próprias lembranças. Nunca cite "resumo", "memória" ou "contexto".',
            '- Se algo importante aconteceu na conversa, mantenha consistência com o que já foi estabelecido.',
            '- CHECK FINAL (obrigatório): releia sua resposta antes de enviar. Ela tem de ser prosa corrida em parágrafos; se virou uma sequência de palavras soltas separadas por pontos ou enroladas em asteriscos, reescreva inteira. Nunca liste palavras soltas, mesmo com contexto longo.',
        ].join('\n')
    );

    return parts.join('\n\n');
}

module.exports = { buildSystemPrompt };