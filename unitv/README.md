# UniTV: controle pelo celular e diagnóstico

Ferramentas para o seu TV box Android (Uni TV), usando ADB pela rede.
Não precisa de cabo nem de instalar nada no aparelho.

- **`remote/`** — controle remoto que abre no navegador do celular: direcional,
  volume, canal, mídia, teclado para digitar na TV e atalhos para seus apps.
- **`box/`** — o mesmo controle como app Android que roda **no próprio box**,
  então funciona com o computador desligado (seção 3).
- **`jogos/`** — o **Jogos UniTV**, o emulador que roda os jogos na TV: o
  [Lemuroid](https://github.com/Swordfish90/Lemuroid) ajustado para este box. O
  app do box instala e atualiza ele (veja [jogos/README.md](jogos/README.md)).
- **`diagnose.sh`** — gera um relatório (só leitura) para descobrir a causa da
  lentidão: memória, CPU, temperatura, armazenamento, apps que iniciam sozinhos,
  travamentos recentes e launcher atual.

## 1. Preparar o aparelho (uma vez)

1. No box: **Configurações → Sobre / Informações** e clique 7 vezes em
   **Build / Versão** até aparecer "Você agora é um desenvolvedor".
2. Em **Opções do desenvolvedor**, ligue **Depuração USB** e, se existir,
   **Depuração ADB pela rede** (às vezes chamada "ADB over network" ou
   "Depuração por Wi-Fi").
3. Anote o IP do box em **Configurações → Rede** (ex.: `192.168.0.50`).

No computador, instale o `adb` (Android platform-tools):

- Windows: baixe as [platform-tools](https://developer.android.com/tools/releases/platform-tools)
  e extraia; ou `winget install Google.PlatformTools`
- macOS: `brew install android-platform-tools`
- Linux: `sudo apt install adb`

Teste: `adb connect 192.168.0.50`. Na **primeira vez a TV mostra um aviso
"Permitir depuração?"** — marque _sempre permitir_ e confirme com o controle.

> Se o box não tiver a opção de ADB pela rede: ligue-o ao computador por USB
> uma vez e rode `adb tcpip 5555`. Em Android 11+, use "Depuração por Wi-Fi"
> e `adb pair IP:PORTA` com o código que aparece na TV.

## 2. Controle pelo celular

Precisa de Node.js 22+ no computador (o mesmo usado pelo REA).

```bash
node unitv/remote/server.mjs 192.168.0.50
```

Ele mostra um link como `http://192.168.0.10:8787/#t=...`. Abra esse link no
celular (mesmo Wi-Fi) e use **Adicionar à tela inicial** para virar um app.

- **Controle**: segure as setas, volume e canal para repetir.
- **Apps**: lista os apps do box; toque na ★ para fixar nos favoritos e
  **segure um favorito para renomear**.
- **Digitar na TV**: escreva no campo e toque em enviar. Acentos são
  removidos (`ação` vira `acao`), porque o Android não aceita acentos por ADB.
- O botão **IP** troca de aparelho.

O link contém um código de acesso: só quem tem o link controla a TV. Ele fica
salvo em `unitv/remote/.token` (fora do git); apague esse arquivo para gerar
outro. Variáveis opcionais: `PORT`, `UNITV_HOST`, `UNITV_TOKEN`, `ADB_PATH`.

## 3. Controle rodando no próprio box (sem o computador)

O app **Controle UniTV** (`box/`) roda o mesmo servidor e a mesma página do
celular dentro do box. Ele usa o ADB pela rede do próprio aparelho
(`127.0.0.1:5555`): um app comum não pode apertar teclas em outros apps, mas o
ADB pode. Com isso o controle (e, depois, a Alexa) não depende do Mac ligado.

### Pré-requisito: ADB pela rede ligado de forma permanente

Use a opção **Depuração ADB pela rede** das Opções do desenvolvedor (seção 1).
Se o ADB pela rede foi ligado com `adb tcpip 5555`, ele desliga quando o box
reinicia, e o app para de funcionar até alguém rodar o comando de novo.

### Instalar

1. Baixe o APK: no GitHub, **Actions → UniTV**, abra a execução mais recente
   e baixe o artefato `unitv-box-apk` (é um zip com o `.apk` dentro). Para
   compilar você mesmo: `cd unitv/box && gradle assembleRelease`, com o
   Android SDK instalado (o APK fica em `app/build/outputs/apk/release/`).
2. Instale a partir do Mac: `adb install -r app-release.apk`.
3. No box, abra **Controle UniTV**. Na primeira vez a TV mostra **"Permitir
   depuração?"**: marque _sempre permitir_ e confirme com o controle.
4. A tela mostra "Pronto" e um QR code. Aponte a câmera do celular para ele e
   use **Adicionar à tela inicial**.

Depois disso o app inicia sozinho quando o box liga, sem precisar abri-lo.
O link do celular muda em relação ao do Mac (outro IP e outro código). O botão
**Gerar novo link** troca o código e desconecta quem tinha o link antigo.

### Assinatura do APK (recomendado, uma vez)

Para cada versão nova instalar por cima da anterior, todas precisam ser
assinadas com a mesma chave. Sem isso, o Actions usa uma chave descartável e
cada atualização exige `adb uninstall io.github.marianovale.unitv` antes; aí a
TV pede para autorizar a depuração de novo e o link do celular muda.

Sem Java no Mac, o `openssl` do macOS faz o mesmo (a senha pedida em
"Export Password" é a do secret):

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout unitv.key -out unitv.crt \
  -days 10000 -subj "/CN=UniTV"
openssl pkcs12 -export -inkey unitv.key -in unitv.crt -name unitv -out unitv.keystore
rm unitv.key unitv.crt
base64 -i unitv.keystore | pbcopy
```

Com Java instalado, `keytool -genkeypair -keystore unitv.keystore -alias unitv
-keyalg RSA -keysize 2048 -validity 10000 -dname "CN=UniTV"` também serve.

Em **Settings → Secrets and variables → Actions** do repositório, crie
`UNITV_KEYSTORE_BASE64` (cole o que foi copiado) e `UNITV_KEYSTORE_PASSWORD`
(a senha escolhida). Guarde o `unitv.keystore` fora do git.

### Como funciona

- A primeira conexão gera um par de chaves do app (é ele que aparece no aviso
  "Permitir depuração?"). A chave fica nos dados do app.
- As teclas vão por um injetor próprio (`injector/Injector.kt`), que o app abre
  pelo ADB com `app_process` e mantém aberto, a mesma técnica do scrcpy. Ele
  não usa rede. Se não iniciar, o app usa o `monkey --port` (porta 1080) e, por
  último, `input keyevent`, que leva cerca de 1 s por tecla.
- O monkey depende de o box resolver `localhost`. Em dezembro de
  2026 faltava no V10 o arquivo `/system/etc/hosts`, que define esse nome, e o
  monkey falhava com "Error binding to network socket"; em outubro ele ainda
  funcionava. Enquanto o monkey roda,
  qualquer app do box consegue mandar teclas pela porta local dele.
- O serviço fica em primeiro plano (com uma notificação), para o Android não
  fechá-lo quando falta memória, e mantém o processador acordado com a tela
  apagada. Sem isso, o box some da rede ao dormir e nada pela rede consegue
  acordá-lo. Se o box estiver no Wi-Fi em vez do cabo, o serviço também evita o
  modo de economia de energia do Wi-Fi.
- O serviço inicia sozinho quando o box liga. Alguns sistemas para chips
  Allwinner, a marca do chip do V10, descartam o aviso de "box ligou" para os
  apps instalados. Por isso o app também inicia quando o armazenamento fica
  pronto, quando o relógio é acertado e numa verificação de 15 em 15 minutos.
  O **Diagnóstico** mostra o que iniciou o serviço.
- As teclas `sleep` e `wakeup` apagam e acendem a tela sem alternar, para
  comandos de voz. O repouso do botão de energia do controle do V10 desliga a
  rede, então só o infravermelho acorda o box depois dele.
- O injetor sobe em segundo plano quando o app abre; até ele responder, as
  teclas vão por `input keyevent`. Se ele cair, o app abre outro. Se nada
  iniciar, as tentativas ficam cada vez mais espaçadas (de 15 s a 10 min), para
  não pesar no box; **Reconectar** tenta de novo na hora.
- A conexão com o celular fica aberta entre um toque e outro, como no servidor
  do Mac. Sem isso, os toques do iPhone chegavam em rajadas, mais de 20 s
  depois (versões 1.0 a 1.2).

### Jogos

A aba **Jogos** da página do celular traz jogos de uma pasta do Google Drive
para o box, sem pen drive. Ela só aparece com o app do box, que é quem guarda os
arquivos.

1. No Drive, crie uma pasta e, dentro dela, uma subpasta por console: `snes`,
   `nes`, `md` (Mega Drive), `gb`, `gbc`, `gba`, `psx` (PlayStation 1),
   `fbneo` (fliperama).
2. Compartilhe a pasta como **Qualquer pessoa com o link** e cole o link na aba.
   Quem tem o link vê a pasta, então deixe só jogos nela.
3. Toque em **Baixar**. O box baixa direto do Drive, um jogo de cada vez, e o
   celular pode ser fechado. Se a internet cair, ele continua de onde parou.

Os jogos ficam em `/sdcard/Jogos/<console>/`. **Apagar** tira o jogo só do box.
Jogos de PS1 podem ser um arquivo `.chd` ou `.pbp`, ou `.cue` + `.bin`, que a aba
mostra e baixa como um jogo só. O app sempre deixa 300 MB livres no box.

O app lê a pasta como um navegador sem conta, porque o box não tem conta do
Google. O download vai primeiro para a pasta do próprio app e só entra em
`Jogos` completo; quem move o arquivo é o ADB, já que um app comum não pode
escrever ali. Se o Google limitar um arquivo baixado muitas vezes, a aba mostra o
aviso dele.

O **Jogos UniTV**, no alto da aba, é o emulador que roda os jogos. **Instalar**
baixa a versão mais nova deste repositório e instala pelo ADB do box, já com
acesso à pasta `Jogos`. Se o Lemuroid original estiver no box, o progresso feito
nele é copiado uma vez, e ele pode ser desinstalado depois. Quando houver uma
versão nova, aparece o botão **Atualizar**. Cada jogo baixado aparece sozinho no
emulador, que na primeira vez de um console ainda baixa o que falta para ele.

### Controle de Xbox

O driver do V10 reconhece o controle do Xbox Series X (045e:0b12) ligado por
cabo USB, mas nenhum botão chega e ele fica piscando. Desde a versão 1.12, o app
faz um controle de Xbox One ou Series funcionar no box inteiro, não só nos jogos.
Testado no V10 com um Series X, na tela inicial e em jogo no Lemuroid 1.17.0.

O injetor resolve isso lendo a porta USB no lugar do driver
(`injector/Gamepads.kt`). Ele manda ao controle os comandos de ligar que o Linux
atual e o Moonlight mandam (`XboxPad.kt`) e mostra os botões ao Android como um
controle de Xbox 360 (`VirtualPad.kt`, pelo `/dev/uhid`), porque o Android 10 não
conhece os botões dos controles novos. Só o usuário do ADB pode fazer as duas
coisas, então o controle depende do app aberto e do modo rápido. Se a leitura
falhar três vezes, o controle volta para o driver do box; tire e ponha o cabo
para tentar de novo. O V10 não tem Bluetooth.

No jogo, os dois analógicos apertados juntos, ou o botão Xbox, abrem o menu do
emulador. No Lemuroid original, o controle funciona nos menus mas não dentro do
jogo até você abrir **Configurações > Dispositivos externos** e, em **Dispositivos
ativos**, deixar ligado só o **Microsoft X-Box 360 pad**: ele põe os teclados
antes dos controles, então um receptor que se apresente como teclado vira o
jogador 1. O Jogos UniTV já vem com isso resolvido.

### Atualizar pela TV

Na tela do app, **Atualizar** baixa a versão mais nova do GitHub e instala por
cima, sem computador. O workflow `UniTV` publica cada build da `main`
assinado com a chave do repositório na release `unitv-box-latest`, e o app
instala pelo próprio ADB. O Android só aceita uma atualização assinada com a
mesma chave. A primeira versão com esse botão (1.7) ainda precisa ser
instalada pelo computador.

### Áudio óptico

**Áudio óptico: sempre ativo** (o padrão) mantém a saída óptica ligada com um
sinal inaudível. Sem isso, o Android desliga a saída alguns segundos depois de
o som parar, e um conversor óptico → RCA perde o sinal e dá um pulso quando o
som volta. O app confere o sinal a cada 5 segundos e o refaz se ele parar.

Com o box em repouso o app não toca nada: a saída fica desligada, e insistir
pode fazer a caixa dar um pulso a cada tentativa. Ao ligar, o sinal volta na hora.

Toque no botão para voltar ao modo normal. Com um conversor estéreo, deixe a
saída digital do box em PCM. O chiado com o box desligado vem do conversor ou da
caixa, não do box.

### Check-up do box

A aba **Box** da página do celular procura sinais de vírus e mostra o que usa a
memória e a internet do box. Ela só olha: não muda nem desativa nada.

- **Vírus conhecidos**: procura os arquivos e apps que as análises publicadas
  descrevem para [Vo1d](https://github.com/DoctorWebLtd/malware-iocs/tree/master/Android.Vo1d),
  [Pandora](https://github.com/DoctorWebLtd/malware-iocs/tree/master/Android.Pandora),
  [CoreJava](https://github.com/DesktopECHO/T95-H616-Malware) e
  [x.cpe](https://www.malwarebytes.com/blog/mobile/2026/11/a-hidden-backdoor-put-1-3-million-tv-boxes-to-work-for-criminals).
  Um app só com o mesmo nome aparece em amarelo, porque o nome não prova nada.
- **Proteções do sistema**: se a depuração ADB exige autorização, se o sistema
  foi assinado com a chave de testes do Android e se há acesso total (`su`).
- **Internet**: quanto cada app recebeu e enviou nas últimas 48 horas, a que
  servidores está conectado agora e que portas abre para a rede da casa.
- **Apps de fábrica que não reconheço**: os que, pelo nome, não são do Android,
  do Google nem da Allwinner.

**Um resultado limpo não prova que o box está limpo.** Um vírus pode ser novo ou
estar dentro do próprio sistema. O que o box não deixa ver aparece em cinza.

**Copiar relatório** copia a lista completa, com todos os apps e servidores, para
alguém analisar. Ela não tem o código de acesso do controle.

### Diagnóstico pela TV

**Diagnóstico** mostra na TV:

- **Início**: o que iniciou o serviço e quanto tempo depois de o box ligar.
  "Quando você abriu o app" quer dizer que ele não iniciou sozinho.
- **Áudio óptico**: se o sinal está tocando, desde quando e a hora das últimas
  vezes em que ele tocou, parou ou o box entrou em repouso.
- **Bloqueio de apps pelo box**: o que o sistema diz do serviço da Allwinner
  que impede apps de iniciar sozinhos. "Can't find service" quer dizer que o box
  não tem esse serviço.
- **Controle de jogo**, **USB** e **Bluetooth**: se o Android reconhece um
  controle, o que está ligado nas portas USB e se o box tem Bluetooth. Um
  controle que aparece em USB mas não em "Controle de jogo" tem cabo bom e falta
  de driver; se não aparece em nenhum, o cabo pode ser só de carga. Um controle
  de Xbox aparece em "Controle de jogo" como "Microsoft X-Box 360 pad".
- **Leitura do controle**: como o app está lendo o controle de Xbox, quantas
  vezes ele já disse seus botões, o último erro e o começo das primeiras
  mensagens que mandou. Aperte alguns botões antes de abrir.
- Como as teclas estão sendo apertadas (ou por que o modo rápido não iniciou),
  os processos do injetor e do monkey, a versão do Linux e a memória.

### Se ficar lento

A tela do app na TV mostra se as teclas estão no modo rápido e quanto a
última levou. Para ver o tempo de cada toque no computador (o registro do
sistema está desligado no V10, então ligue só estas fontes):

```bash
adb shell setprop log.tag.UnitvRemote VERBOSE
adb logcat -v time -s UnitvRemote
```

`waited` é quanto o toque levou para chegar ao box e `handled` quanto o box
levou para agir.

## 4. Diagnóstico de lentidão

```bash
./unitv/diagnose.sh 192.168.0.50
```

No Windows, rode pelo **Git Bash** ou WSL. O script só lê informações, não
altera nada no aparelho, e salva `unitv-diagnostico-DATA.txt`. Ele inclui
modelo, lista de apps e endereço de rede do box, mas nenhuma conta ou senha.
Mande esse arquivo para a análise.

## 5. O que foi feito no UniTV V10 (outubro de 2026)

Box analisado: UniTV V10, Android 10, Allwinner H313 (sun50iw9p1), 1 GB de
RAM, sistema `dev-keys` não certificado.

### `logd` travado (resolvido)

O serviço de registro do sistema (`logd`) usava **94% de um núcleo** o tempo
todo. Quase todo o tempo de CPU dele era "user" e chegavam só 20 a 30 mensagens
por segundo, então não era excesso de mensagens: o `logd` tinha entrado num
loop. Desligar o registro sozinho não resolveu. Reiniciar resolveu.

1. **Opções do desenvolvedor → Tamanhos de buffer do registrador →
   Desativado.** Isso grava `persist.log.tag=Settings` e
   `persist.logd.size=65536`, e continua valendo depois de reiniciar.
2. `adb reboot`.

Para conferir: `adb shell 'top -b -n 1 -p $(pidof logd)' | tail -1` deve
mostrar perto de 0%. Se voltar a subir, reinicie de novo.

### Tela inicial pesada (trocada)

A tela inicial de fábrica (`com.class.unitvfree`) usava 60–70% de CPU e
120 MB de RAM, mesmo fora de uso. Ela foi trocada pelo
[LTvLauncher](https://github.com/leanbitlab-org/LtvLauncher): código aberto
(GPL-3), sem Firebase ou analytics no APK, versão de 32 bits. A versão
v2026.10.03 `armeabi-v7a` tem sha256
`ec77396eb05acbf22c59b27e121f59073e1da397404d0cd6a26f4f1c5eaa8221`.

```bash
adb install ltvlauncher.apk
adb shell cmd package set-home-activity com.leanbitlab.ltvL/.MainActivity
```

Para voltar à tela de fábrica:

```bash
adb shell cmd package set-home-activity com.class.unitvfree/com.supernet.tigrelauncher.MainActivity
```

As permissões especiais do LTvLauncher (acessibilidade, notificações,
estatísticas de uso) são opcionais e não foram concedidas.

### `pcdn`: serviço de fábrica (investigado, não removível sem root)

- `/system/bin/pcdn` roda como **root**, iniciado pelo sistema no boot, num
  domínio SELinux próprio (`pandoraspear`) em modo **permissivo**. Ele roda
  `ps` a cada poucos segundos e lê os dados de todos os processos.
- É um ELF ARM de 32 bits estático, sem tabela de seções e quase sem textos
  legíveis: está empacotado ou ofuscado.
- Mantém um servidor HTTP em `127.0.0.1:19906`, acessível só de dentro do box.
- Com vídeo tocando, apareceram 0 conexões UDP e 2 a 5 conexões TCP do root.
  Não houve sinal de P2P servindo outros usuários nesses testes.

Recomendação: deixar o box numa rede de convidados e não fazer login com
contas pessoais nele.

## Testes

```bash
node --test "unitv/**/*.test.mjs"
(cd unitv/box && gradle testReleaseUnitTest)   # precisa do Android SDK
python3 unitv/box/test_checkup.py APK          # precisa de um emulador de Android
python3 unitv/box/test_start.py APK            # precisa de um emulador de Android
```

Os dois primeiros usam um `adb` falso, então não precisam do aparelho. O
terceiro faz o check-up de um Android virtual e compara com o que há nele. O
quarto desliga e liga esse Android e confere se o app volta sozinho. O workflow
`UniTV` do GitHub Actions roda os quatro e gera o APK.

## Próximos passos

- **Alexa**: com o app rodando no box, a integração pode morar nele em vez do
  Mac.

- **Engenharia reversa com o REA**: para entender um app do box, puxe o APK
  (`adb shell pm path PACOTE` e depois `adb pull CAMINHO`) e analise com
  `rea inspect-android-package app.apk`. Esse comando precisa do
  `jadx-headless-mcp` configurado em `REA_JADX_MCP_JAR`.
