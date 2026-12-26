# Jogos UniTV

O emulador que roda os jogos no UniTV V10. É o
[Lemuroid](https://github.com/Swordfish90/Lemuroid) 1.17.0, de Filippo Scognamiglio,
com as mudanças que estão em `patches/`:

1. Nome, ícone e assinatura próprios, para instalar ao lado do Lemuroid, e só as
   telas de TV.
2. O controle é sempre o jogador 1, mesmo com um receptor que se apresenta como
   teclado, e já vem ativo.
3. Lê a pasta `Jogos`, que o Controle UniTV enche, e mostra sozinho cada jogo
   novo.
4. Só os consoles que o box aguenta: ficam de fora Nintendo 64, PSP, Nintendo DS,
   3DS e DOS. No PlayStation 1, o recompilador dinâmico vem ligado; sem ele o
   processador não dá conta. Se um jogo travar, desligue no menu do jogo, em
   **Configurações > Recompilador dinâmico**.

## Licença

O Lemuroid e estas mudanças estão sob a
[GNU GPL, versão 3](https://github.com/Swordfish90/Lemuroid/blob/1.17.0/COPYING), e
não sob a licença do resto deste repositório. O código completo de cada APK é o
commit do Lemuroid que está em `build.sh` mais os patches do commit citado na
release.

## Compilar

```bash
./unitv/jogos/build.sh /tmp/jogos
```

Precisa do Java 17 e do Android SDK. O APK sai em
`lemuroid-app/build/outputs/apk/freeDynamic/release/`. Estas variáveis são
opcionais: `UNITV_BUILD` (número da versão), `UNITV_KEYSTORE` e
`UNITV_KEYSTORE_PASSWORD` (a chave que assina, com o nome `unitv`).

Para mudar algo, edite o código na pasta gerada e refaça o patch com `git diff`.
O número da versão fica no arquivo `version`.

## Testar

`test_on_tv.py` instala o APK numa Android TV, liga um controle virtual igual ao
do box e joga um jogo de Game Boy feito na hora, sem escolher pasta nem mexer em
configuração. O workflow `Jogos UniTV` faz isso num emulador com Android 10 antes
de publicar cada versão na release `unitv-jogos-latest`. A velocidade dos jogos
só dá para conferir no box.
