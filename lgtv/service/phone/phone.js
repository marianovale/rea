// Minha TV phone page: changes the TV's settings through the TV's own
// server (server.js). Every tap saves at once; changes made on the TV with
// the remote arrive here live.
(function () {
  var code = (location.hash.match(/t=([0-9a-f]+)/) || [])[1] || '';
  var IDLE = [[0, 'Desligado'], [15, '15 s'], [30, '30 s'], [60, '1 min'], [120, '2 min'], [300, '5 min']];
  var PHOTO_SECONDS = [[10, '10 s'], [20, '20 s'], [60, '1 min'], [300, '5 min']];
  var state = { settings: {}, defaults: {}, catalog: null, photos: [], weather: null };

  function $(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function icon(glyph) {
    var span = el('span', 'icon');
    span.innerHTML = window.Tiles ? Tiles.svg(glyph || 'play') : ''; // static markup from tiles.js
    return span;
  }

  function status(text, kind) {
    var node = $('status');
    node.textContent = text;
    node.className = 'status' + (kind ? ' ' + kind : '');
  }

  function fail(message) {
    status('erro', 'bad');
    var node = $('error');
    node.textContent = message;
    node.hidden = false;
  }

  function api(method, route, body) {
    var options = { method: method, cache: 'no-store', headers: { 'X-Token': code } };
    if (body) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    return fetch(route, options).then(function (res) {
      return res.json().then(function (data) {
        if (res.status === 401) throw new Error('Este link não tem o código de acesso. Abra o link que aparece na TV (aba Temas).');
        if (!res.ok) throw new Error((data.errors || [data.error]).join(', '));
        return data;
      });
    });
  }

  // What the TV is using: saved choices over the app's defaults.
  function effective() {
    var s = state.settings;
    var d = state.defaults;
    var wallpaper = {};
    var k;
    for (k in d.wallpaper || {}) wallpaper[k] = d.wallpaper[k];
    for (k in s.wallpaper || {}) wallpaper[k] = s.wallpaper[k];
    return {
      theme: s.theme || d.theme,
      favorites: s.favorites || d.favorites || [],
      idleSeconds: s.idleSeconds !== undefined ? s.idleSeconds : d.idleSeconds,
      idlePhotos: s.idlePhotos !== undefined ? s.idlePhotos : d.idlePhotos,
      photoSeconds: s.photoSeconds !== undefined ? s.photoSeconds : d.photoSeconds,
      fixClock: s.fixClock !== undefined ? s.fixClock : d.fixClock !== false,
      wallpaper: wallpaper
    };
  }

  function save(change) {
    status('salvando…');
    return api('POST', '/api/settings', change).then(function (res) {
      state.settings = res.settings;
      render();
      status('salvo na TV', 'ok');
    }).catch(function (e) { fail(e.message); });
  }

  function items() {
    var c = state.catalog;
    return c.inputs.map(function (p) { p.kind = 'Entrada'; return p; })
      .concat(c.apps.map(function (p) { p.kind = 'App'; return p; }));
  }

  function byId(id) {
    var all = items();
    for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
    return null;
  }

  function renderThemes(eff) {
    var box = $('themes');
    box.innerHTML = '';
    state.catalog.themes.forEach(function (t) {
      var b = el('button', 'chip' + (t.id === eff.theme ? ' on' : ''), t.name);
      b.onclick = function () { save({ theme: t.id }); };
      box.appendChild(b);
    });
  }

  function isVideo(file) {
    return /\.(mp4|webm)$/i.test(file);
  }

  function renderWalls(eff) {
    var theme = state.catalog.themes.filter(function (t) { return t.id === eff.theme; })[0];
    var box = $('walls');
    box.innerHTML = '';
    $('wall-actions').innerHTML = '';
    if (!theme) return;
    $('wall-title').textContent = 'Papel de parede — ' + theme.name;
    var current = eff.wallpaper[theme.id];
    // A phone-made theme shows its first file until one is chosen.
    if (theme.custom && current === undefined && theme.wallpapers.length) current = theme.wallpapers[0].file;
    var options = theme.wallpapers.concat([{ file: 'none', name: 'Desenhado (sem vídeo)' }]);
    options.forEach(function (w) {
      var on = current === w.file;
      var row = el('div', 'row pick' + (on ? ' on' : ''));
      row.appendChild(icon(w.file === 'none' || !isVideo(w.file) ? 'image' : 'play'));
      row.appendChild(el('span', 'name', w.name));
      if (on) row.appendChild(el('span', 'check', '✓'));
      if (theme.custom && w.file !== 'none') {
        var fit = el('button', 'mini', FIT_LABEL[w.fit === 'fit' ? 'fit' : 'fill']);
        fit.title = 'Trocar entre preencher a tela e mostrar inteira';
        fit.onclick = function (e) {
          e.stopPropagation();
          api('POST', '/api/themes/' + encodeURIComponent(theme.id) + '/media/' + encodeURIComponent(w.file),
            { fit: w.fit === 'fit' ? 'fill' : 'fit' })
            .then(function () { status('salvo na TV', 'ok'); })
            .catch(function (err) { fail(err.message); });
        };
        row.appendChild(fit);
        var del = el('button', 'icon-btn', '✕');
        del.title = 'Apagar este arquivo da TV';
        del.onclick = function (e) {
          e.stopPropagation();
          if (!confirm('Apagar "' + w.name + '" da TV?')) return;
          api('DELETE', '/api/themes/' + encodeURIComponent(theme.id) + '/media/' + encodeURIComponent(w.file))
            .then(function () { status('apagado', 'ok'); })
            .catch(function (err) { fail(err.message); });
        };
        row.appendChild(del);
      }
      row.onclick = function () {
        var change = {};
        change[theme.id] = w.file;
        save({ wallpaper: change });
      };
      box.appendChild(row);
    });
    if (theme.custom) renderThemeActions(theme);
  }

  // A phone-made theme: add more photos/videos, or delete it.
  function renderThemeActions(theme) {
    var box = $('wall-actions');
    var add = el('label', 'file-btn');
    var label = el('span', '', 'Adicionar foto ou vídeo');
    var input = el('input');
    input.type = 'file';
    input.accept = ACCEPT;
    input.onchange = function () {
      var file = input.files[0];
      var problem = checkFile(file);
      if (problem) { fail(problem); return; }
      label.textContent = 'Preparando…';
      measure(file)
        .then(function (size) {
          return uploadFile(theme.id, file, suggestFit(size), function (p) {
            label.textContent = 'Enviando… ' + Math.round(p * 100) + '%';
          });
        })
        .then(function () { status('enviado', 'ok'); })
        .catch(function (err) { fail(err.message); })
        .then(function () { label.textContent = 'Adicionar foto ou vídeo'; });
    };
    add.appendChild(label);
    add.appendChild(input);
    box.appendChild(add);
    var del = el('button', 'danger', 'Apagar este tema');
    del.type = 'button';
    del.onclick = function () {
      if (!confirm('Apagar o tema "' + theme.name + '" e os arquivos dele da TV?')) return;
      api('DELETE', '/api/themes/' + encodeURIComponent(theme.id))
        .then(function () { status('tema apagado', 'ok'); })
        .catch(function (err) { fail(err.message); });
    };
    box.appendChild(del);
  }

  // ---- Creating themes -----------------------------------------------------

  var ACCEPT = 'image/jpeg,image/png,image/gif,video/mp4,video/webm';
  var MAX_UPLOAD = 50 * 1024 * 1024;
  var draft = { font: 'simples', file: null, fit: 'fill' };
  var FIT_LABEL = { fill: 'Preencher', fit: 'Inteira' };
  var SCREEN = [1920, 1080];

  // The TV checks again by the file's bytes; this only saves a pointless upload.
  function checkFile(file) {
    if (!file) return 'Escolha uma foto ou um vídeo.';
    if (/\.mov$/i.test(file.name) || file.type === 'video/quicktime') {
      return 'Vídeo .MOV (do iPhone): a TV não toca. Use um MP4 H.264 de até 1080p.';
    }
    if (/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name)) return 'Foto HEIC: a TV não mostra. Use JPG ou PNG.';
    if (file.size > MAX_UPLOAD) return 'Arquivo grande demais (máximo 50 MB).';
    return null;
  }

  function uploadFile(themeId, file, fit, onProgress) {
    var name = file.name.replace(/\.[^.]+$/, '');
    return shrink(file).then(function (body) {
      return send('/api/themes/' + encodeURIComponent(themeId) + '/media?name=' + encodeURIComponent(name) +
        '&fit=' + fit, body, onProgress);
    });
  }

  function send(route, body, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('PUT', route);
      xhr.setRequestHeader('X-Token', code);
      xhr.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = function () {
        var data = {};
        try { data = JSON.parse(xhr.responseText); } catch (e) { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error(data.error || (data.errors || []).join(', ') || 'erro ' + xhr.status));
      };
      xhr.onerror = function () { reject(new Error('A conexão com a TV caiu durante o envio.')); };
      xhr.send(body);
    });
  }

  function isPhoto(file) {
    return /^image\/(jpeg|png)$/.test(file.type) || /\.(jpe?g|png)$/i.test(file.name);
  }

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('imagem ilegível')); };
      img.src = url;
    });
  }

  // Width and height of a photo or video; null when the phone cannot tell.
  function measure(file) {
    if (!isVideo(file.name) && !/^video\//.test(file.type)) {
      return loadImage(file)
        .then(function (img) { return { width: img.naturalWidth, height: img.naturalHeight }; })
        .catch(function () { return null; });
    }
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(file);
      var video = document.createElement('video');
      var timer = setTimeout(function () { finish(null); }, 8000);
      function finish(size) {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
        resolve(size);
      }
      video.muted = true;
      video.preload = 'metadata';
      video.onloadedmetadata = function () { finish({ width: video.videoWidth, height: video.videoHeight }); };
      video.onerror = function () { finish(null); };
      video.src = url;
    });
  }

  // Close to the TV's shape: fill the screen. Square or standing up (a
  // phone photo held upright): show it whole, or most of it would be cut.
  function suggestFit(size) {
    if (!size || !size.width || !size.height) return 'fill';
    return size.width / size.height < 1.25 ? 'fit' : 'fill';
  }

  // A phone photo has far more pixels than the TV shows (12 MP against
  // 2 MP): shrink it to what still fills the 1920×1080 screen, so it is
  // sent faster and the TV decodes less. GIFs (maybe animated) and videos
  // go as they are; so does a photo that comes out no smaller.
  function shrink(file) {
    if (!isPhoto(file)) return Promise.resolve(file);
    return loadImage(file).then(function (img) {
      var scale = Math.max(SCREEN[0] / img.naturalWidth, SCREEN[1] / img.naturalHeight);
      if (!(scale < 1)) return file;
      var canvas = document.createElement('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#000'; // transparent PNG areas become black, like the frame
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return new Promise(function (resolve) {
        canvas.toBlob(function (blob) { resolve(blob && blob.size < file.size ? blob : file); }, 'image/jpeg', 0.9);
      });
    }).catch(function () { return file; });
  }

  // A vivid color from the picture (or a video frame): the average of its
  // most colorful mid-bright pixels.
  function vivid(data) {
    var pixels = [];
    for (var i = 0; i < data.length; i += 4) {
      var r = data[i], g = data[i + 1], b = data[i + 2];
      var max = Math.max(r, g, b), min = Math.min(r, g, b);
      var v = max / 255, sat = max ? (max - min) / max : 0;
      pixels.push([sat * (1 - Math.abs(v - 0.65)), r, g, b]);
    }
    pixels.sort(function (a, b) { return b[0] - a[0]; });
    var top = pixels.slice(0, Math.max(1, Math.floor(pixels.length / 5)));
    var sum = [0, 0, 0];
    top.forEach(function (p) { sum[0] += p[1]; sum[1] += p[2]; sum[2] += p[3]; });
    var avg = sum.map(function (x) { return x / top.length; });
    var peak = Math.max(avg[0], avg[1], avg[2]) || 1;
    var lift = peak < 150 ? 150 / peak : 1; // never a muddy dark accent
    return '#' + avg.map(function (x) {
      var c = Math.min(255, Math.round(x * lift)).toString(16);
      return c.length < 2 ? '0' + c : c;
    }).join('');
  }

  function suggestColor(file) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(file);
      var canvas = document.createElement('canvas');
      canvas.width = 48;
      canvas.height = 27;
      var ctx = canvas.getContext('2d');
      var settled = false;
      function finish(hex) {
        if (settled) return;
        settled = true;
        URL.revokeObjectURL(url);
        resolve(hex);
      }
      function pick(source) {
        try {
          ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
          finish(vivid(ctx.getImageData(0, 0, canvas.width, canvas.height).data));
        } catch (e) {
          finish(null);
        }
      }
      setTimeout(function () { finish(null); }, 8000);
      if (isVideo(file.name) || /^video\//.test(file.type)) {
        var video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.onloadeddata = function () { video.currentTime = Math.min(1, (video.duration || 2) / 2); };
        video.onseeked = function () { pick(video); };
        video.onerror = function () { finish(null); };
        video.src = url;
      } else {
        var img = new Image();
        img.onload = function () { pick(img); };
        img.onerror = function () { finish(null); };
        img.src = url;
      }
    });
  }

  function renderFonts() {
    var box = $('new-fonts');
    box.innerHTML = '';
    state.catalog.fonts.forEach(function (f) {
      var b = el('button', 'chip' + (f.id === draft.font ? ' on' : ''), f.name);
      b.type = 'button';
      b.onclick = function () { draft.font = f.id; renderFonts(); };
      box.appendChild(b);
    });
  }

  function renderFit() {
    var box = $('new-fit');
    box.innerHTML = '';
    [['fill', 'Preencher a tela'], ['fit', 'Inteira, com preto']].forEach(function (opt) {
      var b = el('button', 'chip' + (opt[0] === draft.fit ? ' on' : ''), opt[1]);
      b.type = 'button';
      b.onclick = function () { draft.fit = opt[0]; $('fit-hint').textContent = ''; renderFit(); };
      box.appendChild(b);
    });
  }

  function initCreate() {
    renderFonts();
    renderFit();
    var progress = $('new-progress');
    $('new-file').onchange = function () {
      var file = this.files[0] || null;
      draft.file = file;
      $('new-file-label').textContent = file ? file.name : 'Escolher foto ou vídeo';
      var problem = file && checkFile(file);
      progress.textContent = problem || '';
      if (file && !problem) {
        measure(file).then(function (size) {
          if (draft.file !== file || !size) return;
          draft.fit = suggestFit(size);
          $('fit-hint').textContent = 'sugerido pelo formato (' + size.width + '×' + size.height + ')';
          renderFit();
        });
        suggestColor(file).then(function (hex) {
          if (!hex) return;
          $('new-color').value = hex;
          $('color-hint').textContent = 'sugerida pela imagem';
        });
      }
    };
    $('new-create').onclick = function () {
      var button = this;
      var name = $('new-name').value.trim();
      var problem = name ? checkFile(draft.file) : 'Dê um nome ao tema.';
      if (problem) { progress.textContent = problem; return; }
      button.disabled = true;
      progress.textContent = 'Criando…';
      var created = null;
      api('POST', '/api/themes', { name: name, accent: $('new-color').value, font: draft.font })
        .then(function (res) {
          created = res.theme;
          progress.textContent = 'Preparando…';
          return uploadFile(created.id, draft.file, draft.fit, function (p) {
            progress.textContent = 'Enviando para a TV… ' + Math.round(p * 100) + '%';
          });
        })
        .then(function () { return save({ theme: created.id }); })
        .then(function () {
          progress.textContent = 'Pronto: "' + name + '" já está na TV.';
          $('new-name').value = '';
          $('new-file').value = '';
          $('new-file-label').textContent = 'Escolher foto ou vídeo';
          $('color-hint').textContent = '';
          $('fit-hint').textContent = '';
          draft.file = null;
          draft.fit = 'fill';
          renderFit();
        })
        .catch(function (err) {
          progress.textContent = err.message;
          // No empty theme left behind when the file is refused.
          if (created) api('DELETE', '/api/themes/' + encodeURIComponent(created.id)).catch(function () {});
        })
        .then(function () { button.disabled = false; });
    };
  }

  function renderFavorites(eff) {
    var list = $('favs');
    list.innerHTML = '';
    var favs = eff.favorites;
    favs.forEach(function (id, i) {
      var item = byId(id);
      var row = el('li', 'row' + (item ? '' : ' missing'));
      row.appendChild(icon(item ? item.glyph : 'play'));
      row.appendChild(el('span', 'name', item ? item.title : id));
      // Outside the name, so a long id never cuts it off.
      if (!item) row.appendChild(el('span', 'sub', 'não encontrado'));
      if (item && item.live) row.appendChild(el('span', 'dot'));
      var actions = el('span', 'actions');
      function button(label, title, disabled, next) {
        var b = el('button', 'icon-btn', label);
        b.title = title;
        b.disabled = disabled;
        b.onclick = function () { save({ favorites: next() }); };
        actions.appendChild(b);
      }
      button('↑', 'Subir', i === 0, function () {
        var copy = favs.slice(); copy.splice(i - 1, 0, copy.splice(i, 1)[0]); return copy;
      });
      button('↓', 'Descer', i === favs.length - 1, function () {
        var copy = favs.slice(); copy.splice(i + 1, 0, copy.splice(i, 1)[0]); return copy;
      });
      button('✕', 'Tirar dos favoritos', false, function () {
        return favs.filter(function (x) { return x !== id; });
      });
      row.appendChild(actions);
      list.appendChild(row);
    });

    var add = $('add');
    add.innerHTML = '';
    items().filter(function (p) { return favs.indexOf(p.id) < 0; }).forEach(function (p) {
      var row = el('button', 'row');
      row.appendChild(icon(p.glyph));
      row.appendChild(el('span', 'name', p.title));
      row.appendChild(el('span', 'sub', p.kind));
      if (p.live) row.appendChild(el('span', 'dot'));
      row.appendChild(el('span', 'check', '+'));
      row.onclick = function () { save({ favorites: favs.concat([p.id]) }); };
      add.appendChild(row);
    });
  }

  function renderIdle(eff) {
    chips($('idle'), IDLE, eff.idleSeconds, function (n) { save({ idleSeconds: n }); });
  }

  function chips(box, options, current, pick) {
    box.innerHTML = '';
    options.forEach(function (opt) {
      var b = el('button', 'chip' + (opt[0] === current ? ' on' : ''), opt[1]);
      b.onclick = function () { pick(opt[0]); };
      box.appendChild(b);
    });
  }

  // ---- The idle screen's album --------------------------------------------

  function renderPhotos(eff) {
    chips($('photo-on'), [[true, 'Ligado'], [false, 'Desligado']], eff.idlePhotos,
      function (on) { save({ idlePhotos: on }); });
    chips($('photo-seconds'), PHOTO_SECONDS, eff.photoSeconds,
      function (n) { save({ photoSeconds: n }); });
    var box = $('photos');
    box.innerHTML = '';
    state.photos.forEach(function (p) {
      var tile = el('div', 'photo' + (p.fit === 'fit' ? ' fit' : ''));
      tile.style.backgroundImage = 'url("/media/album/' + encodeURIComponent(p.file) + '?t=' + code + '")';
      tile.title = p.name;
      tile.appendChild(el('span', 'sub', FIT_LABEL[p.fit === 'fit' ? 'fit' : 'fill']));
      tile.onclick = function () {
        api('POST', '/api/photos/' + encodeURIComponent(p.file), { fit: p.fit === 'fit' ? 'fill' : 'fit' })
          .then(function () { status('salvo na TV', 'ok'); })
          .catch(function (err) { fail(err.message); });
      };
      var del = el('button', 'icon-btn', '✕');
      del.title = 'Tirar esta foto da TV';
      del.onclick = function (e) {
        e.stopPropagation();
        if (!confirm('Tirar esta foto da TV?')) return;
        api('DELETE', '/api/photos/' + encodeURIComponent(p.file))
          .then(function () { status('apagada', 'ok'); })
          .catch(function (err) { fail(err.message); });
      };
      tile.appendChild(del);
      box.appendChild(tile);
    });
  }

  // Sends the chosen photos one at a time, shrunk like the theme photos.
  function initPhotos() {
    var input = $('photo-add');
    var label = $('photo-add-label');
    input.onchange = function () {
      var files = Array.prototype.slice.call(input.files);
      input.value = '';
      var sent = 0;
      var problems = [];
      var chain = Promise.resolve();
      files.forEach(function (file, i) {
        chain = chain.then(function () {
          var problem = checkFile(file);
          if (!problem && !/^image\//.test(file.type)) problem = 'O álbum é só de fotos.';
          if (problem) { problems.push(file.name + ': ' + problem); return null; }
          var prefix = files.length > 1 ? 'Enviando ' + (i + 1) + ' de ' + files.length + '… ' : 'Enviando… ';
          label.textContent = prefix;
          return measure(file)
            .then(function (size) { return shrink(file).then(function (body) { return { size: size, body: body }; }); })
            .then(function (ready) {
              return send('/api/photos?name=' + encodeURIComponent(file.name.replace(/\.[^.]+$/, '')) +
                '&fit=' + suggestFit(ready.size), ready.body, function (p) {
                label.textContent = prefix + Math.round(p * 100) + '%';
              });
            })
            .then(function () { sent++; })
            .catch(function (err) { problems.push(file.name + ': ' + err.message); });
        });
      });
      chain.then(function () {
        label.textContent = 'Adicionar fotos';
        if (problems.length) fail(problems.join(' · '));
        else status(sent === 1 ? 'foto enviada' : sent + ' fotos enviadas', 'ok');
      });
    };
  }

  // ---- The phone as remote and keyboard (ssap.js on the TV) ---------------

  function renderRemote(r) {
    var node = $('remote-status');
    if (!r) return;
    if (r.state === 'pairing' || r.state === 'failed') node.textContent = r.message;
    else if (r.state === 'connecting') node.textContent = 'Conectando à TV…';
    else if (r.paired) node.textContent = 'Pronto: os botões mandam na TV.';
    else node.textContent = 'Na primeira vez, a TV pergunta se pode: aceite com o controle.';
    node.className = 'hint' + (r.state === 'failed' ? ' bad-text' : '');
  }

  function remote(body) {
    return api('POST', '/api/remote', body).catch(function (e) {
      $('remote-status').textContent = e.message;
    });
  }

  function initRemote() {
    // Arrows and volume repeat while held, like the real remote.
    Array.prototype.forEach.call(document.querySelectorAll('[data-button]'), function (b) {
      var timer = null;
      function stop() {
        clearTimeout(timer);
        clearInterval(timer);
        timer = null;
        b.classList.remove('down');
      }
      b.addEventListener('pointerdown', function (e) {
        e.preventDefault();
        stop();
        b.classList.add('down');
        remote({ button: b.getAttribute('data-button') });
        if (b.hasAttribute('data-repeat')) {
          timer = setTimeout(function () {
            timer = setInterval(function () { remote({ button: b.getAttribute('data-button') }); }, 160);
          }, 450);
        }
      });
      ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (name) { b.addEventListener(name, stop); });
      b.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    });
    // What is typed here replaces the text of the field open on the TV.
    var typing = null;
    $('remote-text').addEventListener('input', function () {
      clearTimeout(typing);
      typing = setTimeout(function () { remote({ text: $('remote-text').value, replace: true }); }, 250);
    });
    $('remote-enter').onclick = function () {
      clearTimeout(typing);
      remote({ text: $('remote-text').value, replace: true }).then(function () {
        return remote({ enter: true });
      }).then(function () { $('remote-text').value = ''; });
    };
  }

  // ---- Weather --------------------------------------------------------------

  // Where each number came from (weather.js on the TV picks the source).
  function weatherSources(sources) {
    var now = sources && sources.now;
    var day = sources && sources.day;
    var out = '';
    if (now && (now.kind === 'inmet' || now.kind === 'metar')) {
      var hour = typeof now.at === 'number' ? new Date(now.at) : null;
      out = 'Medido ' + (now.kind === 'inmet' ? 'na estação do INMET ' + (now.code || '') : 'no aeroporto ' + (now.code || '')) +
        (now.name && now.kind === 'metar' ? ' (' + now.name + ')' : '') +
        (hour ? ' às ' + (hour.getHours() < 10 ? '0' : '') + hour.getHours() + ':' + (hour.getMinutes() < 10 ? '0' : '') + hour.getMinutes() : '') + '.';
    } else if (now) {
      out = 'Sem medição por perto agora: temperatura do modelo do Open-Meteo.';
    }
    if (day) out += ' Máx/mín: previsão ' + (day.kind === 'cptec' ? 'do CPTEC/INPE' : 'do Open-Meteo') + '.';
    return out.trim();
  }

  function renderWeather() {
    var place = state.settings.weather;
    var w = state.weather;
    var text = 'Desligado: escolha a cidade.';
    if (place) {
      text = place.name + (place.region ? ' (' + place.region + ')' : '');
      if (w && w.place === place.name && typeof w.temp === 'number') {
        text += ': ' + w.temp + '°' + (w.text ? ', ' + w.text.toLowerCase() : '') +
          (typeof w.humidity === 'number' ? ', umidade ' + w.humidity + '%' : '') +
          (typeof w.max === 'number' ? ' · máx ' + w.max + '° mín ' + w.min + '°' : '') +
          (w.forecast ? ' (' + w.forecast.toLowerCase() + ')' : '') + '. ' + weatherSources(w.sources);
      } else if (w && w.error) {
        text += ': não consegui buscar (' + w.error + ').';
      } else {
        text += ': buscando…';
      }
    }
    $('weather-now').textContent = text;
    $('weather-off').hidden = !place;
  }

  function initWeather() {
    function searchPlaces() {
      var q = $('place-query').value.trim();
      var box = $('places');
      box.innerHTML = '';
      if (q.length < 2) return;
      box.appendChild(el('p', 'hint', 'Procurando…'));
      api('GET', '/api/places?q=' + encodeURIComponent(q)).then(function (res) {
        box.innerHTML = '';
        if (!res.places.length) box.appendChild(el('p', 'hint', 'Não achei. Tente só o nome da cidade.'));
        res.places.forEach(function (p) {
          var row = el('button', 'row');
          row.appendChild(el('span', 'name', p.name));
          if (p.region) row.appendChild(el('span', 'sub', p.region));
          row.onclick = function () {
            box.innerHTML = '';
            $('place-query').value = '';
            save({ weather: p });
          };
          box.appendChild(row);
        });
      }).catch(function (e) {
        box.innerHTML = '';
        fail(e.message);
      });
    }
    $('place-search').onclick = searchPlaces;
    $('place-query').onkeydown = function (e) { if (e.key === 'Enter') searchPlaces(); };
    $('weather-off').onclick = function () { save({ weather: null }); };
  }

  // ---- The UniTV box -----------------------------------------------------

  function renderBox() {
    var box = state.settings.box || null;
    var inputs = state.catalog.inputs.map(function (p) { return [p.id, p.title]; });
    chips($('box-inputs'), inputs.concat([[null, 'Nenhuma']]), box ? box.input : null, function (id) {
      save({ box: id ? { input: id, link: box && box.link } : null });
    });
    if (document.activeElement !== $('box-link')) $('box-link').value = (box && box.link) || '';
    $('box-open').hidden = !(box && box.link);
    if (box && box.link) $('box-open').href = box.link;
  }

  function initBox() {
    $('box-save').onclick = function () {
      var box = state.settings.box;
      if (!box) { fail('Escolha primeiro a entrada do box.'); return; }
      save({ box: { input: box.input, link: $('box-link').value.trim() || undefined } });
    };
  }

  // ---- The LG clock fix (clock.js on the TV) ------------------------------

  function renderClock(eff) {
    chips($('clock-fix'), [[true, 'Corrigir'], [false, 'Como a LG deixou']], eff.fixClock,
      function (on) { save({ fixClock: on }); });
    var c = state.clock;
    $('clock-status').textContent = c && c.message ? c.message : '';
    $('clock-status').className = 'hint' + (c && c.state === 'failed' ? ' bad-text' : '');
  }

  function render() {
    renderWeather();
    renderBox();
    var eff = effective();
    renderThemes(eff);
    renderWalls(eff);
    renderFavorites(eff);
    renderIdle(eff);
    renderPhotos(eff);
    renderClock(eff);
  }

  var UPDATE_BUSY = { checking: true, downloading: true, installing: true, restarting: true };

  function renderUpdate(u) {
    var installed = u.installed ? 'Versão instalada: ' + u.installed + '.' : '';
    var text = u.message ? u.message + (u.state === 'failed' ? ' ' + installed : '') : installed;
    // The TV's daily look found a newer version.
    if (u.available && !UPDATE_BUSY[u.state]) text = 'Versão nova no GitHub: ' + u.available + '. ' + installed;
    $('update-status').textContent = text;
    $('update').disabled = !!UPDATE_BUSY[u.state];
  }

  function initUpdate() {
    $('update').addEventListener('click', function () {
      $('update').disabled = true;
      api('POST', '/api/update').then(renderUpdate).catch(function (e) {
        $('update-status').textContent = e.message;
        $('update').disabled = false;
      });
    });
  }

  // Changes made on the TV (or another phone) arrive here.
  function listen() {
    var source = new EventSource('/api/events?t=' + code);
    // Themes made on the phone (by this page or another).
    source.addEventListener('themes', function (e) {
      if (!state.catalog) return;
      var defs = JSON.parse(e.data);
      state.catalog.themes = state.catalog.themes.filter(function (t) { return !t.custom; }).concat(
        defs.map(function (d) { return { id: d.id, name: d.name, custom: true, wallpapers: d.wallpapers }; }));
      render();
    });
    source.addEventListener('settings', function (e) {
      state.settings = JSON.parse(e.data);
      render();
      status('conectado', 'ok');
    });
    source.addEventListener('remote', function (e) { renderRemote(JSON.parse(e.data)); });
    source.addEventListener('clock', function (e) {
      state.clock = JSON.parse(e.data);
      if (state.settings) renderClock(effective());
    });
    source.addEventListener('weather', function (e) {
      state.weather = JSON.parse(e.data);
      renderWeather();
    });
    source.addEventListener('photos', function (e) {
      state.photos = JSON.parse(e.data);
      if (state.catalog) render();
    });
    // Progress of an update; after one, the restarted server says how it went.
    source.addEventListener('update', function (e) { renderUpdate(JSON.parse(e.data)); });
    source.onerror = function () { status('reconectando…'); };
  }

  if (!code) {
    fail('Este link não tem o código de acesso. Abra o link que aparece na TV (aba Temas).');
    return;
  }

  Promise.all([api('GET', '/api/settings'), api('GET', '/api/catalog')]).then(function (res) {
    state.settings = res[0].settings;
    state.defaults = res[0].defaults;
    state.catalog = res[1];
    $('main').hidden = false;
    initCreate();
    initUpdate();
    initPhotos();
    initWeather();
    initBox();
    initRemote();
    render();
    status('conectado', 'ok');
    listen();
  }).catch(function (e) { fail(e.message); });
})();
