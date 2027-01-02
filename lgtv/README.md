# Minha TV: tela inicial própria para TV LG (webOS com root)

Uma tela inicial feita por você para a TV LG, minimalista e com **temas**
que você troca pelo controle: Diablo IV (o inicial), Duna, Van Gogh e Noite. Ela é
um **app separado**: a tela inicial da LG continua instalada e intocada, e
você pode remover a Minha TV a qualquer momento.

- **`app/`** — a tela (HTML/CSS/JS). Para personalizar, comece por
  [`app/config.js`](app/config.js); os temas ficam em `app/themes/`.
- **`service/`** — serviço que roda **como root** na TV e lista/abre os apps
  com permissão total (um app comum não pode listar todos os apps).
- **`install.sh`** — empacota, instala pela rede (SSH) e dá root ao serviço.
- **`install-dev.sh`** — instala sem root, pelo Modo Desenvolvedor da LG
  (seção 2.1).
- **`tv/autostart.sh`** — opcional: abre a Minha TV quando a TV liga.
- **`tv/home.sh`** — opcional: faz o botão Home abrir a Minha TV (e desfaz).
- **`pull-home.sh`** — copia a tela inicial da LG da TV para o computador, só
  lendo, para engenharia reversa (seção 5).

## 1. Preparar a TV (uma vez)

