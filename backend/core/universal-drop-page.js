'use strict';

/**
 * Self-contained sender page served by the isolated Universal Drop receiver.
 * No DumpBox application bundle, no session, no account, no navigation into the
 * owner's library. Plain HTML/CSS/JS so it works on any modern browser.
 */

function escapeForScript(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function renderSenderPage({ token, info, inactive = false, message = '' }) {
  const data = escapeForScript({
    token,
    label: info?.label || null,
    expiresAt: info?.expiresAt || null,
    allowMultiple: info?.allowMultiple !== false,
    maxFileBytes: Number(info?.maxFileBytes || 0),
    maxTotalBytes: Number(info?.maxTotalBytes || 0),
    remainingBytes: Number(info?.remainingBytes || 0)
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<meta name="referrer" content="no-referrer">
<title>Send files · DumpBox Universal Drop</title>
<style>
:root{color-scheme:dark light;--bg:#0b0f15;--card:#141a23;--line:#242e3b;--text:#e9eef6;--muted:#98a6b8;--accent:#6ea8fe;--on:#07101c;--danger:#ff8a80;--ok:#6ed4a0;--field:#0f151d;--accent-soft:#6ea8fe14;--track:#ffffff14}
@media(prefers-color-scheme:light){:root{--bg:#f5f7fa;--card:#ffffff;--line:#d9dfe9;--text:#111827;--muted:#596579;--accent:#2f6fbf;--on:#ffffff;--danger:#b3261e;--ok:#147d4b;--field:#ffffff;--accent-soft:#2f6fbf12;--track:#11182712}}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{background:var(--bg);color:var(--text);font:16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:flex;justify-content:center;padding:24px 16px 40px}
main{width:100%;max-width:520px}
.brand{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:13px;margin-bottom:20px}
.dot{width:6px;height:6px;border-radius:50%;background:var(--accent)}
h1{font-size:22px;line-height:1.3;font-weight:600;margin:0 0 8px}
.sub{color:var(--muted);font-size:14px;margin:0 0 20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
.meta{display:flex;flex-wrap:wrap;gap:8px 16px;color:var(--muted);font-size:13px;margin-bottom:16px}
.meta strong{color:var(--text);font-weight:500}
.drop{width:100%;min-height:132px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;border:1px dashed var(--line);border-radius:12px;background:transparent;color:var(--text);font:inherit;cursor:pointer;padding:20px;text-align:center}
.drop:hover,.drop:focus-visible{border-color:var(--accent);outline:none}
.drop.drag{border-color:var(--accent);background:var(--accent-soft)}
.drop small{color:var(--muted);font-size:13px}
.list{list-style:none;margin:16px 0 0;padding:0;display:grid;gap:8px}
.list:empty{display:none}
.file{display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;font-size:14px}
.file .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.file .size{color:var(--muted);font-variant-numeric:tabular-nums;font-size:13px}
.file .bad{color:var(--danger)}
.remove{border:0;background:transparent;color:var(--muted);font:inherit;font-size:18px;line-height:1;cursor:pointer;padding:4px 6px;border-radius:6px}
.remove:hover{color:var(--text);background:var(--track)}
label.namefield{display:block;margin-top:16px;font-size:13px;color:var(--muted)}
input[type=text]{width:100%;margin-top:6px;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--field);color:var(--text);font:inherit}
input[type=text]:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.actions{display:flex;gap:8px;margin-top:16px}
button.primary{flex:1;min-height:44px;border:0;border-radius:10px;background:var(--accent);color:var(--on);font:inherit;font-weight:600;cursor:pointer}
button.primary:disabled{opacity:.45;cursor:not-allowed}
button.ghost{min-height:44px;border:1px solid var(--line);border-radius:10px;background:transparent;color:var(--text);font:inherit;cursor:pointer;padding:0 16px}
.status{margin-top:14px;font-size:14px;color:var(--muted);min-height:20px}
.status.error{color:var(--danger)}
.progress{height:4px;border-radius:999px;background:var(--track);overflow:hidden;margin-top:14px}
.progress[hidden]{display:none}
.progress span{display:block;height:100%;width:0;background:var(--accent);transition:width .15s linear}
.done{display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px;padding:12px 0 4px}
.done svg{color:var(--ok)}
.done h2{font-size:18px;margin:0;font-weight:600}
.done p{margin:0;color:var(--muted);font-size:14px}
.notice{border:1px solid var(--line);border-radius:12px;padding:16px;color:var(--muted);font-size:14px}
.notice strong{display:block;color:var(--text);font-size:16px;margin-bottom:6px;font-weight:600}
.foot{margin-top:16px;color:var(--muted);font-size:12px;line-height:1.5}
[hidden]{display:none!important}
</style>
</head>
<body>
<main>
  <div class="brand"><span class="dot"></span>DumpBox · Universal Drop</div>
  ${inactive ? `<h1>This receiving link is not active</h1>
  <p class="sub">${message ? escapeHtml(message) : 'The link may have expired, been revoked, or already been used.'} Ask the person who shared it for a new link.</p>
  <div class="notice"><strong>Nothing was uploaded</strong>You can close this page.</div>` : `
  <h1>Send files</h1>
  <p class="sub">${info?.label ? escapeHtml(info.label) : 'Files go straight to the person who shared this link.'}</p>
  <section class="card" aria-labelledby="send-heading">
    <h2 id="send-heading" class="sub" style="margin-bottom:8px">Choose files</h2>
    <div class="meta">
      <span id="expiry"></span>
      <span id="limits"></span>
    </div>
    <button type="button" class="drop" id="dropzone" aria-describedby="drophelp">
      <span>Tap to choose files</span>
      <small id="drophelp">Or drop them here on a computer</small>
    </button>
    <input type="file" id="fileInput" multiple hidden>
    <ul class="list" id="list" aria-live="polite"></ul>
    <label class="namefield" for="senderName">Your name (optional)
      <input type="text" id="senderName" maxlength="80" autocomplete="name" placeholder="So they know who sent it">
    </label>
    <div class="progress" id="progressWrap" hidden><span id="progressBar"></span></div>
    <div class="actions">
      <button type="button" class="primary" id="send" disabled>Send files</button>
      <button type="button" class="ghost" id="cancel" hidden>Cancel</button>
    </div>
    <p class="status" id="status" role="status" aria-live="polite"></p>
  </section>
  <div class="done" id="done" hidden>
    <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.4 2.4 4.6-5"/></svg>
    <h2>Files sent</h2>
    <p id="doneText"></p>
    <button type="button" class="ghost" id="more">Send more files</button>
  </div>
  <p class="foot">Only this receiving session is reachable from this link. You cannot browse the recipient's DumpBox. Anyone with this link can upload until it expires or is revoked, within its limits.</p>`}
</main>
${inactive ? '' : `<script>
(() => {
  const info = ${data};
  const $ = id => document.getElementById(id);
  const dropzone = $('dropzone'), input = $('fileInput'), list = $('list'), send = $('send'),
    cancel = $('cancel'), status = $('status'), progressWrap = $('progressWrap'), progressBar = $('progressBar'),
    done = $('done'), doneText = $('doneText'), more = $('more'), nameField = $('senderName');
  let chosen = [];
  let xhr = null;

  const fmt = bytes => {
    const n = Number(bytes) || 0;
    if (n >= 1073741824) return (n / 1073741824).toFixed(n >= 10737418240 ? 0 : 1) + ' GB';
    if (n >= 1048576) return Math.round(n / 1048576) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  };
  const prefix = location.pathname.replace(/\\/u\\/[^/]+\\/?$/, '');

  if (info.expiresAt) $('expiry').innerHTML = 'Link expires <strong></strong>';
  if (info.expiresAt) $('expiry').querySelector('strong').textContent = new Date(info.expiresAt).toLocaleString();
  $('limits').innerHTML = 'Up to <strong></strong> per file · <strong></strong> this session';
  const strongs = $('limits').querySelectorAll('strong');
  strongs[0].textContent = fmt(info.maxFileBytes);
  strongs[1].textContent = fmt(info.remainingBytes);

  function total() { return chosen.reduce((sum, file) => sum + file.size, 0); }
  function problem() {
    if (!chosen.length) return 'Choose at least one file.';
    if (chosen.length > 20) return 'You can send up to 20 files at a time.';
    const tooBig = chosen.find(file => file.size > info.maxFileBytes);
    if (tooBig) return '“' + tooBig.name + '” is larger than ' + fmt(info.maxFileBytes) + '.';
    if (total() > info.remainingBytes) return 'These files add up to more than the ' + fmt(info.remainingBytes) + ' left in this session.';
    return null;
  }

  function render() {
    list.replaceChildren();
    chosen.forEach((file, index) => {
      const item = document.createElement('li');
      item.className = 'file';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = file.name;
      name.title = file.name;
      const size = document.createElement('span');
      size.className = 'size' + (file.size > info.maxFileBytes ? ' bad' : '');
      size.textContent = fmt(file.size);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'remove';
      remove.setAttribute('aria-label', 'Remove ' + file.name);
      remove.textContent = '×';
      remove.addEventListener('click', () => { chosen.splice(index, 1); render(); });
      item.append(name, size, remove);
      list.append(item);
    });
    const issue = problem();
    send.disabled = !!issue || !!xhr;
    if (!xhr) status.textContent = issue && chosen.length ? issue : '';
    status.classList.toggle('error', !!(issue && chosen.length));
  }

  function addFiles(files) {
    for (const file of files) {
      if (!chosen.some(existing => existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified)) chosen.push(file);
    }
    if (chosen.length > 20) chosen = chosen.slice(0, 20);
    render();
  }

  dropzone.addEventListener('click', () => input.click());
  input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
  ['dragenter','dragover'].forEach(type => dropzone.addEventListener(type, event => { event.preventDefault(); dropzone.classList.add('drag'); }));
  ['dragleave','drop'].forEach(type => dropzone.addEventListener(type, event => { event.preventDefault(); dropzone.classList.remove('drag'); }));
  dropzone.addEventListener('drop', event => { if (event.dataTransfer?.files) addFiles(event.dataTransfer.files); });
  document.addEventListener('dragover', event => event.preventDefault());
  document.addEventListener('drop', event => event.preventDefault());

  function fail(message, inactive) {
    status.textContent = message;
    status.classList.add('error');
    send.disabled = false;
    if (inactive) {
      document.querySelector('section.card').hidden = true;
      done.hidden = true;
    }
  }

  send.addEventListener('click', () => {
    const issue = problem();
    if (issue) return fail(issue, false);
    const form = new FormData();
    chosen.forEach(file => form.append('files', file, file.name));
    if (nameField.value.trim()) form.append('senderName', nameField.value.trim());
    xhr = new XMLHttpRequest();
    xhr.open('POST', prefix + '/u/' + encodeURIComponent(info.token) + '/files');
    xhr.responseType = 'json';
    send.disabled = true;
    cancel.hidden = false;
    progressWrap.hidden = false;
    progressBar.style.width = '0%';
    progressWrap.setAttribute('role', 'progressbar');
    progressWrap.setAttribute('aria-label', 'Upload progress');
    status.classList.remove('error');
    status.textContent = 'Uploading ' + fmt(total()) + '…';
    xhr.upload.addEventListener('progress', event => {
      if (!event.lengthComputable) return;
      const percent = Math.round(event.loaded / event.total * 100);
      progressBar.style.width = percent + '%';
      progressWrap.setAttribute('aria-valuenow', String(percent));
      status.textContent = 'Uploading ' + percent + '%';
    });
    xhr.addEventListener('load', () => {
      const body = xhr && xhr.response;
      xhr = null;
      cancel.hidden = true;
      progressWrap.hidden = true;
      if (body && body.ok) return succeed();
      const code = body && body.code;
      fail((body && body.error) || 'Upload failed. Try again.', code === 'LINK_INACTIVE');
    });
    xhr.addEventListener('error', () => { xhr = null; cancel.hidden = true; progressWrap.hidden = true; fail('Could not reach the receiving server. Check your connection and try again.', false); });
    xhr.addEventListener('abort', () => { xhr = null; cancel.hidden = true; progressWrap.hidden = true; status.classList.remove('error'); status.textContent = 'Upload cancelled.'; render(); });
    xhr.send(form);
  });

  cancel.addEventListener('click', () => { if (xhr) xhr.abort(); });

  function succeed() {
    document.querySelector('section.card').hidden = true;
    done.hidden = false;
    doneText.textContent = (chosen.length === 1 ? '1 file' : chosen.length + ' files') + ' sent to ' + (info.label || 'the recipient') + '.';
    chosen = [];
    more.hidden = !info.allowMultiple;
    status.textContent = '';
  }

  more.addEventListener('click', () => {
    done.hidden = true;
    document.querySelector('section.card').hidden = false;
    render();
    dropzone.focus();
  });

  render();
})();
</script>`}
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

module.exports = { renderSenderPage };
