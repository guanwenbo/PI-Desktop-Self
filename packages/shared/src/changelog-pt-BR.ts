import type { ChangelogEntry } from "./changelog.js";

export const ptBREntries: ChangelogEntry[] = [
  {
    version: "0.36.0",
    date: "2026-12-29",
    highlights: [
      "Subagentes de revisão de código agora aceitam um resultado vazio: quando não há nada a encontrar eles dizem isso, e cada achado precisa citar uma linha de arquivo ou uma comparação antes/depois observada.",
      "A pontuação de referência do MoA não trata mais a concordância entre candidatos como prova independente; a divergência é motivo para inspecionar as evidências, não para votar.",
      "Desenvolvimento de plugins: um ponto de entrada quebrado não desinstala mais o plugin em execução, gravações de pacotes e habilidades são atômicas, e atualizar uma habilidade vinculada mantém o symlink.",
      "Suítes E2E de várias etapas agora falham quando uma etapa planejada nunca rodou, e os workspaces de avaliação rejeitam arquivos de política, estado de fluxo de trabalho e symlinks.",
    ],
  },
  {
    version: "0.33.6",
    date: "2026-12-28",
    highlights: [
      "Quando um gateway não consegue interpretar uma solicitação, ele não diz mais que ela era grande demais ou que você colou imagens demais: agora diz que o gateway recusou a solicitação e mantém o próprio código para diagnóstico.",
      "O relatório de memória a cada cinco minutos agora sempre grava uma linha, então um log silencioso não pode mais esconder um amostrador morto; cada registro soma também todas as sessões abertas, não só as maiores.",
      "Um plugin que traz um auxiliar nativo mantém o bit de execução no pacote: \"revelar no Finder\" e ações semelhantes funcionam assim que o plugin é instalado.",
    ],
  },
  {
    version: "0.33.5",
    date: "2026-12-22",
    highlights: [
      "O tempo de execução de IA agora tem o dobro do limite de memória —4 GiB em vez de 2 GiB—, então conversas longas com várias sessões abertas param de morrer no meio da resposta.",
      "Quando a memória acaba, o tempo de execução diz isso: em vez de um INTERNAL vazio, você é informado de que a conversa ultrapassou o tempo de execução, e a cada cinco minutos o app registra quanto cada conversa aberta ocupa.",
    ],
  },
  {
    version: "0.31.0",
    date: "2026-12-14",
    highlights: [
      "Reiniciar não esquece mais o que você estava fazendo: se uma sessão ainda trabalhava quando o app fechou, a próxima abertura oferece continuá-la, com todas as sessões interrompidas selecionadas e uma linha de resultado por sessão assim que os turnos começam.",
      "Uma sessão continuada abre um turno novo que conta o que aconteceu e pede ao modelo que verifique se uma chamada de ferramenta interrompida realmente teve efeito antes de repeti-la, para não refazer uma escrita já aplicada. A mensagem continuada é marcada, então nunca é lida como algo que você digitou.",
      "Em Configurações → Comportamento do agente você decide o que um reinício faz — perguntar, continuar sozinho ou deixar como está — separadamente para um reinício normal e para um após encerramento inesperado.",
      "Reabrir restaura a sessão que você estava vendo em vez de um rascunho vazio; na primeira abertura, ou se essa sessão foi apagada, ainda começa vazio.",
    ],
  },
  {
    version: "0.30.0",
    date: "2026-12-11",
    highlights: [
      "Fechar o aviso de atualização não esconde mais essa versão das atualizações automáticas para sempre, e mudar para Manual cancela um download em andamento: o cancelamento agora aborta a transferência em vez de apenas ocultá-la.",
      "Um runtime do agente ocioso por meia hora é liberado e reconstruído a partir da transcrição na próxima mensagem, e excluir uma sessão descarta o log de eventos que ela mantinha, então o aplicativo deixa de crescer com cada conversa aberta.",
      "Excluir um projeto é confirmado em uma única transação: se falhar, o projeto fica intacto e pode ser repetido em vez de meio excluído, e os arquivos de transcrição só são removidos após o commit.",
      "Um arquivo de regras carregado no meio da conversa não reescreve mais o prompt do sistema, então um AGENTS.md aninhado criado ou editado durante um turno deixa de cobrar de novo toda a conversa em cache.",
      "Uma linha de compactação na transcrição abre o resumo que foi guardado com ela.",
      "Um renderer que falha na inicialização reinicia uma vez com a GPU desativada em vez de recarregar sem fim, e uma falha depois de você pressionar Parar não registra mais essa parada como erro.",
    ],
  },
  {
    version: "0.29.1",
    date: "2026-12-11",
    highlights: [
      "Enviar e baixar no menu de um projeto agora dizem na hora o que estão fazendo, mantêm o aviso até o fim e depois informam quantos arquivos se moveram — o primeiro envio de um projeto real leva minutos.",
    ],
  },
  {
    version: "0.29.0",
    date: "2026-12-10",
    highlights: [
      "Um projeto agora chega de verdade à sua outra máquina: envie aqui, escolha uma pasta local lá e baixe. Duas máquinas com o mesmo nome de projeto encontram a mesma cópia remota sem nenhuma configuração.",
      "A lista de mudanças é uma comparação real de três vias — o que está aqui, o que foi sincronizado por último, o que o outro dispositivo publicou — com o tamanho dos dois lados e cada conflito nomeado. Com o cofre trancado, ela mostra só a metade local e avisa.",
      "O painel de sincronização de arquivos deixa você escolher quais pastas viajam, pesquisá-las e filtrá-las por estado, e decidir cada conflito antes de qualquer coisa se mover; o menu do projeto envia ou baixa sem abrir os ajustes.",
    ],
  },
  {
    version: "0.28.4",
    date: "2026-12-10",
    highlights: [
      "Uma mensagem que ultrapassaria o limite de tamanho do provedor agora é barrada antes do envio, em vez de voltar como um erro de gateway ilegível.",
      "Conversas longas com muitas imagens coladas mantêm o tamanho sob controle: as imagens do histórico dividem um orçamento e, após essa falha, uma nova tentativa envia menos em vez da mesma requisição gigante.",
      "Uma imagem que não cabe no orçamento é recodificada no envio; vinda do histórico, ela viaja como caminho de arquivo.",
      "A compactação de contexto agora informa se realmente trouxe a conversa abaixo do limite que a iniciou.",
    ],
  },
  {
    version: "0.28.3",
    date: "2026-12-10",
    highlights: [
      "A sincronização na nuvem não falha mais por inteiro por causa de um skill grande demais: metadados de controle de versão ficam fora do pacote, um recurso pode ter 32 MiB e um pacote 128 MiB, e um skill que ainda exceda um limite é ignorado sozinho — nomeado no estado e nunca lido como exclusão em outros dispositivos.",
    ],
  },
  {
    version: "0.28.2",
    date: "2026-12-10",
    highlights: [
      "Ativar a sincronização na nuvem não falha mais na primeira gravação: a conexão agora publica pelo caminho que o próprio teste acabou de comprovar, e não pelo anterior, que o Aliyun OSS recusa de imediato.",
    ],
  },
  {
    version: "0.28.1",
    date: "2026-12-09",
    highlights: [
      "A sincronização na nuvem agora pode levar arquivos do projeto: escolha uma pasta, veja exatamente o que seria enviado ou baixado e resolva cada conflito você mesmo.",
      "Um arquivo que o outro dispositivo apagou nunca é destruído aqui: ele vai para workspace-sync-trash e é informado pelo caminho.",
      "Conversas podem viajar como resumos limitados — o resumo existente mais as 20 mensagens mais recentes — e ser importadas no outro dispositivo como nova sessão.",
      "O Aliyun OSS funciona mesmo recusando PUT condicional: uma concessão de criação exclusiva o substitui, e o teste de conexão prova qual caminho o bucket aceita.",
    ],
  },
  {
    version: "0.27.11",
    date: "2026-12-08",
    highlights: [
      "Corrige uma regressão em sessões longas: voltar a uma conversa já carregada não descarta mais o histórico carregado, e o limite de tamanho só restringe o que a paginação acumula — nunca a página atual.",
    ],
  },
  {
    version: "0.27.10",
    date: "2026-12-08",
    highlights: [
      "Um plugin que se atualiza sozinho agora informa a versão que está de fato no disco: a página de plugins, o diagnóstico e os seletores deixam de mostrar a versão da instalação, então uma atualização não parece mais ter falhado nem é reinstalada.",
      "Iniciar o aplicativo não reescreve mais o registro de plugins nem empurra os plugins incluídos para o fim da lista. Quando nada mudou, a ordem e o arquivo permanecem como estavam.",
    ],
  },
  {
    version: "0.27.9",
    date: "2026-12-02",
    highlights: [
      "Plugins agora podem observar a execução de um subagente (delegação de Task) por sessão: quem está rodando, quantas rodadas e chamadas de ferramenta fez, e o nome, o resultado e a duração das chamadas mais recentes.",
      "Isso exige uma nova permissão, observar o estado das delegações, que não é concedida por padrão; um plugin que não a declara se comporta exatamente como antes. Só nomes e resultados de ferramentas ficam visíveis — nunca argumentos ou saída.",
    ],
  },
  {
    version: "0.27.8",
    date: "2026-12-02",
    highlights: [
      "Sair de uma sessão em execução e voltar não abre mais todo o histórico de uma vez: a vista mostra a última página, fica igual ao que era antes da troca e deixa de ficar mais lenta a cada retorno.",
    ],
  },
  {
    version: "0.27.7",
    date: "2026-12-02",
    highlights: [
      "Editar uma mensagem anterior em uma sessão longa ficou duas vezes mais rápido: uma gravação cai de cerca de um segundo para meio segundo, porque a transcrição não é mais revalidada por inteiro a cada vez.",
      "Ler uma sessão longa não faz mais a memória crescer sem limite: a visualização do chat mantém as últimas 2000 mensagens carregadas e pede novamente ao serviço local ao rolar mais para trás, em vez de manter todo o histórico na memória.",
      "A leitura continua rápida: uma página de uma sessão de 300 MB chega em bem menos de um décimo de segundo.",
    ],
  },
  {
    version: "0.27.6",
    date: "2026-12-01",
    highlights: [
      "Usuários do Windows recebem pela primeira vez instaladores deste fork: instalador, executável portátil, ZIP e o canal de atualização que o atualizador integrado precisa. Todas as versões anteriores eram apenas para macOS.",
      "Uma janela do macOS continua arrastável depois de ampliar a página.",
    ],
  },
  {
    version: "0.27.5",
    date: "2026-11-30",
    highlights: [
      "Editar uma mensagem anterior em uma sessão longa não trava mais o aplicativo: a transcrição não é mais analisada linha a linha nem reescrita inteira, e os deslocamentos descartados não obrigam a próxima leitura a varrer a sessão toda.",
    ],
  },
  {
    version: "0.27.4",
    date: "2026-11-25",
    highlights: [
      "Imagens em linha são enviadas com o tipo de mídia que seus bytes realmente carregam, então uma imagem cuja extensão não corresponde à codificação não é mais recusada pelo provedor nem lida no formato errado.",
    ],
  },
  {
    version: "0.27.3",
    date: "2026-11-25",
    highlights: [
      "Imagens coladas são gravadas com a codificação real em vez de serem rotuladas sempre como PNG, então continuam abrindo no próprio formato.",
    ],
  },
  {
    version: "0.27.2",
    date: "2026-11-23",
    highlights: [
      "Quando uma solicitação é recusada por atingir o limite de concorrência, a mensagem agora informa quais delegações continuam em execução em vez de deixar você procurá-las.",
    ],
  },
  {
    version: "0.27.1",
    highlights: [
      "Redimensionar o painel de trabalho com o navegador aberto voltou a ser fluido: o divisor pode ser agarrado em toda a sua largura e a página web acompanha a borda do painel na hora, sem ficar para trás com uma faixa vazia.",
    ],
  },
  {
    version: "0.27.0",
    highlights: [
      "Integra 272 commits upstream e corrige 86 defeitos, incluindo o ciclo de vida do host de plugins, leituras de sessão desatualizadas, execuções que continuavam ativas após parar, resumos de compactação e tempos limite de clone.",
      "O app instalado ficou menor: o host Rust é distribuído sem símbolos e com LTO, dependências duplicadas são unificadas e a biblioteca de voz nativa carrega do caminho asar desempacotado.",
      "A aprovação de plano agora parte da permissão da sessão proprietária em vez de um modo lembrado no dispositivo, então uma sessão não sobrescreve mais a política de outra.",
      "O relatório de conclusão de um subagente passa à frente das mensagens enfileiradas em vez de esperar atrás delas.",
      "A concorrência de workers da colaboração de sessões é configurável, com padrão de quatro por sessão pai e dezesseis por plugin.",
      "A documentação remove o espelho chinês duplicado e mantém o esqueleto de ADR e spec.",
    ],
  },
  {
    version: "0.26.6",
    date: "2026-11-19",
    highlights: [
      "Limpe uma lista de Todo concluída quando o próximo turno começar, para que uma lista finalizada deixe de ficar ao lado do trabalho novo.",
    ],
  },
  {
    version: "0.26.5",
    date: "2026-11-19",
    highlights: [
      "Mostre cinco sessões por projeto na barra lateral em vez de uma.",
    ],
  },
  {
    version: "0.26.4",
    date: "2026-11-18",
    highlights: [
      "Exija que toda opção de pergunta declare sua consequência e recuse uma pergunta cujas opções não tragam nenhuma.",
      "Devolva a pergunta ao agente em vez de respondê-la quando nenhuma das escolhas servir.",
      "Leve a decisão da pergunta pelo caminho de entrada do host, para que uma pergunta em espera retome o turno que a fez.",
    ],
  },
  {
    version: "0.26.3",
    date: "2026-11-18",
    highlights: [
      "Leia a consequência de cada opção ao lado dela antes de decidir e diga quem decide quando você recusar.",
      "Permita que uma escolha de pergunta carregue uma consequência e dê à sua recusa um destino.",
    ],
  },
  {
    version: "0.26.2",
    date: "2026-11-17",
    highlights: [
      "Pesquise trabalhos anteriores entre sessões com o SessionSearch.",
      "Despeje resultados grandes de ferramentas de plugin e MCP no scratch e pode resultados antigos grandes antes de um resumo, para que uma saída grande de ferramenta não expulse a conversa.",
      "Recuse automações agendadas iniciadas a partir de um subagente delegado.",
      "Receba um lembrete consultivo quando a mesma ferramenta se repetir, antes que um loop gaste mais um turno.",
      "Nomeie o vocabulário de orquestração na descrição da Task, para que a delegação seja descrita nos mesmos termos que as ferramentas usam.",
    ],
  },
  {
    version: "0.26.1",
    date: "2026-11-17",
    highlights: [
      "Repare uma assinatura de thinking rejeitada no próprio local e descarte novos blocos de thinking após uma rejeição, para que um turno que encontre um erro de assinatura continue em vez de falhar.",
    ],
  },
  {
    version: "0.24.0",
    date: "2026-11-13",
    highlights: [
      "Mantenha a sessão utilizável quando uma reprodução armazenada de pesquisa hospedada estiver malformada: descarte essa reprodução em vez de falhar em todos os turnos seguintes.",
      "Mostre uma linha de erro durável do assistente quando um prompt for rejeitado antes do streaming, com o motivo seguro da falha, em vez de deixar o prompt sem resultado.",
      "Devolva uma janela de contexto fixada ao catálogo com um clique, para que uma fixação errada não desative mais a compactação de contexto em silêncio.",
      "Mantenha uma imagem fora da requisição ao modelo quando seus bytes não forem um PNG, JPEG, GIF ou WebP legível, em vez de repetir uma requisição que o provedor rejeita.",
      "Instale ou atualize uma build lançada com um único comando verificado, assinado pela identidade própria deste fork.",
    ],
  },
  {
    version: "0.23.0",
    highlights: [
      "Ative o OpenAI Fast por modelo e use /fast na conversa para solicitar prioridade; isso pode consumir os limites da assinatura mais rápido ou aumentar o custo por token.",
      "Visualizações inline carregam mais rápido com auxiliares de gráfico reutilizáveis; scripts com falha agora mostram erros úteis em vez de cartões vazios.",
      "Teste servidores MCP na pasta do projeto selecionado; após um teste bem-sucedido, sessões do projeto podem recuperar conexões inativas com falha.",
      "Após recriar o runtime do agente, o histórico preserva o raciocínio do provedor e as assinaturas de chamadas de função do Gemini para a próxima solicitação.",
      "O indicador de contexto mostra a estimativa compactada assim que a compactação manual ou automática termina.",
      "Com um IME chinês, comandos com barra aguardam o fim da composição e preservam o rascunho, evitando inserir uma barra duplicada.",
      "Prompts regenerados permanecem na posição correta após a resposta mais recente quando o arquivamento termina fora do histórico carregado.",
      "Navegue pelo marketplace de plugins em uma lista que carrega mais ao rolar, ordene por recomendados, populares, recentes ou nome e veja quantos plugins correspondem a cada categoria; se a central de plugins não responder, o último catálogo salvo é usado.",
      "Cada plugin agora fica em uma prateleira bilíngue, então o marketplace é lido em português ou chinês e filtra pela mesma categoria.",
      "Os detalhes do plugin agora mostram o publicador, o readme e as notas de segurança do catálogo, que eram descartados na leitura.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-08",
    highlights: [
      "Use o mecanismo de agentes Pi 1.5 e consulte os custos por turno e sessão nas telas de uso.",
      "Mantenha conversas longas estáveis com compactação de contexto, processamento de imagens e execução de ferramentas mais seguros.",
      "Recupere o layout dos projetos e os editores de tarefas agendadas e salve as configurações MCP no projeto selecionado.",
      "Deixe o agente controlar aplicativos da área de trabalho pelo uso do computador, com permissões explícitas e cursor visível.",
      "Abra aplicativos instalados e comandos de plugins em um único iniciador agrupado e fixe os aplicativos mais usados.",
      "Mantenha conversas longas mais claras recolhendo atividades concluídas e voltando com fluidez às mensagens recentes enquanto o histórico anterior carrega.",
      "Cole pastas no campo de composição como referências de diretório e abra links de diretório diretamente no gerenciador de arquivos.",
      "Escolha modelos em um seletor redesenhado de dois painéis com acesso direto às configurações do provedor.",
      "Direcione um prompt a um subagente específico usando uma menção @agent.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-10-24",
    highlights: [
      "Veja quanto custa cada turno e a conversa inteira no inspetor de contexto e na cápsula de uso do turno, com o uso da assinatura separado do gasto por uso.",
      "Use seu próprio vídeo como animação de inicialização: coloque um na pasta \"startup\" e a interface aparece com um fade ao terminar.",
      "Plugins podem listar projetos salvos e suas pastas sem trocar a sessão ativa.",
      "O motor Pi 1.3.0 melhora a validação de chamadas de ferramentas e a reprodução segura do histórico.",
      "Ative as visualizações inline opcionais em Configurações → IA para ver cartões interativos isolados nas conversas.",
      "As páginas do navegador de cada conversa continuam disponíveis ao ocultar o painel, trocar de conversa ou recarregar a interface.",
      "Escolha modos de exibição, expanda a atividade de cada turno de forma consistente e confira seu consumo de tokens.",
      "Veja o caminho do projeto acima da conversa e renomeie o título no próprio lugar.",
      "O painel de tarefas permanece recolhido ao trocar de conversa; os trechos de leitura de conversas longas são restaurados sem outra ação de carregamento.",
      "As opções explícitas de raciocínio são preservadas e sua intensidade é enviada corretamente aos endpoints oficiais do DeepSeek.",
      "Os plugins instalados aparecem como cartões em uma grade de preenchimento automático, cada um com uma ação clara e o estado de confiança, atualização e escopo à vista.",
      "Leia notas e avaliações públicas dos plugins do mercado e abra o centro de plugins para escrever uma — o aplicativo de desktop nunca faz login.",
      "Comandos Bash longos continuam em tarefas em segundo plano após o turno, e você pode consultar a saída depois.",
      "Conversas paralelas do mesmo projeto são executadas em worktrees Git isoladas.",
      "Mantenha a lista Todo ao lado do Composer e expanda-a quando precisar ver tudo.",
      "Apenas as tarefas em segundo plano iniciadas pela conversa atual aparecem, e excluir a conversa também interrompe essas tarefas.",
      "A lista Todo e as tarefas em segundo plano dividem um mesmo painel acima do Composer, com abas, um contador de tarefas novas e um único recolher.",
      "Veja qual etapa está em execução: uma faixa de luz atravessa o texto dela, e as linhas concluídas ficam como texto riscado simples.",
      "Comandos Bash e raciocínio aparecem em linhas separadas na conversa.",
      "O cabeçalho do projeto mostra atividades em andamento mesmo quando recolhido; configure o contador e a faixa de atividade separadamente.",
      "Copie detalhes de projetos e sessões pelos submenus de contexto da barra lateral.",
      "Encontre arquivos pelo caminho relativo completo nas sugestões de @.",
      "Ao voltar a uma conversa longa, você retoma do mesmo ponto de leitura.",
      "Reabra projetos arquivados pela barra lateral.",
      "Abra artefatos HTML locais na conversa que os criou.",
      "Role tabelas Markdown largas sem afetar o layout da conversa.",
      "A conversa continua utilizável quando uma ferramenta retorna uma imagem grande demais.",
    ],
  },
  {
    "version": "0.20.1",
    "date": "2026-10-13",
    "highlights": [
      "Configure endpoints personalizados sem chave de API; nesse modo, as solicitações não enviam informações de autenticação.",
      "Abra arquivos locais fora da pasta do projeto no navegador integrado; páginas da Web continuam limitadas aos arquivos do projeto.",
      "Veja separadamente a espera do provedor, a resposta transmitida do modelo e o tempo das ferramentas principais, com totais e percentuais.",
      "Depois de parar uma execução, a próxima aguarda a anterior terminar para evitar sobreposição de tarefas.",
      "O ZIP portátil do Windows agora inclui o feed de atualização para que cópias instaladas encontrem e baixem atualizações.",
      "Plugins podem consultar os modos de redirecionamento compatíveis com fetch e optar por inspecionar ou recusar um redirecionamento sem segui-lo; chamadas fetch existentes continuam seguindo redirecionamentos por padrão.",
      "As estimativas de compactação de textos longos e de taxa de resposta do modelo são mais precisas; fluxos interrompidos mantêm a alternativa atual.",
      "A seleção de texto permanece contínua ao atravessar sobreposições de pop-up.",
      "Os menus de projeto permanecem visíveis quando abertos nas linhas próximas ao fim da barra lateral.",
      "O Windows mantém o bloqueio do instalador enquanto remove backups antigos.",
    ],
  },
  {
    "version": "0.19.1",
    "date": "2026-10-13",
    "highlights": [
      "Ao voltar ao modo personalizado, o endereço de proxy salvo é restaurado mesmo quando o rascunho atual está vazio ou inválido.",
      "As ações do navegador expiram e se recuperam quando a página para de responder, em vez de ficarem aguardando indefinidamente.",
    ],
  },
  {
    "version": "0.19.0",
    "date": "2026-10-13",
    "highlights": [
      "Crie projetos SSH na página inicial, navegue por pastas remotas em um diálogo separado e escolha uma identidade SSH para cada host.",
      "Adicione ou remova pastas compatíveis de um projeto sem tirar as conversas existentes do espaço de trabalho original.",
      "Sincronize as configurações escolhidas entre dispositivos e mantenha as listas de projetos locais em cada um.",
      "Hosts remotos pareados são atualizados para a versão atual do desktop pela instalação SSH verificada e se reconectam no mesmo local.",
      "Ative ou desative Skills integradas nas configurações e restaure os padrões incluídos no aplicativo.",
      "O cartão de atualização mostra o progresso do download e oferece ações claras para cancelar ou tentar novamente.",
      "Suas configurações personalizadas de proxy são mantidas ao alternar os modos de rede.",
      "Ao excluir uma mensagem, a saída de IA em andamento e as outras mensagens da conversa são preservadas.",
      "Capturas de tela do navegador se recuperam quando travam, sem deixar a página bloqueada.",
      "O catálogo de modelos integrado foi atualizado com novos modelos e informações atuais de capacidade.",
      "AskTool agora tem um limite claro de tamanho; perguntas longas demais são recusadas antes de abrir o cartão.",
    ],
  },
  {
    "version": "0.18.0",
    "date": "2026-10-09",
    "highlights": [
      "Crie e nomeie projetos SSH na página inicial, escolha pastas em um diálogo separado e mantenha solicitações e credenciais do modelo no seu computador.",
      "Configure o classificador Jev da TypeSafe em Adicionar serviço e valide a chave de API antes de salvá-la.",
      "A sincronização na nuvem está disponível nas configurações da versão empacotada e é identificada como experimental. As listas de projetos permanecem em cada dispositivo.",
      "Adicione em Adicionar serviço provedores de plugins com chave de API, descrições localizadas e descoberta de modelos após a configuração.",
      "Ações autorizadas de plugins podem transformar o rascunho do Composer com opção de desfazer; o aprimoramento de prompts agora é um plugin opcional.",
      "Os detalhes das ferramentas ficam recolhidos até serem abertos, mantendo a resposta concluída visível.",
      "Consulte perguntas e respostas anteriores do AskTool em um cartão Q&A organizado.",
      "Gere títulos de sessão com um plugin opcional; a primeira mensagem continua como alternativa e renomeações manuais têm prioridade.",
      "Abra links locais para arquivos Markdown pelo chat no Gerenciador de arquivos integrado, incluindo links relativos e referências a linhas.",
      "A lista de modelos do Composer agora mostra os limites de contexto configurados.",
      "Plugins podem inspecionar ou recusar redirecionamentos de rede; chamadas fetch existentes continuam seguindo redirecionamentos por padrão.",
      "Pare um subagente em execução pelo cartão ou painel de detalhes, ou todos os subagentes da sessão atual, sem parar o coordenador.",
      "Veja o tempo total da sessão, o tempo acumulado de resposta do modelo e sua proporção no painel de uso de contexto.",
      "Um Host remoto emparelhado que fica atrás da versão do desktop agora se atualiza pela mesma instalação SSH verificada e se emparelha novamente no mesmo lugar, em vez de apenas pedir que você o atualize.",
    ],
  },
  {
    "version": "0.17.0",
    "date": "2026-10-07",
    "highlights": [
      "Anexe imagens em linha enquanto escreve e visualize as imagens enviadas dentro da conversa.",
      "As referências de conversa aparecem como chips legíveis e abrem diretamente a sessão vinculada.",
      "Escolha quais servidores MCP e ferramentas cada prompt pode usar.",
      "Volte rapidamente aos modelos usados recentemente pelo seletor.",
      "Gere e edite imagens com sua conta ChatGPT conectada.",
      "Provedores de plugins agora podem autenticar contas por OAuth.",
      "Use comandos de barra com namespace para encontrar a Skill desejada.",
      "Expanda a lista Todo para revisar todos os itens de uma checklist.",
      "Importe modelos, Skills e servidores MCP nas respectivas páginas de Configurações.",
      "As solicitações a provedores e mercados respeitam o proxy do sistema.",
      "Saídas grandes de ferramentas são paginadas e os históricos são atualizados mais rápido para manter o chat responsivo.",
      "Painéis de plugins que nunca terminam de carregar agora exibem uma falha clara.",
    ],
  },
  {
    "version": "0.16.1",
    "date": "2026-10-04",
    "highlights": [
      "Escolha um local de dados personalizado nas Configurações, acompanhe uma migração a frio verificada e limpe apenas os caches que podem ser recriados.",
      "As tarefas agendadas podem rodar em cadência de intervalo: de 5 minutos a 24 horas, contadas a partir do momento em que a tarefa foi armada.",
      "A página Agendados combina a lista de tarefas com a tarefa selecionada: último resultado, próxima execução, instrução e histórico de execuções.",
      "A conversa de uma execução tem uma linha de retorno para sua tarefa e execução, e cada tarefa escolhe se uma execução abre uma nova conversa ou continua uma existente.",
      "Cole um link pi-desktop://session/<id> no Composer para entregar uma conversa a outro turno.",
      "Abra referências de arquivo path:line no chat, no painel de trabalho e no gerenciador de arquivos incluído, e vá direto para essa linha.",
      "Código embutido que resolve para um caminho de arquivo real agora é um link clicável; os demais códigos embutidos e blocos de código continuam simples.",
      "Cada servidor MCP pode definir seu próprio tempo limite de conexão (1-600 segundos), e limpá-lo restaura o padrão.",
      "As leituras retornam arquivos PNG, JPEG, GIF e WebP como imagens, e resultados de imagem de ferramentas MCP e de plugins chegam aos modelos de visão como blocos de imagem.",
      "Os limites e recursos dos modelos de chat agora vêm do models.dev, e uma janela de contexto fixada por você não é mais sobrescrita.",
      "A compactação automática mantém uma sessão legível: um espaço de trabalho de plano ausente não encerra mais o turno.",
      "O runtime do agente passa para a linha Pi 1.0.1, mantendo o comportamento de provedores, OAuth e extensões confiáveis.",
      "As ferramentas MCP do usuário agora pedem aprovação nos modos Perguntar e Aceitar edições; o Automático continua executando sem prompt.",
      "Sessões longas continuam utilizáveis por clientes MCP externos: a leitura da sessão limita seus metadados de compactação em vez de truncar a resposta.",
      "Conversas longas continuam fluidas enquanto as respostas chegam, sem saltos verticais nem linha de cursor perdida dentro de listas aninhadas.",
      "Cópias ou backups de um arquivo de sessão não aparecem mais como uma segunda conversa.",
      "Excluir um projeto dentro de um grupo com várias pastas e desanexar uma pasta que ainda tem conversas agora funcionam com segurança.",
      "Selecionar uma pasta que pertence a um grupo de projetos fechado reabre esse grupo em vez de criar uma duplicata.",
      "Clicar em um traço do esboço da conversa rola até aquele turno em vez de voltar ao final.",
      "Um prompt enviado logo antes de trocar de sessão não aparece mais duas vezes quando você volta.",
      "Os cartões de pergunta são compactos e se resolvem pelo host: as respostas chegam ao agente, o botão de envio se recupera e um cartão respondido não volta.",
      "Views de plugins ancoradas, como o navegador e o gerenciador de arquivos, ficam ocultas enquanto diálogos de projeto ou avisos de extensão estão abertos, e plugins iniciados pelo Dock voltam a encontrar o npm.",
      "Dispensar um aviso de atualização é lembrado e cancela o download dessa versão, para que ela não possa ser instalada ao sair.",
      "Transcrições de execuções agendadas ficam fora da lista de sessões, do alternador rápido e da bandeja.",
      "Modelos aposentados ou revogados ficam fora do painel de serviços ativos, enquanto suas vinculações e substituições salvas continuam editáveis.",
      "Ferramentas sob demanda permanecem disponíveis durante toda a sessão, e as declarações de ferramentas são enviadas uma vez por conta, para que buscas de ferramentas deixem de invalidar o prefixo da requisição.",
      "Corrigida a janela preta na inicialização causada por chunks compartilhados que resolviam a raiz do aplicativo um nível além do correto.",
      "As dependências de produção agora resolvem releases corrigidas de brace-expansion e js-yaml.",
    ],
  },
  {
    "version": "0.16.0",
    "date": "2026-10-02",
    "highlights": [
      "O Live Voice agora está disponível para todos e as chamadas começam na sessão atual.",
      "Nova lista de tarefas por sessão, que mantém o estado oficial mesmo após reiniciar o serviço local.",
      "Avisos pontuais agora aparecem na pilha de toasts compartilhada em vez de diálogos bloqueantes.",
      "As listas de modelos seguem os metadados oficiais dos provedores, mantendo serviços relay e nomes de modelos corretos.",
      "Fixe a barra de chamada do Live Voice como um widget da área de trabalho e responda por voz à pergunta aberta da sessão vinculada.",
      "Uma chamada do Live Voice vinculada a uma sessão de trabalho mostra a pergunta, a permissão ou o plano que ela aguarda, com uma ação que abre essa sessão.",
      "Os plugins podem preencher sete slots de UI finalizados e desenhar seus próprios diálogos em camadas.",
      "Os plugins podem ler e reescrever o rascunho do Composer e solicitar acesso de rede a qualquer host no momento da instalação.",
      "Cancelar uma extensão confiável encerra seus comandos do SDK, atualizações de ferramentas, subprocessos e prompts na fila; os manipuladores de inicialização, encerramento e notificação agora têm esperas limitadas.",
      "Transfira para o disco a saída de rascunho grande de subagentes e mostre dicas de retomada em vez de falhar o turno.",
      "Retomar um subagente não escolhe mais a vinculação de modelo privado de outra definição, e permissões de delegação revogadas passam a valer no próximo turno.",
      "Os cartões de topologia de subagentes e suas linhas de processo ao vivo agora seguem a largura da conversa principal.",
      "Modelos Claude em uma conta GitHub Copilot autenticam com um token Bearer em vez de falhar com cabeçalho Authorization ausente.",
      "As linhas do provedor Google Gemini voltam a enviar requisições (issue #1072).",
      "Excluir um provedor remove o padrão de geração de imagens vinculado a ele.",
      "Modelos OpenAI Codex OAuth podem optar pela busca na web nativa hospedada pelo provedor.",
      "A busca na web hospedada tem um contrato completo de replay e estimativa, e históricos gravados antes da mudança do contrato continuam utilizáveis.",
      "A compactação volta a funcionar em um gateway que fica à frente de um backend Codex.",
      "Copie tabelas Markdown individuais, baixe-as como CSV ou expanda-as para leitura.",
      "Abra referências de arquivos do chat em caminhos completos dentro das raízes do projeto e mantenha os links das mensagens do usuário selecionáveis e copiáveis.",
      "O controle deslizante de raciocínio do Composer se move suavemente até os níveis clicados ou escolhidos pelo teclado, acompanha o arrasto e agora pinta sua trilha preenchida e os destaques de hover de forma consistente.",
      "Mantenha conversas longas responsivas durante o streaming e libere cada slot de requisição do host dentro de um orçamento de tempo real.",
      "Mantenha as conexões MCP confiáveis: as respostas streamable-HTTP chegam antes de o stream SSE fechar, e os caminhos do emissor OAuth e os escopos de recurso sobrevivem.",
      "Aceite o formato legado de ferramenta old_string/new_string que modelos mais antigos ainda enviam ao Edit.",
      "Reduza o mínimo da janela para 800×560 limitado à área de trabalho e remova a borda sem moldura do Windows.",
      "Recarregar o renderer mantém os cartões de aprovação e de pergunta pendentes de uma sessão.",
    ],
  },
  {
    "version": "0.15.10",
    "date": "2026-09-28",
    "highlights": [
      "Os plugins do marketplace agora aparecem em ordem aleatória, em vez de alfabética.",
    ],
  },
  {
    "version": "0.15.9",
    "date": "2026-09-27",
    "highlights": [
      "Remove os arquivos obsoletos de ajuda da primeira execução dos pacotes DMG e ZIP do macOS.",
    ],
  },
  {
    "version": "0.15.6",
    "date": "2026-09-23",
    "highlights": [
      "Ative a pesquisa nativa diretamente nos serviços DeepSeek, xAI e OpenAI existentes sem alterar as configurações de conexão salvas.",
      "Adiciona suporte a GPT-6 Astra, Sol e Luna aos catálogos de modelos da OpenAI e do ChatGPT/Codex.",
    ],
  },
  {
    "version": "0.15.5",
    "date": "2026-09-23",
    "highlights": [
      "Adiciona suporte a GPT-6 Astra, Sol e Luna aos catálogos de modelos da OpenAI e do ChatGPT/Codex.",
    ],
  },
  {
    "version": "0.15.2",
    "date": "2026-09-21",
    "highlights": [
      "Gere e edite imagens no chat, escolha um modelo de imagem e crie lotes com a skill imagegen integrada.",
      "Mantém a atividade das ferramentas alinhada à largura da conversa e acomoda rótulos longos corretamente.",
      "Preserva anexos de arquivos colados mesmo quando a colagem termina após a troca de sessão.",
      "Mantém o modelo padrão selecionado ao editar provedores e usa uma alternativa segura se ele for removido.",
      "Facilita a leitura, a navegação e a recuperação das seções expandidas de raciocínio e atividade das ferramentas.",
      "Melhora os layouts do Composer, os controles de raciocínio e a consistência dos temas em todo o espaço de trabalho.",
      "Adiciona em Settings uma opção para repetir tentativas diante de falhas de rede e erros temporários do provedor até obter sucesso.",
    ],
  },
  {
    "version": "0.15.1",
    "date": "2026-09-19",
    "highlights": [
      "Permite parear e gerenciar hosts remotos por SSH em Settings, incluindo login por senha, instalação e reconexão ao iniciar.",
      "Permite configurar o aprimoramento de prompts (modelo, template e raciocínio) no cartão de configurações de IA.",
      "Permite reordenar modelos selecionados por arraste e adiciona a opção de omitir o raciocínio, sem enviar substituição ao provedor.",
      "Permite redimensionar ou recolher a barra lateral e restaurar a largura padrão da barra lateral ou do painel com um clique duplo.",
      "Permite gerenciar projetos em um arquivo organizado por grupos, com inspetor, e importar cada tipo de seu próprio ambiente de trabalho.",
      "Permite buscar e importar em lote skills e servidores MCP de outras ferramentas de agente.",
      "Mantém o item da barra de menus do macOS como item de status nativo, com atalhos de sessão limitados na bandeja.",
      "Distribui versões oficiais do macOS assinadas e notarizadas, com atualizações no aplicativo.",
      "Instala pelo DMG assinado do macOS com dois ícones; a nota sobre abrir versões não assinadas fica apenas no ZIP.",
      "Abre Review somente quando solicitado e, ao abrir uma sessão, mostra o turno mais recente.",
      "Recupera filas de envio travadas e ignora origens de direcionamento falsificadas.",
    ],
  },
  {
    "version": "0.15.0",
    "date": "2026-09-17",
    "highlights": [
      "Permite reordenar, editar, bloquear e promover prompts na fila para que uma mensagem posterior seja executada em seguida.",
      "Clona um repositório Git pela janela de criação de projeto.",
      "Permite ajustar por arraste a largura do conteúdo da conversa dentro da coluna de chat.",
      "Exibe uma opção de nova tentativa quando a instalação de uma skill do mercado falha, em vez de deixar um botão inativo.",
      "Exibe provedores declarados por plugins como linhas nativas, incluindo chaves de API e agentes personalizados confiáveis.",
      "Adiciona aos plugins conexões em tempo real, atalhos globais, permissões de recursos e um canal oficial com cópias de segurança.",
      "Permite que plugins registrem variáveis e recursos de tema, além de um widget flutuante transparente.",
      "Exclui um projeto e as sessões pertencentes a ele após uma segunda confirmação.",
      "Fornece aos subagentes uma lista ordenada de modelos alternativos, permite retomar um subagente concluído pelo mesmo cartão Task e ativar os recursos integrados em Settings.",
      "Abre referências de arquivos nas linhas das ferramentas, mantém a posição de leitura ao expandir detalhes e exibe o realce de aprovação de Plan em uma placa opaca.",
    ],
  },
  {
    "version": "0.14.9",
    "date": "2026-09-17",
    "highlights": [
      "Permite reordenar, editar, bloquear e promover prompts na fila para que uma mensagem posterior seja executada em seguida.",
      "Clona um repositório Git pela janela de criação de projeto.",
      "Permite ajustar por arraste a largura do conteúdo da conversa dentro da coluna de chat.",
      "Exibe uma opção de nova tentativa quando a instalação de uma skill do mercado falha, em vez de deixar um botão inativo.",
      "Exibe provedores declarados por plugins como linhas nativas, incluindo chaves de API e agentes personalizados confiáveis.",
      "Adiciona aos plugins conexões em tempo real, atalhos globais, permissões de recursos e um canal oficial com cópias de segurança.",
      "Permite que plugins registrem variáveis e recursos de tema, além de um widget flutuante transparente.",
      "Exclui um projeto e as sessões pertencentes a ele após uma segunda confirmação.",
      "Fornece aos subagentes uma lista ordenada de modelos alternativos e permite ativar os recursos integrados em Settings.",
      "Abre referências de arquivos nas linhas das ferramentas, mantém a posição de leitura ao expandir detalhes e exibe o realce de aprovação de Plan em uma placa opaca.",
    ],
  },
  {
    "version": "0.14.8",
    "date": "2026-09-14",
    "highlights": [
      "Permite explorar e instalar servidores MCP do registro oficial e de fontes configuradas pelo usuário no mercado de MCP.",
      "Permite explorar e instalar skills de catálogos selecionados e do GitHub no mercado de Skills, com HTTPS público e limites de tamanho.",
      "Distribui a visualização de arquivos como plugin File Manager integrado e permite que um plugin incluído receba atualizações do marketplace.",
      "Adiciona um modo de pré-visualização do painel de trabalho, aumenta para 450 px a largura mínima da coluna de chat e prioriza MainChat no layout de três colunas.",
      "Descobre sessões independentes, envia mensagens de colaboração controladas pelo host e abre links de colaboração.",
      "Permite que subagentes herdem as ferramentas do agente principal, lista recursos integrados em Settings, adiciona um subagente de design de UI e exibe um estado distinto durante a criação.",
      "Permite direcionar um turno ativo com Alt+Enter e expandir arquivos de texto colados no Composer para editá-los.",
      "Reprojeta a criação de projetos com espaços de trabalho de várias pastas, memória do projeto e um editor visual de memória.",
      "Instala dependências e skills declaradas por pacotes pi importados, sob os limites de segurança controlados pelo host.",
      "Adiciona chips predefinidos para a janela de contexto e a saída máxima do modelo, mostra intervalos de linhas de Read nos chips de ferramentas e mantém o contexto recuperável após uma compactação malsucedida.",
    ],
  },
  {
    "version": "0.14.6",
    "date": "2026-09-10",
    "highlights": [
      "Avisa quando esta versão é mais antiga que os dados locais ou quando a versão Intel está sendo executada em um Mac com Apple Silicon, em vez de falhar silenciosamente.",
      "Adiciona um plano de controle MCP local para o desktop; plugins revisados só controlam o computador após consentimento nativo.",
      "Adiciona templates predefinidos para subagentes, um seletor de modelos limitado ao provedor e o nível de raciocínio efetivo nos cartões de delegação.",
      "Permite definir aliases para modelos configurados, copiar IDs de modelo e priorizar a API própria do modelo sobre o padrão do provedor.",
      "Substitui a correspondência textual do Edit por operações ancoradas em linhas, com orientações de recuperação específicas para cada erro.",
      "Tenta novamente as chamadas aos provedores até dez vezes, com contagem regressiva visível, e recupera turnos autônomos que só registraram eventos de progresso.",
      "Reprojeta o instalador do macOS, adiciona um executável portátil para Windows e um pacote RPM para Linux, e restaura os ícones da bandeja e do dock do GNOME.",
      "Permite copiar IDs de conversa e abrir pastas de sessão pela barra lateral, com dicas localizadas para ações somente com ícones.",
      "Mostra o status dos processos em tempo real e os intervalos de inatividade na linha de atividade, e adiciona um controle do painel de trabalho fixo à janela de visualização.",
      "Aplica as regras de exclusão do espaço de trabalho, resolve links simbólicos quebrados e verifica novamente a saída de rede dos plugins a cada redirecionamento.",
      "Respeita as regras de bypass do proxy, preserva caracteres colados da área de uso privado e carrega prévias de arquivos sem bloquear o Composer.",
    ],
  },
  {
    "version": "0.14.5",
    "date": "2026-09-09",
    "highlights": [
      "Identifica cada DMG e ZIP do macOS com sua arquitetura nativa, arm64 ou x64.",
    ]
  },
  {
    "version": "0.14.4",
    "date": "2026-09-09",
    "highlights": [
      "Adiciona leituras por intervalo, com limites para arquivos grandes, e concessões de acesso a arquivos para plugins vinculadas a gestos reais de arrastar e soltar.",
      "Torna explícitas e opcionais a assinatura e a notarização no macOS, com instruções para abrir compilações não assinadas confiáveis.",
    ]
  },
  {
    "version": "0.14.3",
    "date": "2026-09-09",
    "highlights": [
      "Identifica claramente os downloads Intel para macOS, deixando explícita a arquitetura do instalador.",
    ]
  },
  {
    "version": "0.14.2",
    "date": "2026-09-08",
    "highlights": [
      "Adiciona um inspetor de uso de contexto que acompanha o modelo selecionado e mostra orientações de compactação.",
      "Melhora a configuração de provedores e modelos com seleção pesquisável, ações em lote e erros de busca mais claros.",
      "Resume automaticamente os títulos das sessões e permite renomear projetos, mantendo os nomes após reiniciar.",
      "Aprimora o painel lateral de subagentes com status em tempo real, cartões de tarefa compactos, identidade do modelo e navegação até a saída mais recente.",
      "Envia notificações nativas para perguntas interativas e aprovações, sem colocar conclusões rotineiras na caixa de entrada.",
      "Adiciona localização da interface em coreano e aprimora as configurações localizadas, o histórico da área de transferência e o tratamento seguro de links.",
    ]
  },
  {
    "version": "0.14.1",
    "date": "2026-09-08",
    "highlights": [
      "Faz a delegação de subagentes herdar o modelo principal quando nenhum modelo de delegação estiver configurado.",
      "Evita que IDs do modelo principal repetidos sejam rejeitados por engano como modelos de delegação indisponíveis.",
    ]
  },
  {
    "version": "0.14.0",
    "date": "2026-09-08",
    "highlights": [
      "Permite configurar proxies HTTP de saída por provedor, com validação e tratamento claro de credenciais SOCKS4 não compatíveis.",
      "Importa perfis de provedores e configurações de modelos do CC Switch e de repositórios locais de agentes.",
      "Adiciona cabeçalhos HTTP personalizados e configurações de User-Agent por provedor, além de uma predefinição MiniMax e erros de busca de modelos mais claros.",
      "Anexa arquivos pelo seletor unificado, com cópias no diretório temporário da sessão e suporte a imagens em linha.",
      "Adiciona interfaces em chinês tradicional, alemão, espanhol e francês, além de configurações pesquisáveis de aparência e provedores.",
      "Ajusta de forma consistente os tamanhos de fonte de leitura, a tipografia e os ícones, e mostra o modelo de subagente selecionado nos cartões de delegação.",
    ]
  },
  {
    "version": "0.13.11",
    "date": "2026-09-07",
    "highlights": [
      "Permite que plugins listem modelos, leiam o contexto de sessões em andamento e solicitem ao host a geração de conclusões, sem receber credenciais.",
    ]
  },
  {
    "version": "0.13.10",
    "date": "2026-09-07",
    "highlights": [
      "Pede confirmação antes de sair (Cmd+Q, bandeja ou menu) para evitar a perda acidental de dados.",
    ]
  },
  {
    "version": "0.13.9",
    "date": "2026-09-06",
    "highlights": [
      "Atualiza a versão para a infraestrutura de lançamento.",
    ]
  },
  {
    "version": "0.13.8",
    "date": "2026-09-06",
    "highlights": [
      "Permite buscar e pré-visualizar arquivos do projeto, inclusive imagens, e abri-los com o aplicativo padrão em uma página de visualização dedicada.",
      "Executa o navegador do painel de trabalho como plugin integrado, com o mesmo isolamento das outras visualizações de plugins.",
      "Mantém os chips de arquivos @ após pressionar Enter e pulsa o chip de modo durante o planejamento.",
      "Abre somente links http(s) e mailto do chat, dos plugins e das pré-visualizações.",
    ]
  },
  {
    "version": "0.13.7",
    "date": "2026-09-06",
    "highlights": [
      "Preserva as respostas concluídas da IA após reiniciar, em vez de mostrar apenas as mensagens do usuário.",
      "Mantém os subagentes em segundo plano em execução até que você ou o agente principal os interrompa.",
      "Permite que o agente escolha um tempo limite de Bash de até seis horas, evitando encerrar tarefas longas após 60 segundos.",
    ]
  },
  {
    "version": "0.13.6",
    "date": "2026-09-06",
    "highlights": [
      "Mantém as mensagens do usuário com arquivos colados proporcionais ao conteúdo, em vez de esticá-las por toda a conversa.",
    ]
  },
  {
    "version": "0.13.5",
    "date": "2026-09-06",
    "highlights": [
      "Remove o intermediário A2A e as ferramentas de conversa entre pares.",
      "Corrige testes do runtime do agente que falharam após a remoção do A2A.",
    ]
  },
  {
    "version": "0.13.4",
    "date": "2026-09-05",
    "highlights": [
      "Adiciona o turco e um seletor de idioma pesquisável em Settings → General.",
      "Transforma o tema em um seletor pesquisável, como o de idioma, incluindo temas de plugins.",
      "Simplifica a lista de serviços ao adicionar provedores, inclui Xiaomi, Zhipu e Z.AI, e torna a lista pesquisável.",
      "Permite relatar um problema em Settings → Info com a versão e o sistema operacional já preenchidos.",
      "Mantém os turnos da conversa em ordem cronológica quando a transcrição ao vivo é mesclada.",
    ]
  },
  {
    "version": "0.13.3",
    "date": "2026-09-05",
    "highlights": [
      "Abre New Task imediatamente em um destino vazio, sem manter a transcrição anterior na tela.",
      "Considera completa uma janela Read preenchida e mantém o chip de truncamento apenas para cortes reais.",
      "Preserva os turnos posteriores da conversa ao alternar entre variantes regeneradas, em vez de restaurar um arquivo desatualizado.",
    ]
  },
  {
    "version": "0.13.2",
    "date": "2026-09-05",
    "highlights": [
      "Preserva rascunhos não enviados do Composer, inclusive chips de arquivos, quando o campo de entrada é recriado ou a janela fica oculta.",
      "Inicia novas sessões no nível de raciocínio padrão vinculado ao modelo, em vez de sempre usar o nível mais alto.",
      "Mantém as execuções expandidas de subagentes roladas até a saída mais recente e oferece um controle para voltar a ela após rolar para cima.",
      "Mantém disponível o menu de nível de raciocínio ao fixar um nível durante um turno em andamento.",
      "Mantém os campos para adicionar provedores totalmente visíveis e em foco em janelas estreitas.",
      "Alinha a tela de inicialização do macOS ao vidro da barra lateral, evitando que a janela mostre um painel opaco por um instante.",
    ]
  },
  {
    "version": "0.13.1",
    "date": "2026-09-05",
    "highlights": [
      "Insere chips de anexos indivisíveis na linha de entrada do Composer, com altura padrão de três linhas.",
      "Cria pontos de controle das respostas em streaming para que sobrevivam ao encerramento, à perda do sidecar e ao comando Stop, sem reescrever a transcrição.",
      "Oculta conclusões bem-sucedidas da caixa de entrada de notificações.",
      "Remove bordas e divisórias no fluxo e mostra as barras de rolagem somente ao passar o cursor ou durante a rolagem.",
      "Exibe mascotes GIF claros e escuros na tela inicial vazia.",
    ]
  },
  {
    "version": "0.13.0",
    "date": "2026-09-04",
    "highlights": [
      "Adiciona um cartão flutuante às linhas de sessão da barra lateral, mostrando espaço de trabalho, branch e horário da atualização.",
      "Aplica à barra lateral do macOS o material vibrante sob a janela, aprofundando o efeito de vidro.",
      "Remove a linha de junção da barra lateral do macOS, criando uma borda de vidro sem emendas.",
      "Exibe mascotes acenando em animações de oito quadros específicas para cada tema na tela inicial vazia.",
      "Corrige uma falha da barra lateral na primeira renderização, causada por uma variável referenciada antes da definição.",
    ]
  },
  {
    "version": "0.12.4",
    "date": "2026-09-04",
    "highlights": [
      "Mantém o painel de trabalho à direita dentro da janela do aplicativo, permitindo que MainChat se reorganize como a barra lateral esquerda.",
      "Permite redimensionar o painel de trabalho pelo divisor interno com o mouse ou o teclado, sem ultrapassar os limites da janela.",
      "Elimina leituras duplicadas de transcrições paginadas durante a troca de sessão, tornando a navegação mais fluida.",
      "Adiciona um acabamento nativo à superfície da barra lateral do macOS sem alterar seu comportamento de layout.",
    ]
  },
  {
    "version": "0.12.3",
    "date": "2026-09-03",
    "highlights": [
      "Mostra o uso de contexto em relação à janela de contexto publicada para o modelo selecionado.",
      "Mantém consistentes os limites de contexto específicos do modelo nas configurações do provedor, no Composer e no runtime.",
      "Mantém estáveis as orientações contextuais do Composer ao trocar de modelo e durante turnos ativos.",
    ]
  },
  {
    "version": "0.12.2",
    "date": "2026-09-03",
    "highlights": [
      "Corrige a exibição da linha da mensagem do usuário antes da conclusão da ida e volta ao host.",
      "Limpa o rascunho do prompt antes do envio para evitar conteúdo desatualizado.",
      "Exibe transcrições longas sob uma sobreposição de esqueleto para tornar a renderização mais suave.",
    ]
  },
  {
    "version": "0.12.1",
    "date": "2026-09-03",
    "highlights": [
      "Mantém disponíveis os modelos habilitados para delegação de subagentes após salvar as configurações do provedor e reiniciar o aplicativo.",
      "Mantém visíveis as respostas em andamento ao reabrir sessões.",
    ]
  },
  {
    "version": "0.12.0",
    "date": "2026-09-02",
    "highlights": [
      "Coordena subagentes simultâneos pelo protocolo Agent2Agent (A2A): descobre pares em execução como Agent Cards, troca tarefas duráveis e mensagens tipadas, e transmite atualizações das tarefas, substituindo as antigas mensagens entre pares no mesmo processo.",
    ]
  },
  {
    "version": "0.11.4",
    "date": "2026-09-01",
    "highlights": [
      "Publica instaladores nativos DMG e ZIP para Macs Intel junto com as versões para Apple Silicon.",
      "Mantém unificados os canais de atualização do macOS nas duas arquiteturas nativas.",
    ]
  },
  {
    "version": "0.11.3",
    "date": "2026-08-31",
    "highlights": [
      "Atribui a cada subagente seu próprio modelo do catálogo de delegação ou permite herdar o modelo escolhido para a conversa principal.",
      "Permite que subagentes simultâneos troquem mensagens entre si em conversas encadeadas e filtradas por tópico.",
      "Realiza mesas-redondas estruturadas em que vários subagentes debatem um tópico em rodadas e resumem o resultado.",
      "Harmoniza os controles de configuração de modelos — caixa de seleção de delegação, seção de modelo personalizado e tamanhos de fonte — em todos os painéis.",
      "Substitui o texto de dica da delegação por uma dica de ferramenta mais clara com ícone.",
    ]
  },
  {
    "version": "0.11.2",
    "date": "2026-08-31",
    "highlights": [
      "Permite alternar entre conversas recentes sem que a área de chat pisque: cada conversa mantém seu próprio painel e reaparece exatamente como foi deixada, inclusive na posição de rolagem.",
      "Ao voltar a uma conversa que foi rolada para cima, retorna ao mesmo ponto; sessões abertas pela primeira vez continuam começando no turno mais recente.",
      "Permite continuar lendo a conversa atual enquanto outra carrega, sem escurecer a transcrição.",
      "Permite tentar novamente um prompt editado mesmo quando o texto não foi alterado.",
      "Mantém o trabalho na tarefa atual após uma compactação automática do contexto, em vez de o agente retomar uma solicitação antiga.",
    ]
  },
  {
    "version": "0.11.0",
    "date": "2026-08-30",
    "highlights": [
      "Configura um provedor em um único formulário guiado por descoberta, que consulta o serviço de IA sobre seus próprios modelos antes de recorrer ao catálogo integrado.",
      "Permite escolher um modelo em uma lista pesquisável com indicadores de recursos e tamanho do contexto, obtidos do catálogo models.dev.",
      "Permite substituir os recursos de anexos e o nível de raciocínio padrão por vínculo de modelo, exibindo apenas os níveis publicados pelo modelo.",
      "Apresenta uma delegação individual de subagente em seu próprio cartão, com etapas do ciclo de vida, e permite rolar a execução expandida sem alongar a transcrição.",
      "Mantém a estrutura da conversa acessível enquanto o histórico carrega e mostra uma estrutura de carregamento em vez de uma lista vazia durante o carregamento das sessões.",
      "Permite colar um grande bloco de texto no Composer e transferi-lo para um arquivo da sessão, sem que a reorganização do layout bloqueie a digitação.",
      "Mantém a janela no local onde foi solta ao arrastá-la entre monitores e reserva a faixa da barra de título nas páginas de destino do macOS.",
      "Evita perder turnos quando chamadas das ferramentas de arquivo ou pesquisa são rejeitadas e quando o tempo limite de um comando é definido em milissegundos.",
    ]
  },
  {
    "version": "0.10.9",
    "date": "2026-08-28",
    "highlights": [
      "Gerencia skills, subagentes e servidores MCP em um único painel de recursos em Settings, com filtros por nível, pesquisa e remoção confirmada.",
      "Mantém o painel de recursos e a faixa superior de Settings legíveis nos dois temas, com barra de ferramentas e controles de estado vazio no tamanho correto.",
      "Mantém a fluidez de conversas longas ao rolar, trocar de sessão e passar o cursor sobre o minimapa, sem saltos na transcrição.",
      "Carrega todas as linhas de transcrição gravadas por versões anteriores, em vez de exibir sessões antigas vazias.",
      "Trunca a transcrição na mensagem escolhida ao regenerar ou reenviar uma edição e sempre lista sessões bifurcadas na barra lateral.",
      "Determina se um subagente está ativo com base em qualquer resposta, limita os turnos de cada subagente integrado e informa que uma espera expirada ainda está em execução, em vez de marcar falha.",
      "Repete tentativas após uma falha temporária do provedor até quatro vezes, com esperas de 1/2/4/8 segundos e um orçamento compartilhado por turno, e informa a tentativa real durante a transmissão.",
    ]
  },
  {
    "version": "0.10.8",
    "date": "2026-08-26",
    "highlights": [
      "Mantém os controles nativos de janela do Windows isolados das ações do painel em toda a interface sem moldura.",
      "Cria espaços de trabalho temporários e isolados para chats temporários, mantendo seus arquivos separados dos projetos.",
      "Restaura o aprimoramento de prompts no lançador de comandos com um ícone de modelo de bot mais claro.",
      "Exibe as barras de rolagem da barra lateral ao passar o cursor e as mantém discretas quando inativas.",
    ]
  },
  {
    "version": "0.10.7",
    "date": "2026-08-25",
    "highlights": [
      "Mantém os controles de envio e parada do Composer no mesmo espaço fixo, alinhando rascunhos e turnos em execução.",
      "Mantém o aprimoramento de prompts disponível no lançador de comandos, sem um ícone separado na barra de ferramentas.",
      "Deixa as barras de rolagem da barra lateral mais discretas quando inativas, mas fáceis de encontrar durante a navegação.",
    ]
  },
  {
    "version": "0.10.6",
    "date": "2026-08-25",
    "highlights": [
      "Mostra os recursos de Thinking do modelo exato selecionado no Composer, mesmo antes da criação de uma nova sessão.",
      "Inicia novas sessões no nível mais alto publicado pelo modelo de raciocínio selecionado.",
    ]
  },
  {
    "version": "0.10.5",
    "date": "2026-08-25",
    "highlights": [
      "Mantém os controles de janela do Windows isolados das ações do painel em toda a interface sem moldura.",
      "Abre de forma confiável pastas e arquivos de projetos no Windows, inclusive caminhos com o prefixo de comprimento estendido.",
      "Permite editar arquivos CRLF sem alterar o estilo original de fim de linha.",
    ]
  },
  {
    "version": "0.10.4",
    "date": "2026-08-25",
    "highlights": [
      "Exibe apenas modelos de provedores configurados no seletor de conversa e mantém os modelos salvos disponíveis quando a descoberta não funciona.",
      "Mantém opaca a faixa de controles da janela sem moldura, impedindo que o conteúdo da página apareça por trás dos controles nativos.",
      "Mantém estável a largura do chat com o painel de trabalho aberto e restaura os limites da janela somente de chat quando ele é recolhido.",
    ]
  },
  {
    "version": "0.10.3",
    "date": "2026-08-25",
    "highlights": [
      "Melhora o recurso de aprimoramento de prompt em uma única etapa, preservando o rascunho atual e as referências a arquivos.",
      "Mantém as ações de envio e parada do Composer alinhadas ao rascunho visível e à sessão em execução.",
      "Preserva os metadados de delegação em segundo plano entre turnos TaskWait e recargas do renderizador.",
      "Mantém o histórico e a transcrição de sessões derivadas disponíveis imediatamente após a ramificação.",
    ]
  },
  {
    "version": "0.10.2",
    "date": "2026-08-24",
    "highlights": [
      "Mantém o conteúdo do chat e o Composer centralizados de forma confortável quando a barra lateral está recolhida.",
      "Prepara anexos de imagem grandes sem carregar o arquivo inteiro na memória, inclusive ao reproduzir o histórico.",
    ]
  },
  {
    "version": "0.10.1",
    "date": "2026-08-24",
    "highlights": [
      "Enfileira prompts enviados enquanto uma execução está ativa e os entrega em ordem sem perder o rascunho atual.",
      "Limita subagentes em segundo plano com tempos máximos de inatividade e duração total, e mostra quando uma delegação excede o tempo limite.",
      "Carrega históricos longos de sessões em páginas limitadas e busca mensagens anteriores conforme você rola para cima.",
    ]
  },
  {
    "version": "0.10.0",
    "date": "2026-08-21",
    "highlights": [
      "Permite configurar vários modelos por provedor e alternar entre eles diretamente no Composer.",
      "Gerencia os recursos do agente em um painel de configurações reprojetado, com menus e blocos de escopo mais claros.",
      "Expõe o histórico da área de transferência do host aos plugins como um novo recurso.",
      "Mantém sessões vazias de forma persistente para que possam ser exibidas e reutilizadas após reiniciar o aplicativo.",
      "Facilita o uso do seletor de modelos com uma hierarquia de provedores mais clara e rolagem estável.",
      "Sempre informa a contagem total de linhas nos resultados do Read, permitindo paginar arquivos grandes de forma confiável.",
      "Recupera transmissões limitadas por taxa com mais confiabilidade entre novas tentativas.",
      "Revela no gerenciador de arquivos os arquivos selecionados ao abri-los pelo painel Files.",
    ]
  },
  {
    "version": "0.9.1",
    "date": "2026-08-20",
    "highlights": [
      "Diferencia os ícones de projetos fixados para facilitar o reconhecimento na barra lateral.",
      "Evita que a atividade do subagente permaneça em Running após a conclusão.",
      "Alinha páginas e painéis de plugins ao restante da interface do aplicativo.",
      "Reduz a latência de digitação e envio no Composer.",
      "Torna a rolagem de transcrições longas mais suave e evita flashes ao trocar de sessão.",
      "Restaura a linha de apoio da tela inicial vazia e o layout do Composer alinhado à parte inferior.",
    ]
  },
  {
    "version": "0.9.0",
    "date": "2026-08-20",
    "highlights": [
      "Permite explorar arquivos do projeto no painel Files integrado e abri-los com o aplicativo padrão do sistema operacional.",
      "Adiciona ao painel de trabalho visualizações fornecidas por plugins e isoladas, mantendo visíveis a origem no marketplace e o status de versões retiradas.",
      "Remove o terminal interativo integrado, mantendo a saída do Bash na conversa e os shells interativos no terminal externo.",
      "Repete tentativas no próprio turno diante dos limites de taxa do provedor, sem duplicar mensagens do assistente, e oferece Continuar quando o orçamento de novas tentativas se esgota.",
      "Usa um resumo compacto do contexto para ver rapidamente o uso do modelo, das ferramentas, do cache e da compactação.",
      "Apresenta os cinco comandos principais de sessão com dicas localizadas de comandos de barra no Composer.",
      "Mantém alinhados os Composers da tela inicial e da conversa, enquanto as boas-vindas e as dicas de comandos alternam suavemente.",
    ]
  },
  {
    "version": "0.8.1",
    "date": "2026-08-19",
    "highlights": [
      "Permite entrar em várias contas de provedores e escolher qual conta usar para cada provedor.",
      "Usa os recursos de cada modelo para decidir quando há suporte a anexos de imagem.",
      "Permite escolher no Composer o nível de esforço de raciocínio para modelos que oferecem esse recurso.",
      "Mantém uma única instância do PI-Desktop por diretório de dados para evitar conflitos entre sessões.",
      "Organiza Settings em grupos mais claros e simplifica o gerenciamento de contas de provedores.",
      "Mantém os subagentes integrados alinhados ao modo de permissão da conversa principal.",
    ]
  },
  {
    "version": "0.8.0",
    "date": "2026-08-17",
    "highlights": [
      "Permite delegar tarefas a subagentes em segundo plano e aguardar os resultados sem bloquear a conversa.",
      "Aumenta para 10 o limite de subagentes em execução e aplica às tarefas delegadas o escopo de permissões de cada agente.",
      "Adiciona subagentes integrados de exploração e correção para tarefas comuns em segundo plano.",
      "Pergunta uma vez se fechar a janela deve minimizá-la para a bandeja ou encerrar o aplicativo e, em seguida, lembra a escolha.",
      "Permite que os painéis de plugins acompanhem o idioma e o modo de cor do aplicativo.",
      "Repete, no mesmo turno, tentativas após erros de limite de taxa durante a transmissão, em vez de interromper a resposta.",
      "Recupera execuções aprovadas de Plan após uma interrupção do sidecar.",
      "Evita que avisos de falha do sidecar interrompam uma janela que já foi fechada.",
    ]
  },
  {
    "version": "0.7.0",
    "date": "2026-08-15",
    "highlights": [
      "Restringe o acesso dos plugins aos arquivos dentro do escopo declarado por cada um e envia arquivos excluídos para a lixeira, facilitando a recuperação.",
      "Mostra o escopo de arquivos declarado por cada plugin junto às permissões.",
      "Limita as solicitações de rede dos plugins à lista de domínios permitidos declarada por cada um.",
      "Encaminha canais desconhecidos dos painéis de plugins para o próprio plugin, mantendo integrações mais avançadas em funcionamento.",
      "Elimina a oscilação da barra lateral ao recolhê-la.",
      "Ancora as edições do agente a linhas específicas para que uma edição interrompida seja recuperada corretamente, em vez de encerrar o turno sem aviso.",
      "Harmoniza a hierarquia tipográfica dos cartões para uma interface mais consistente.",
      "Atualiza o shell do desktop e o runtime do agente para as versões mais recentes do Electron e do pi.",
    ]
  },
  {
    "version": "0.6.0",
    "date": "2026-08-14",
    "highlights": [
      "Abre o inspetor de uso de contexto ao clicar, mostrando as estatísticas de tokens e cache.",
      "Alterna a visibilidade do painel de trabalho por um novo atalho de teclado.",
      "Mantém os rascunhos de novas tarefas fora do histórico até o envio da primeira mensagem.",
      "Adiciona um seletor global de fontes personalizadas e inclui fontes OFL para personalizar a tipografia.",
      "Lembra os plugins usados recentemente no lançador para agilizar o acesso.",
      "Adiciona ao menu de contexto a opção de copiar o caminho da sessão para o modo de desenvolvedor.",
      "Corrige problemas de corte no seletor de fontes e na restauração da fonte padrão do sistema.",
      "Mantém o PI-Desktop no Dock do macOS e no Cmd+Tab após fechar a janela.",
      "Mantém a transcrição do chat na posição mais recente quando o Composer é recolhido após o envio.",
      "Adiciona ao painel de trabalho um estado vazio real, com orientações mais claras.",
    ]
  },
  {
    "version": "0.5.11",
    "date": "2026-08-13",
    "highlights": [
      "Adiciona disponibilidade offline e atualização de metadados ao marketplace de plugins.",
      "Armazena em cache os rascunhos do Composer por conversa para recuperar sessões mais rapidamente.",
      "Localiza os títulos dos painéis de plugins e adapta o acabamento da janela do painel.",
      "Corrige a cor principal do mascote em superfícies escuras.",
      "Reduz a latência do atalho do lançador no macOS para agilizar as interações.",
    ]
  },
  {
    "version": "0.5.10",
    "date": "2026-08-13",
    "highlights": [
      "Aprimora o acabamento da janela do painel de plugins e as áreas seguras, mantendo o conteúdo longe dos controles nativos.",
      "Aprimora a hierarquia da página Plugins e reduz o texto de apresentação para deixar o fluxo de extensões mais claro.",
      "Usa o ícone de modelo de bandeja correto do macOS para uma aparência mais nítida na barra de menus.",
    ]
  },
  {
    "version": "0.5.9",
    "date": "2026-08-13",
    "highlights": [
      "Faz o modo Goal usar o gerenciamento automático de permissões para um fluxo de trabalho mais consistente.",
      "Prepara antecipadamente o lançador global de plugins para abri-lo mais rápido, mesmo quando outra aplicação está em foco.",
      "Fornece aos painéis de plugins janelas com acabamento nativo e controles confiáveis para minimizar, maximizar e fechar.",
      "Atualiza o site de documentação bilíngue com guias e especificações completos em inglês e chinês simplificado.",
    ]
  },
  {
    "version": "0.5.8",
    "date": "2026-08-12",
    "highlights": [
      "Restaura o lançador global de plugins do Windows com Alt+Space, mesmo quando outra aplicação está em foco.",
      "Mantém o PI-Desktop disponível na bandeja do sistema quando minimizado no macOS, Windows e Linux.",
      "Melhora a legibilidade dos menus de seleção nativos nos temas claro e escuro.",
    ]
  },
  {
    "version": "0.5.7",
    "date": "2026-08-12",
    "highlights": [
      "Adiciona perguntas asktool com fluxos de seleção única ou múltipla, respostas personalizadas, opção de pular e recusar.",
      "Mantém visível o progresso de perguntas múltiplas, com indicadores de respostas dadas, pendentes e ignoradas.",
      "Coloca perguntas interativas na mesma área de aprovação do Composer usada pelas aprovações de Plan e Goal.",
      "Simplifica os cartões de aprovação e lembra o modo escolhido para a próxima solicitação.",
    ]
  },
  {
    "version": "0.5.6",
    "date": "2026-08-11",
    "highlights": [
      "Abre plugins instalados pelo lançador global de teclado sem sair do espaço de trabalho atual.",
      "Recolhe os detalhes expandidos de raciocínio, ferramentas e subagentes para facilitar a leitura de conversas longas.",
      "Mantém as configurações de tarefas disponíveis durante turnos ativos e mostra a taxa de processamento após a parada.",
      "Aprimora a hierarquia dos cantos em toda a interface para agrupar elementos visuais com mais clareza.",
    ]
  },
  {
    "version": "0.5.5",
    "date": "2026-08-11",
    "highlights": [
      "Exibe subagentes paralelos e suas relações de tarefas diretamente na conversa.",
      "Mantém compactas as referências a arquivos colados e restaura seus chips após interromper um turno.",
      "Mantém os controles de modo disponíveis durante a criação da sessão e a transcrição fixada após o envio.",
      "Melhora a recuperação quando ferramentas nativas recebem um caminho de arquivo incorreto.",
      "Aprimora as ações no rodapé da barra lateral e os links com quebra de linha nas mensagens do usuário.",
    ]
  },
  {
    "version": "0.5.4",
    "date": "2026-08-08",
    "highlights": [
      "Aprimora o mascote da tela inicial vazia com mudanças de pose mais lentas durante a inatividade e reprodução contínua ao passar o cursor.",
    ]
  },
  {
    "version": "0.5.0",
    "date": "2026-08-07",
    "highlights": [
      "Executa subagentes limitados por uma ferramenta Task, com agentes definidos pelo usuário, modelos fixados, atribuição e persistência de sessão.",
      "Gerencia subagentes em Extensions, com recarga do registro e status somente leitura mais claro.",
      "Prepara e instala pontos de controle de contexto durante períodos de inatividade, preservando o histórico da transcrição e exibindo linhas de compactação e avisos.",
      "Adiciona o modo Goal como segundo modo de contrato e preserva referências a arquivos colados ao usar comandos de modo.",
      "Restaura painéis de subagentes e painéis controlados pelo host quando ele se reconecta, com diagnósticos menos ruidosos para encerramentos rotineiros.",
      "Aprimora o painel de trabalho e as superfícies de extensão com metadados, controles e contraste no tema escuro mais claros.",
    ]
  },
  {
    "version": "0.4.3",
    "date": "2026-08-05",
    "highlights": [
      "Conclui o fluxo do Plan exclusivo do modo Agent, com pontos de controle Markdown persistentes, aprovação e execução em fila.",
      "Adiciona servidores MCP e Skills com escopo de projeto, controlados por uma única opção de escopo em Extensions.",
      "Reforça as permissões de caminhos externos e o escopo da pesquisa nativa em todos os espaços de trabalho.",
      "Fecha as áreas de aprovação do Plan após a resolução e faz com que os comandos de resolução e modo troquem a sessão ativa.",
      "Compacta conversas longas automaticamente: preserva todas as mensagens na transcrição, marca cada compactação e avisa para que você decida se deseja iniciar uma nova sessão.",
    ]
  },
  {
    "version": "0.4.2",
    "date": "2026-08-03",
    "highlights": [
      "Mostra a taxa de acerto do cache de contexto no cabeçalho da transcrição do chat, para maior transparência.",
    ]
  },
  {
    "version": "0.4.1",
    "date": "2026-08-02",
    "highlights": [
      "Atualiza os links do GitHub Releases e do atualizador automático para apontarem ao repositório canônico do PI-Desktop.",
      "Atualiza a documentação do projeto, dos plugins e das versões para usar o nome do repositório PI-Desktop.",
    ]
  },
  {
    "version": "0.4.0",
    "date": "2026-08-01",
    "highlights": [
      "Os plugins agora podem fornecer skills, temas, servidores MCP, serviços residentes e um barramento de mensagens entre plugins.",
      "O SDK de plugins declara todos os novos tipos de capacidade para que os autores possam ativá-los no manifesto.",
      "O núcleo do host valida as contribuições de recursos e determina automaticamente as permissões de cada plugin.",
      "O prompt de sistema do agente agora inclui skills declaradas por plugins, permitindo que as conversas reconheçam as ferramentas disponíveis.",
      "Página Plugins reprojetada com seletor de modelos, recarga a quente ao salvar e ferramentas de autoria.",
      "Criar um plugin a partir de um template agora abre como projeto a pasta gerada pelo scaffolding.",
      "Menu do cabeçalho do painel de trabalho unificado, com controles mais simples e ações contextuais.",
      "Estilos divididos em arquivos parciais por superfície; CSS duplicado e não utilizado removido.",
    ]
  },
  {
    "version": "0.3.0",
    "date": "2026-07-31",
    "highlights": [
      "O arquivo de projetos de Settings agora exibe seções agrupadas (Pinned / All / Archived), com contagem por seção, pesquisa em tempo real e controles de ordenação.",
      "A largura do painel de trabalho encaixado é menor, melhorando as proporções do layout.",
      "Corrige o estilo do trilho do botão de alternância no tema claro.",
    ]
  },
  {
    "version": "0.2.11",
    "date": "2026-07-31",
    "highlights": [
      "A Pesquisa global agora encontra chats, páginas, configurações e comandos integrados ou de plugins em um só lugar.",
      "Os controles de aparência agora usam cartões de pré-visualização de tema e idioma, e o idioma automático acompanha corretamente a localidade do sistema operacional.",
      "Settings agora tem seções dedicadas de IA e atalhos para facilitar a navegação.",
      "O agente agora carrega instruções de projeto AGENTS.md/CLAUDE.md em camadas, com editores para AGENTS.md global e do projeto.",
      "O arquivo de projetos agora pesquisa títulos de sessões e mostra atividades da mais recente para a mais antiga, contagem de sessões, horários e histórico expansível.",
      "Corrige uma falha na inicialização do desktop causada por uma regressão no preload em sandbox.",
      "Reduz em cerca de 55% o tamanho auditado do aplicativo macOS descompactado, mantendo o realce de sintaxe offline e o suporte ao terminal nativo.",
    ]
  },
  {
    "version": "0.2.10",
    "date": "2026-07-30",
    "highlights": [
      "Adiciona uma barra superior de conversa no estilo Codex/WorkBuddy, com controles aprimorados.",
      "Aprimora a transcrição do chat e o estilo da prosa Markdown para facilitar a leitura.",
      "Unifica o cabeçalho do painel de trabalho com o menu de contexto e anima o recolhimento da barra lateral.",
      "Combina os lançadores de ferramentas em um menu suspenso de criação para simplificar a interface.",
      "Encaixa o painel de trabalho na janela fixa, em vez de expandi-la.",
      "Aprimora os controles da barra superior: alternância para remover duplicatas, proteção dos controles e alinhamento no macOS.",
    ]
  },
  {
    "version": "0.2.8",
    "date": "2026-07-29",
    "highlights": [
      "Os avisos de atualização e Settings agora abrem notas de versão completas e localizadas.",
      "As animações de expansão e recolhimento do painel de trabalho estão mais suaves.",
      "Conversas longas compactam lotes grandes de resultados de ferramentas com mais confiabilidade.",
    ]
  },
  {
    "version": "0.2.7",
    "date": "2026-07-28",
    "highlights": [
      "Respostas Markdown podem exibir imagens, áudio e vídeo em linha.",
      "Imagens remotas são exibidas com a política de segurança de conteúdo atualizada.",
      "A marcação de mídia é sanitizada, permitindo somente tags seguras.",
    ]
  },
  {
    "version": "0.2.6",
    "date": "2026-07-28",
    "highlights": [
      "Pontos de controle de contexto no limite de cada turno compactam conversas longas sem ocultar o histórico.",
      "Torna a troca de conversas mais fluida com transcrições em cache e um quadro estável.",
      "As ferramentas encaixadas mantêm largura fixa para que o chat continue legível ao lado do painel de trabalho.",
      "O menu Project pode abrir a pasta no gerenciador de arquivos do sistema.",
      "As linhas de prompt do Composer deixam de exibir um ícone de marca no início.",
    ]
  },
  {
    "version": "0.2.5",
    "date": "2026-07-28",
    "highlights": [
      "Navegação do painel de trabalho reprojetada com um trilho de ferramentas mais claro.",
      "O redimensionamento da janela considera o painel para manter o layout previsível.",
      "As renderizações em streaming são isoladas para interações mais rápidas.",
      "Novas sessões de raciocínio usam por padrão o nível máximo disponível.",
      "Após o envio, a transcrição continua posicionada na mensagem mais recente.",
    ]
  },
  {
    "version": "0.2.4",
    "date": "2026-07-28",
    "highlights": [
      "Os chips do Composer mantêm totalmente visíveis os caracteres descendentes.",
      "Atualiza o pi-ai para modelos Claude mais recentes, incluindo suporte ao Opus 5.",
    ]
  },
  {
    "version": "0.2.3",
    "date": "2026-07-28",
    "highlights": [
      "Textos do Shell reescritos em linguagem simples para usuários em todos os idiomas.",
      "Aprimoramentos na seleção, nos rótulos CJK e na animação ao passar o cursor.",
      "Acabamentos nas superfícies claras do painel de trabalho e de Settings.",
      "Instalações de pré-lançamento agora encontram versões estáveis mais recentes no GitHub Releases.",
    ]
  },
  {
    "version": "0.2.2",
    "date": "2026-07-27",
    "highlights": [
      "Marketplace de plugins com catálogo remoto oficial e painéis de detalhes.",
      "Painéis de plugins isolados e APIs de alto risco sujeitas a controle de acesso.",
      "Permite criar projetos ou sessões clicando com o botão direito nas barras de ferramentas das seções.",
      "Aprimoramentos na tela inicial, na fluidez das animações e na localização (i18n).",
      "A navegação superior do painel de trabalho permite clicar com o botão direito para abrir ferramentas.",
    ]
  },
  {
    "version": "0.2.1",
    "date": "2026-07-27",
    "highlights": [
      "As ferramentas do painel de trabalho são mantidas por conversa.",
      "A entrada de Review fica vinculada à sessão em que as edições foram feitas.",
    ]
  },
  {
    "version": "0.2.0",
    "date": "2026-07-27",
    "highlights": [
      "A barra lateral separa projetos e sessões, com status de tarefa mais claro.",
      "Permite ramificar ou editar respostas do assistente; barras de ferramentas de mensagens usam apenas ícones.",
      "Adiciona acesso à revisão do espaço de trabalho após edições bem-sucedidas em arquivos.",
      "Mapeamentos de atalhos de teclado e modo de desenvolvedor para DevTools.",
      "O catálogo de modelos pi é a referência oficial para modelos de provedores.",
      "O controle de raciocínio fica ao lado do modo no Composer.",
    ]
  },
  {
    "version": "0.1.1",
    "date": "2026-07-26",
    "highlights": [
      "Primeiro lançamento público: cliente desktop de agente de programação com IA, com foco no uso local.",
      "Modos Chat e Agent com respostas em streaming, níveis de raciocínio e gerenciamento de modelos.",
      "Ferramentas de espaço de trabalho com controle de permissões, terminal, navegador e revisão do Git.",
      "Núcleo do host em Rust para armazenamento, segredos, sessões e notificações.",
      "Base para plugins e interface bilíngue em inglês / 简体中文.",
      "Verifica atualizações no GitHub Releases (no aplicativo quando houver suporte).",
    ]
  }
];