1. Faça o root com o método da sua versão de firmware, seguindo o
   [guia do webOS Homebrew](https://www.webosbrew.org/rooting/). Ao final, a
   TV tem o app **Homebrew Channel**.
2. Abra o **Homebrew Channel → Settings** e confira que **Root status** está
   ok e que o **SSH Server** está ligado.
3. Anote o IP da TV em **Configurações → Rede**.
4. No computador, teste: `ssh root@IP-DA-TV`. Se a senha nunca foi trocada,
   troque-a (`passwd`) ou use uma chave SSH: com o SSH ligado, qualquer um na
   sua rede que saiba a senha padrão entra como root na TV.

Também precisa de Node.js 22+ no computador (o mesmo usado pelo REA).

## 2. Instalar

```bash
./lgtv/install.sh IP-DA-TV
```

O script gera o pacote (`lgtv/dist/*.ipk`), envia, instala, dá root ao
serviço e abre a Minha TV. Rode o mesmo comando para atualizar depois de
mudar algo. Sem o Mac, dá para atualizar pelo celular (veja
[Atualizar sem computador](#atualizar-sem-computador)).

Para a Minha TV virar a **home de verdade** — abrir quando a TV liga e quando
você aperta o botão **Home** do controle:

```bash
./lgtv/install.sh IP-DA-TV --autostart --home
```

Dá para usar só um dos dois (`--autostart` ou `--home`).

Para remover tudo (o app, o início automático, e o botão Home volta para a
LG):

```bash
./lgtv/install.sh IP-DA-TV --uninstall
```

Sem computador por perto, o `.ipk` também sai no GitHub em **Actions → LG TV**
(artefato `minha-tv-ipk`) e pode ser instalado pelo
[webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop). Nesse
caso o serviço só ganha root depois de um `install.sh` ou de reiniciar a TV
com o início automático instalado; até lá a tela mostra **sem root** no topo.

## 2.1 Sem root: Modo Desenvolvedor da LG

Dá para instalar sem root, com a ferramenta oficial da LG
([webOS TV CLI](https://webostv.developer.lge.com/develop/tools/cli-introduction)).
Diferenças em relação ao root:

- A TV pode não deixar o app ler a lista de apps instalados. Nesse caso a
  Minha TV usa a lista `knownApps` do [`app/config.js`](app/config.js)
  (YouTube, Netflix, HDMI...), que você pode editar. Abrir apps funciona.
- O Modo Desenvolvedor expira: abra o app **Developer Mode** na TV e use
  **Extend** a cada poucos dias. Se ele expirar, a TV apaga os apps de
  desenvolvedor e é preciso instalar de novo.
- Não abre sozinha quando a TV liga (`--autostart` precisa de root).

**Uma vez**, com o app **Developer Mode** ligado na TV (**Dev Mode Status**
e **Key Server** ligados):

```bash
npm install -g @webos-tools/cli
```

```bash
ares-setup-device --add tv -i "host=IP-DA-TV" -i "port=9922" -i "username=prisoner"
```

```bash
ares-novacom --device tv --getkey
```

O último comando pede a **passphrase** que aparece no app Developer Mode da
TV (seis letras e números).

**Para instalar ou atualizar:**

```bash
./lgtv/install-dev.sh
```

Para descobrir o id de um app e pô-lo no `knownApps`: abra o app na TV e
rode `ares-launch --device tv --running`.

## 3. Usar

A tela é o wallpaper do tema com uma fileira de apps embaixo, em abas:
**Favoritos**, **Todos os apps**, **Entradas**, **Temas** e **Papel de
parede**. Os apps aparecem como cartões simples, com um ícone do tipo (TV,
entrada, jogo, vídeo, música, navegador, configurações) e o nome.

- **Entradas** lista as entradas da TV com os nomes que você deu a elas (ex.:
  "XBOX"), vindas do gerenciador de entradas da TV. O **ponto colorido**
  marca a entrada que está mandando imagem agora.
- **Sem sinal:** se a entrada escolhida não tiver imagem (o TV Box ou o Xbox
  desligado), em vez da tela "Sem Sinal" da LG volta a Minha TV, com uma tela
  própria que diz qual entrada está sem sinal e oferece **Tentar de novo**
  (depois de ligar o aparelho) e **Voltar ao início**. O mesmo vale se o
  aparelho desligar enquanto você assiste.
- **Descanso:** depois de 30 segundos sem usar o controle, fica só o wallpaper
  e a hora. Qualquer botão traz o resto de volta (esse primeiro toque não
  abre nada). O tempo muda em `idleSeconds` no `config.js` (0 desliga).

| Controle | O que faz |
| --- | --- |
| Setas | andar; nas abas, trocar a fileira |
| OK | abrir o app, ou aplicar o tema na aba **Temas** |
| Segurar OK, ou botão **vermelho** | fixar/soltar o app dos favoritos |
| Botão **verde** | recarregar a lista de apps |
| Voltar | volta para o topo (a tela não fecha) |
| Ponteiro do Magic Remote | apontar e clicar também funciona |

O aviso **sem root** aparece no topo quando o serviço está sem root; aí falta
rodar o `install.sh`.

## 3.1 Configurar pelo celular

Com o `--autostart`, a TV também roda uma página para o celular. Ela serve de
**controle remoto e teclado** (veja abaixo). Sem computador e sem reinstalar,
nela você também troca:

- o **tema** e o **vídeo de cada tema**;
- os **favoritos** e a ordem deles;
- o **descanso**: o tempo e as **fotos**;
- o **clima**;
- o **box UniTV**. A TV muda na hora, e
o que você muda pelo controle aparece no celular também.

O link aparece:

- no fim do `./lgtv/install.sh IP-DA-TV --autostart --home`, e
- na própria TV, nas abas **Temas** e **Papel de parede**, como texto e como
  **QR code**: aponte a câmera do iPhone para a tela e toque no link que
  aparece.

Ele tem a forma `http://IP-DA-TV:8787/#t=CÓDIGO`. Abra no celular (no mesmo
Wi-Fi) e use **Adicionar à tela inicial** para virar um app. O código é o que
impede outra pessoa na rede de mexer na sua TV: só quem tem o link entra.

### Controle e teclado

A primeira seção da página é um controle:

- as setas e o **OK**, **Voltar**, **Início**, **Sair**;
- o volume e o **Mudo**;
- voltar, tocar e pausar.

As setas e o volume repetem enquanto você segura. Em **Digitar na TV**, o que
você escreve vai para o campo de texto aberto na tela da TV (a busca do
YouTube, uma senha de Wi-Fi…). **Enviar ↵** confirma.

Na primeira vez que você usa, a TV pergunta se pode deixar um app controlá-la.
Aceite com o controle da LG; das próximas vezes ela não pergunta mais. Se
aparecer o aviso de **LG Connect Apps**, ligue essa opção nas configurações de
rede da TV.

### Relógio da LG

A TV (webOS 4) ainda aplica o horário de verão que o Brasil acabou em 2019: de
novembro a fevereiro, os menus, o guia e os apps da LG mostram uma hora a mais.
A Minha TV corrige isso sozinha, e a seção **Relógio da LG** da página do
celular mostra o resultado:

- ela troca o fuso da TV por um da própria lista da LG com o mesmo horário e
  sem horário de verão: **São Paulo → Belém** (UTC−3); Campo Grande e Cuiabá →
  Manaus (UTC−4). No menu da LG o fuso passa a aparecer como Belém;
- confere de novo a cada hora, caso o menu ou a transmissão ponham o fuso de
  volta;
- **Como a LG deixou** desfaz: o fuso volta para o que estava antes (ele fica
  guardado em `/var/lib/webosbrew/minha-tv/clock.json`).

### Atualizar sem computador

Dá para atualizar de dois lugares:

- **Na TV**, pelo controle: na aba **Temas**, o último bloco é **Atualizar**.
  Ele mostra a versão instalada; OK procura a versão nova e instala.
- **No celular**: no fim da página, **Atualizar a Minha TV**.

**Aviso de versão nova**: dois minutos depois de ligar, e depois uma vez por
dia, a TV confere o GitHub sem instalar nada. Quando há versão nova:

- a aba **Temas** e o bloco **Atualizar** ganham uma bolinha;
- o bloco mostra "Nova versão: X";
- um aviso aparece na tela;
- a página do celular diz a versão que está esperando.

Instalar continua sendo com OK ou com o botão do celular.

Os dois fazem a mesma coisa: baixam a versão mais nova do GitHub e instalam
na TV. A Minha TV fecha, volta com root e abre de novo. Cada passo aparece na
tela (e no celular) e, no fim, de qual versão para qual foi. Temas, escolhas,
favoritos e os vídeos e fotos de fundo continuam.

De onde vem: a cada mudança na `main`, o workflow **LG TV** publica o pacote na
release fixa `lgtv-latest` (`minha-tv.ipk` e `version.json`). A TV só instala
uma versão **mais nova** que a dela (pelo número em `app/appinfo.json`) e só
se o tamanho e o SHA-256 do arquivo baixado baterem com o `version.json`.

- Precisa do `--autostart` (é ele que roda o servidor que faz a atualização)
  e, uma vez, de uma versão com o botão (1.14.0 no celular, 1.15.0 na TV)
  instalada pelo `install.sh`.
- Os vídeos de fundo não estão no GitHub (veja
  [Imagem ou vídeo de fundo](#imagem-ou-vídeo-de-fundo)): a TV os guarda
  durante a instalação e os devolve depois.
- O que vale é o `config.js` do GitHub: uma mudança feita só no `config.js`
  do Mac se perde na atualização pelo celular. As escolhas feitas na TV e no
  celular ficam salvas à parte e não mudam.

### Fotos no descanso

Na seção **Descanso** da página do celular, **Adicionar fotos** manda uma ou
várias fotos do iPhone para a TV. Elas são reduzidas no celular, como as dos
temas. No descanso, as fotos passam uma depois da outra, em ordem embaralhada
e com a hora por cima, como um porta-retratos:

- **Ligado/Desligado** liga ou desliga as fotos; sem fotos, fica o wallpaper.
- **Cada foto fica** 10 s, 20 s, 1 min ou 5 min.
- Tocar numa foto troca entre **Preencher** e **Inteira** (com preto em volta);
  foto em pé já vai como inteira.
- O ✕ tira a foto da TV.

Enquanto as fotos estão na tela, o vídeo de fundo para, e volta quando a TV
acorda. As fotos ficam em `/var/lib/webosbrew/minha-tv/album/` (até 300) e
continuam depois das atualizações.

### Clima

Na seção **Clima**, procure a cidade e toque nela. O estado e o país aparecem
para diferenciar cidades com o mesmo nome. A TV mostra, ao lado do relógio, um
ícone, a temperatura e a máxima/mínima do dia; no descanso, uma linha embaixo
da data. A TV busca a cada 30 minutos, de cada fonte o que ela tem de melhor:

- **Agora**: o que a estação automática do [INMET](https://portal.inmet.gov.br)
  mais perto da cidade **mediu** na última hora (em Diamantina, a A537, no
  aeroporto). Sem estação a até 30 km, ou com a hora vazia ou com mais de 2
  horas, vale o METAR do aeroporto mais perto
  ([aviationweather.gov](https://aviationweather.gov/data/api/)); sem nenhum
  dos dois, a temperatura do modelo do [Open-Meteo](https://open-meteo.com).
  O céu da hora sai da chuva e do sol que a estação mediu (ela não tem sensor
  de nuvens, então é uma estimativa).
- **Máxima e mínima**: a previsão do
  [CPTEC/INPE](https://www.cptec.inpe.br) para a cidade (pela
  [BrasilAPI](https://brasilapi.com.br)); fora do Brasil, ou se o CPTEC não
  responder, a do Open-Meteo.

O celular diz de onde veio cada número ("Medido na estação do INMET A537 às
11:00"). O endereço do INMET não é uma API documentada (é o que o site deles
usa) e só responde de dentro do Brasil; se ele sair do ar, a TV cai nas outras
fontes sozinha. Nenhuma fonte pede conta ou chave.

Os ícones animados são os [Meteocons](https://github.com/basmilius/weather-icons),
de Bas Milius (licença MIT, em `app/weather/LICENSE`).

**Tirar o clima da TV** desliga.

### Box UniTV

Na seção **Box UniTV**, escolha em qual entrada o box está ligado e cole o link
que o app **Controle UniTV** mostra no box (`http://IP-DO-BOX:8787/#t=…`, veja
[`unitv/`](../unitv/README.md)). Na TV:

- essa entrada vira o bloco **UniTV**, com o ícone do box, na aba **Entradas**;
  segure OK nele para favoritar e ele fica na home;
- com o bloco selecionado, o canto do QR code mostra o **controle do box**:
  aponte a câmera e o celular abre o controle do box.

Na página do celular, **Abrir o controle do box** abre o mesmo link.

### Criar temas pelo celular

Na seção **Criar tema** da página: dê um nome, escolha uma fonte e uma foto ou
um vídeo do iPhone. A página sugere a **cor de destaque a partir da própria
imagem** (dá para trocar). Ao criar, o arquivo vai para a TV e o tema já entra
em uso. Nos temas criados assim, a seção **Papel de parede** ganha
**Adicionar foto ou vídeo**, um ✕ por arquivo e **Apagar este tema**.

**Na tela**: cada foto ou vídeo pode **preencher a tela** (corta as sobras
nas bordas) ou aparecer **inteiro, com preto** em volta. A página sugere pelo
formato do arquivo: foto em pé ou quadrada → inteira; deitada → preencher.
Depois, em **Papel de parede**, o botão **Preencher**/**Inteira** de cada
arquivo troca na hora.

Fotos maiores que a tela são **reduzidas no celular antes de enviar** (uma
foto de 12 MP vai com o tamanho que ainda preenche 1920×1080), então o envio
é rápido e a TV não precisa decodificar a foto inteira. GIFs e vídeos vão
como estão.

A TV confere cada arquivo pelo conteúdo (não pelo nome) antes de aceitar:

| Aceita | Recusa (com o motivo) |
| --- | --- |
| foto JPG, PNG ou GIF | vídeo `.MOV` do iPhone |
| vídeo MP4 (H.264) até 1920×1080 | vídeo em HEVC (H.265) |
| vídeo WebM | vídeo acima de 1080p (ex.: 4K) |
| até 50 MB por arquivo | arquivo de outro tipo, ou sem espaço livre na TV |

Os vídeos gravados com a câmera do iPhone saem em `.MOV`/HEVC e a TV não toca;
para eles, converta antes para MP4 1080p (veja "Imagem ou vídeo de fundo").
Os temas criados ficam em `/var/lib/webosbrew/minha-tv/themes/` (até 30 temas,
12 arquivos cada) e somem com o `--uninstall`.

As escolhas ficam guardadas na TV em `/var/lib/webosbrew/minha-tv/` e passam
por cima do `config.js`: reinstalar o app não as apaga; o `--uninstall` apaga.

## 4. Temas e personalização

O tema escolhido na aba **Temas** fica salvo na TV. O tema inicial, o nome,
os favoritos iniciais e os apps escondidos ficam em
[`app/config.js`](app/config.js). Depois de mudar qualquer arquivo,
`./lgtv/install.sh IP-DA-TV` de novo.

### Home limpa (só o wallpaper)

Por padrão a home fica **limpa**: só o wallpaper em loop, o relógio e a
fileira de apps embaixo, sem o título grande do tema. Para trazer o título
de volta, use `showHero: true` no [`app/config.js`](app/config.js).

### Imagem ou vídeo de fundo

Cada tema tem um fundo desenhado pelo próprio app e aceita uma imagem ou um
vídeo por cima. Salve o arquivo **no computador**, antes de instalar, na pasta
do tema, com o nome `fundo` e uma destas extensões:

| Tema | Pasta |
| --- | --- |
| Diablo IV | `lgtv/app/themes/diablo4/` |
| Duna | `lgtv/app/themes/duna/` |
| Van Gogh | `lgtv/app/themes/vangogh/` |
| Noite | `lgtv/app/themes/noite/` |

| Arquivo | Recomendação |
| --- | --- |
| `fundo.mp4` | vídeo H.264, 1920×1080, 30 fps, **sem faixa de áudio**, laço curto (10–30 s), até uns 30 MB |
| `fundo.webm` | vídeo VP9, mesmas medidas (só TVs mais novas tocam VP9) |
| `fundo.gif` | funciona, mas GIF é pesado e com poucas cores: prefira MP4 |
| `fundo.jpg` / `fundo.png` | imagem 1920×1080, até uns 2 MB |

Dá para ter **um vídeo e uma imagem** na mesma pasta: a imagem aparece na
hora e vira a miniatura do tema na aba **Temas**, e o vídeo entra por cima
assim que carrega. Entre vídeos vale o mp4 antes do webm; entre imagens, gif,
jpg e depois png. A escolha é sua e **não é aleatória**: cada tema toca sempre
o mesmo arquivo.

**Trocar o vídeo pela TV (aba Papel de parede).** Guarde vários vídeos na
pasta do tema e liste-os em `wallpapers` no `theme.js` do tema (os temas
Diablo IV e Duna já vêm com os seus). Aí, na TV, a aba **Papel de parede**
mostra as opções do tema atual e você escolhe com o controle; a escolha fica
salva na TV. "Desenhado (sem vídeo)" usa o fundo animado do app.

**Escolher no computador (opcional).** Guarde todos na pasta do tema
e escolha um no `background` do [`app/config.js`](app/config.js):

```js
background: {
  diablo4: '1-lilith-hell-gate-diablo-4-4k-animated-wallpaper.mp4',
  duna: 'dune-film-2021-4k-animated-wallpaper.mp4'
}
```

Só o arquivo escolhido precisa estar na pasta; os outros só ocupam espaço no
pacote. Sem `background`, o tema usa o `fundo.mp4`/`fundo.jpg`.

**TVs antigas e vídeos 4K.** Modelos mais simples (como o UM7520, de 32 bits)
podem não conseguir tocar vídeo 4K: nesse caso a tela cai no fundo desenhado
(com brasas/estrelas animadas), que parece "aleatório". Converta o vídeo para
1080p com o ffmpeg (no Mac, `brew install ffmpeg`):

```bash
ffmpeg -i entrada.mp4 -vf scale=1920:-2 -an -c:v libx264 -crf 22 -preset slow fundo.mp4
``` O vídeo toca **sempre mudo** e em laço, mesmo que o arquivo tenha som.
Mesmo assim, tire a faixa de áudio: a TV pode reservar o decodificador de
áudio só por ela existir. Se o vídeo tiver som, o `install.sh` avisa e mostra
o comando:

```bash
ffmpeg -i fundo.mp4 -c copy -an sem-som.mp4 && mv sem-som.mp4 fundo.mp4
```

Quando você abre outro app, o vídeo é descarregado (não só pausado), para não
ocupar o decodificador de vídeo da TV que o outro app vai usar; ele volta
quando a Minha TV aparece de novo.

O `install.sh` coloca o arquivo dentro do app. Com imagem ou vídeo, o
ornamento desenhado (runas, espirais) some, porque o arquivo já tem o próprio
desenho; o texto continua legível por causa do escurecimento à esquerda e
embaixo.

Esses arquivos **ficam fora do git** de propósito (`.gitignore`): este
repositório é público, e um wallpaper ou vídeo de jogo, por exemplo, é arte
da Blizzard, que não pode ser redistribuída. Por isso o `.ipk` do GitHub
Actions vem sem eles; para ter os seus, instale pelo `install.sh`.

O tema **Van Gogh** já mostra *A Noite Estrelada* (1889, domínio público),
carregada da Wikimedia Commons quando a TV está online. Um `fundo.*` seu tem
prioridade sobre ela.

### Criar um tema

1. Copie uma pasta de `app/themes/` (por exemplo, `noite`) com outro nome.
2. No `theme.js` dela, troque `id` (igual ao nome da pasta), nome, textos,
   cores, fonte e fundo. Opcionais: `ornament` (`runes` ou `swirls`) e
   `particles` (`rise` para brasas, `twinkle` para estrelas).
3. Acrescente a linha do tema no fim de `app/index.html`, junto das outras
   `themes/.../theme.js`.

Os testes (`node --test "lgtv/**/*.test.mjs"`) avisam se faltar algo no tema
ou a linha no `index.html`.

Se a TV ficar lenta com as animações, use `effects: false` no `config.js`.

Para ver a tela no computador antes de instalar, abra `lgtv/app/index.html`
no Chrome com a janela em 1920×1080. Fora da TV não há lista de apps, então
ela mostra a mensagem de erro no lugar dos apps.

## 5. Engenharia reversa da tela da LG

```bash
./lgtv/pull-home.sh IP-DA-TV
```

Copia para `lgtv/re/DATA/`, **sem alterar nada na TV**:

- o app de tela inicial da LG (`com.webos.app.home` ou, em versões antigas,
  `com.webos.app.launcher`), que é um app web em JavaScript;
- as permissões dele no barramento do sistema (`luna-service2`) e a
  configuração do gerenciador de telas, que decide o que o botão **Home** abre;
- versão do firmware e a lista de apps como o sistema a vê.

Esses arquivos são da LG: ficam fora do git (`lgtv/re/` está no
`.gitignore`). Com eles dá para ver quais chamadas internas a tela da LG usa
(por exemplo, apps recentes e entradas HDMI ativas) e como o botão Home é
encaminhado, para trazer isso para a Minha TV sem mexer na tela original.

## Como funciona

- O app fala com o sistema pelo barramento `luna://` do webOS. Primeiro ele
  chama o próprio serviço (`io.github.marianovale.lgtv.service`), que roda como
  root; se o serviço não responder, tenta o sistema direto.
- O root vem do `elevate-service` do Homebrew Channel, que o `install.sh` roda
  depois de instalar e o `autostart.sh` repete a cada boot.
- O início automático é um script em `/var/lib/webosbrew/init.d/minha-tv`, que
  o Homebrew Channel executa no boot. Ele espera a interface da TV subir e
  abre a Minha TV.
- Com o **Início rápido+** (Quick Start+), desligar pelo controle não desliga
  a TV de verdade: ela dorme (`Suspend`) e, ao ligar, volta para a última
  entrada — que pode estar sem sinal (ex.: o Xbox, que desligou a TV junto pelo
  HDMI-CEC). Por isso o mesmo script **continua rodando** e acompanha o estado
  de energia (`com.webos.service.tvpower`): quando a TV acorda, ele espera a
  TV restaurar a entrada e abre a Minha TV por cima.
  - Só age se o **início automático da página inicial** da LG estiver ligado
    (`homeAutoLaunch`, que o `--home` liga) e a página inicial for a Minha TV.
    Desligar essa opção no menu da LG desliga também esse comportamento.
  - **Não** age quando foi um aparelho HDMI que ligou a TV (HDMI-CEC, ex.: ligar
    o Xbox liga a TV): aí a imagem do aparelho tem prioridade.
  - O `install.sh --autostart` reinicia o script na hora (sem reiniciar a TV) e
    o `--uninstall` o para.
- O botão Home usa a configuração do sistema `general.defaultApps.home`, a
  mesma que a LG usa para escolher entre as telas dela (`com.webos.app.home` e
  `com.webos.app.fullhome`; veja `/etc/init.d/home_launcher.sh` na TV).
  `--home` guarda o valor original em `/var/lib/webosbrew/minha-tv-home.orig`
  e troca para a Minha TV, e também liga o início automático da página
  inicial (original guardado em `minha-tv-autolaunch.orig`); `--uninstall`
  devolve os dois. **Nenhum arquivo
  da LG é alterado** — é só uma configuração. Reiniciar **não** desfaz; quem
  desfaz é o `--uninstall` (ou `sh home.sh restore` na TV).
- Se algo der errado com o botão Home, o SSH continua funcionando, então dá
  sempre para desfazer pelo computador:

  ```bash
  ssh -o HostKeyAlgorithms=+ssh-rsa -o PubkeyAcceptedAlgorithms=+ssh-rsa root@IP-DA-TV "sh -s restore" < lgtv/tv/home.sh
  ```
- A página do celular é servida por `service/server.js`, que o mesmo script de
  boot roda (com o Node.js da TV, como root) e reinicia se parar. Ele escuta na
  porta 8787 de todas as interfaces; a página é pública, mas toda a API exige o
  código de acesso (`?t=` ou o cabeçalho `X-Token`). O código e as escolhas
  ficam em `/var/lib/webosbrew/minha-tv/` (`token`, só leitura para o root, e
  `settings.json`). Cada mudança é validada contra o que o app oferece (temas,
  vídeos listados em `wallpapers`, ids de apps) antes de ser salva, e é enviada
  na hora (Server-Sent Events) para a TV e para outros celulares abertos.
- A Minha TV pergunta ao serviço onde está a página (`phoneLink`), lê as
  escolhas salvas e escuta as mudanças. Na primeira vez, ela manda para o
  servidor o que já tinha (tema, favoritos, vídeos), para nada se perder. Sem o
  servidor (ex.: Modo Desenvolvedor), tudo continua funcionando só na TV.
- O relógio usa o fuso que a TV informa
  (`com.palm.systemservice/time/getSystemTime`). As regras de fuso de um webOS
  de 2019 (do sistema e do navegador) ainda têm o horário de verão do Brasil,
  extinto em 2019, e mostram a hora adiantada de novembro a fevereiro. Quando a
  TV diz que está em horário de verão num fuso brasileiro que não tem mais
  (`America/Sao_Paulo`, `Campo_Grande`, `Cuiaba`), a Minha TV tira essa hora.
  Sem resposta da TV, vale a hora do navegador.
- A atualização pelo celular fica em `service/update.js`, dentro do servidor
  (root). Ele lê o `version.json` da release `lgtv-latest`, baixa o
  `minha-tv.ipk` (o GitHub redireciona para o servidor de arquivos dele),
  confere o tamanho e o SHA-256 e instala com o mesmo instalador da LG que o
  `install.sh` usa (`appInstallService/dev/install`). Ele também guarda os
  arquivos de `themes/` que o pacote não tem: o instalador apagaria os fundos
  que vieram do Mac. Eles vão para `/var/lib/webosbrew/minha-tv/update-keep/`
  e voltam depois. Se o servidor parar no meio, ele os devolve quando abrir de
  novo. O Node.js da TV é antigo e não conhece as autoridades de certificado
  que o GitHub usa hoje (o erro era `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`); por
  isso o pacote leva as raízes públicas necessárias em `service/certs.pem`, que
  o servidor usa junto com as do sistema da TV. Depois o servidor roda o `elevate-service`, põe o `autostart.sh` novo
  (que vem no pacote) no lugar do antigo e reinicia o script de boot como o
  `install.sh --autostart`, que sobe o servidor novo e abre a Minha TV.
- O aviso de versão nova é o mesmo `update.js` lendo só o `version.json`
  (`update.check()`), dois minutos depois de o servidor subir e a cada 24 h.
  Os downloads HTTPS (GitHub e clima) passam por `service/net.js`, que usa as
  raízes de `certs.pem`.
- O álbum do descanso é `service/album.js` (fotos conferidas pelo conteúdo,
  só imagens). A tela carrega cada foto antes de mostrá-la e pula a que
  falhar.
- O clima é `service/weather.js`: procura a cidade (geocoding do Open-Meteo,
  que dá o estado e o país), acha o código do IBGE e o do CPTEC da cidade uma
  vez, e a cada busca junta a medição (INMET ou METAR, só se tiver até 2 horas
  e for de até 30 km) com a previsão do dia (CPTEC, ou Open-Meteo). Passa
  adiante só o que a TV mostra, com a fonte de cada parte; dia ou noite vem da
  altura do sol no lugar. Se tudo falhar, a TV continua mostrando a última.
- O relógio da LG é `service/clock.js`. Ele lê e troca a preferência
  `timeZone` do serviço de sistema (`com.palm.systemservice`), que é a dona do
  `/etc/localtime`, com a entrada da própria lista da TV
  (`/usr/palm/ext-timezones.json`), e confere com `getSystemTime` que a TV
  passou a usar o novo fuso.
- O controle pelo celular é `service/ssap.js`. Ele fala com a API que o webOS
  abre para apps de controle remoto (a mesma do app da LG para celular): uma
  WebSocket na porta 3000 da própria TV. Na primeira conexão ele se apresenta
  com o manifesto de [`lgtv2`](https://github.com/hobbyquaker/lgtv2) (licença
  MIT, em `service/ssap-pairing.json`), a TV pede a sua permissão e devolve
  uma chave, que fica em `/var/lib/webosbrew/minha-tv/ssap-key`. Os botões vão
  pelo canal de botões (`getPointerInputSocket`) e o texto pelo teclado da TV
  (`com.webos.service.ime`).
- O "sem sinal" é `service/signal.js`, no servidor. Ele segue o app da frente
  (`applicationManager/getForegroundAppInfo`); quando é o app de uma entrada
  (`com.webos.app.hdmi1`…), pergunta o sinal a
  `com.webos.service.tv.externaldevice/input/getSignalState`, como o próprio
  app da LG faz. Esse serviço só responde para a sessão que o app da entrada
  abriu, e o único lugar onde o número dela aparece é o log do app
  (`/var/log/inputcommon`). Assim que ele diz `NO_SIGNAL` (a LG já espera o
  aparelho acordar antes de dizer isso, e desenha a tela dela 1,5 s depois), o servidor abre a Minha TV com
  `{"noSignal": "com.webos.app.hdmi4"}`, e a tela mostra o aviso dela. Se o log
  mudar de formato numa atualização da LG, nada acontece: fica a tela da LG,
  como antes. A Minha TV agora também chama `PalmSystem.activate()` quando é
  reaberta; antes, abri-la com uma entrada na frente não trazia a Minha TV.
- O pacote `.ipk` é montado por [`build.mjs`](build.mjs) sem dependências
  (nem o SDK da LG), com o mesmo formato do `ares-package`. Os ícones são
  gerados pelo próprio script.

## Limites desta versão

- O código da tela e do serviço é ES5 de propósito, para rodar desde o webOS 3
  (navegador e Node.js antigos).
- As fontes dos temas (Cinzel, Cormorant Garamond) vêm do Google Fonts: sem
  internet, a TV usa uma fonte parecida já instalada.
